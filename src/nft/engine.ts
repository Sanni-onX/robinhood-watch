import { formatEther, type Address } from 'viem';
import { readCollection, type Collection } from './collection.js';
import { analyzeMintMomentum, mintOutEtaMinutes, type MintMomentum } from './momentum.js';
import { getFloor, flipMath, type FlipMath } from './floor.js';

/**
 * NFT signal engine. Answers the two things asked for:
 *   1. "is this mint going to mint out?" — from supply progress + momentum + acceleration
 *   2. "is there a good return minting and flipping?" — from mint cost vs secondary floor
 *
 * The mint-out judgement is fully on-chain and works now. The flip judgement depends on a
 * secondary floor that isn't available on Robinhood Chain yet, so it degrades gracefully:
 * the signal still fires on mint-out momentum (a runner in the making), and clearly labels
 * flip return as "not computable yet" rather than guessing.
 */
export interface NftSignal {
  collection: Collection;
  momentum: MintMomentum;
  flip: FlipMath;
  mintOutEtaMin: number | null;
  mintedOut: boolean;        // supply exhausted — nothing left to mint, flip-only from here
  score: number;            // 0..100 "worth minting" score
  verdict: 'strong' | 'watch' | 'weak' | 'avoid';
  reasons: string[];
}

export async function evaluateMint(contract: Address): Promise<NftSignal> {
  const [collection, momentum] = await Promise.all([
    readCollection(contract),
    analyzeMintMomentum(contract),
  ]);

  const remaining = collection.maxSupply ? collection.maxSupply - collection.totalSupply : null;
  const mintedOut = remaining != null && remaining <= 0n;
  const mintOutEtaMin = remaining != null ? mintOutEtaMinutes(remaining, momentum.recentRatePerMin) : null;

  const floor = await getFloor(contract);
  const mintPriceEth = collection.mintPriceWei ? Number(formatEther(collection.mintPriceWei)) : 0;
  const flip = flipMath({ mintPriceEth, floor });

  const reasons: string[] = [...momentum.flags];
  let score = 0;

  // Supply pressure: a mint that's most of the way there with time left is prime.
  if (collection.mintProgressPct != null) {
    if (mintedOut) { reasons.push('already minted out — mint opportunity gone (flip-only)'); }
    else if (collection.mintProgressPct >= 60) { score += 25; reasons.push(`${collection.mintProgressPct.toFixed(0)}% minted`); }
    else if (collection.mintProgressPct >= 25) { score += 15; reasons.push(`${collection.mintProgressPct.toFixed(0)}% minted`); }
  } else {
    reasons.push('no maxSupply exposed — open edition or non-standard; mint-out N/A');
  }

  // Momentum: acceleration and healthy rate.
  if (momentum.acceleration > 1.5) score += 25;
  else if (momentum.acceleration >= 1) score += 12;
  if (momentum.recentRatePerMin >= 2) { score += 15; reasons.push(`${momentum.recentRatePerMin.toFixed(1)} mints/min`); }

  // Mint-out ETA sweet spot: minting out soon but not instantly (instant = bots front-ran you).
  if (mintOutEtaMin != null && !mintedOut) {
    if (mintOutEtaMin <= 120 && mintOutEtaMin >= 5) { score += 20; reasons.push(`~${mintOutEtaMin.toFixed(0)}min to mint out`); }
    else if (mintOutEtaMin < 5) { reasons.push(`mint-out imminent (<5min) — likely too late to enter`); }
  }

  // Demand authenticity gate.
  if (momentum.uniqueMinterRatio < 0.4) score -= 30;
  else if (momentum.uniqueMinterRatio >= 0.7) score += 10;

  // Bot/farm signature: many different wallets minting in lockstep, same blocks, sustained.
  // Penalty not hard-reject — a real hyped launch's opening-block rush looks similar and
  // shouldn't be killed outright (same lesson as the token side's earlyBundlePct).
  if (momentum.sameBlockClusterPct > 60) score -= 25;
  else if (momentum.sameBlockClusterPct > 40) score -= 12;

  // Flip bonus if computable and profitable.
  if (flip.computable && flip.netProfitEth != null && flip.netProfitEth > 0) {
    score += 20; reasons.push(flip.note);
  } else if (!flip.computable) {
    reasons.push(flip.note);
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const verdict: NftSignal['verdict'] =
    momentum.uniqueMinterRatio < 0.4 ? 'avoid'
    : score >= 70 ? 'strong'
    : score >= 45 ? 'watch'
    : score >= 25 ? 'weak'
    : 'avoid';

  return { collection, momentum, flip, mintOutEtaMin, mintedOut, score, verdict, reasons };
}
