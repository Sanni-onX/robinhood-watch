import type { Address } from 'viem';
import { getAssetTransfers } from '../chain/alchemy.js';
import { zeroAddress } from 'viem';

/**
 * Mint momentum — the "will it mint out, and how fast" signal.
 *
 * We measure minting from ERC721 transfers out of the zero address. Two things matter and
 * they're different: RATE (mints/min) tells you liveness; ACCELERATION (is the recent rate
 * higher than the earlier rate) tells you whether attention is building or fading. A mint
 * that's decelerating toward a large remaining supply will NOT mint out, no matter how many
 * total mints it has — that's the trap for someone who only looks at "sold so far".
 *
 * The unique-minter ratio is the honeypot-equivalent for mints: 10 wallets minting 500 NFTs
 * is a fake mint (a team inflating "sold" to bait real buyers), not demand.
 *
 * uniqueMinterRatio only catches the SAME wallet minting repeatedly. It says nothing about
 * many DIFFERENT wallets acting in lockstep — a bot farm using hundreds of throwaway addresses
 * looks perfectly "unique" by that measure. sameBlockClusterPct catches that instead: real
 * humans clicking a mint button essentially never land in the exact same block as many other
 * mints (this chain's blocks are ~100ms), so a sustained pattern of many mints sharing blocks
 * is a mechanical/scripted signature. The one legitimate exception is a hyped public mint's
 * opening rush — real people gas-warring into the first block or two is genuine demand, not a
 * bot tell — so this is scored as a penalty (like the token side's earlyBundlePct), never a
 * hard reject; a hard reject here would kill exactly the highest-conviction launches.
 */
export interface MintMomentum {
  contract: Address;
  windowMinutes: number;
  mintsTotal: number;
  uniqueMinters: number;
  uniqueMinterRatio: number;   // uniqueMinters / mintsTotal ; ~1 = healthy, low = bundled
  sameBlockClusterPct: number; // % of mints sharing a block with another mint ; high = bot-like
  recentRatePerMin: number;    // last third of the window
  earlyRatePerMin: number;     // first third
  acceleration: number;        // recentRate / earlyRate ; >1 heating up, <1 cooling
  lastMintAgoSec: number;
  flags: string[];
}

export async function analyzeMintMomentum(contract: Address, sampleCap = 1000): Promise<MintMomentum> {
  const page = await getAssetTransfers({
    contract,
    fromAddress: zeroAddress,
    category: ['erc721'],
    order: 'desc',
    maxCount: sampleCap,
  });
  const mints = page.transfers;
  const flags: string[] = [];

  if (mints.length === 0) {
    return { contract, windowMinutes: 0, mintsTotal: 0, uniqueMinters: 0, uniqueMinterRatio: 0, sameBlockClusterPct: 0, recentRatePerMin: 0, earlyRatePerMin: 0, acceleration: 0, lastMintAgoSec: Infinity, flags: ['no mints found'] };
  }

  // We only have block numbers, not timestamps, from getAssetTransfers. Convert blocks to
  // time via the chain's ~100ms block cadence — good enough for rate/acceleration ratios.
  const BLOCK_MS = 100;
  const blocks = mints.map((m) => (m.blockNum ? parseInt(m.blockNum, 16) : 0)).filter((b) => b > 0);
  const newest = Math.max(...blocks);
  const oldest = Math.min(...blocks);
  const spanBlocks = Math.max(1, newest - oldest);
  const windowMinutes = (spanBlocks * BLOCK_MS) / 60000;

  const minters = new Set(mints.map((m) => (m.to ?? '').toLowerCase()).filter(Boolean));
  const uniqueMinters = minters.size;
  const uniqueMinterRatio = uniqueMinters / mints.length;

  // Bot/farm tell: many DIFFERENT wallets minting in the exact same block, sustained across
  // the sample — not just a one-time opening-block rush (see docstring above).
  const blockCounts = new Map<number, number>();
  for (const b of blocks) blockCounts.set(b, (blockCounts.get(b) ?? 0) + 1);
  const bundledMints = blocks.filter((b) => (blockCounts.get(b) ?? 0) > 1).length;
  const sameBlockClusterPct = (bundledMints / blocks.length) * 100;

  // Split the block span into thirds; compare mints/min in the last third vs the first.
  const third = spanBlocks / 3;
  const earlyCut = oldest + third;
  const recentCut = newest - third;
  const earlyCount = blocks.filter((b) => b <= earlyCut).length;
  const recentCount = blocks.filter((b) => b >= recentCut).length;
  const thirdMinutes = Math.max(0.001, (third * BLOCK_MS) / 60000);
  const earlyRatePerMin = earlyCount / thirdMinutes;
  const recentRatePerMin = recentCount / thirdMinutes;
  const acceleration = earlyRatePerMin > 0 ? recentRatePerMin / earlyRatePerMin : recentRatePerMin > 0 ? Infinity : 0;

  // lastMintAgoSec: how many blocks since the newest mint, in seconds.
  const lastMintAgoSec = 0; // newest mint IS the reference; freshness handled by caller vs chain head

  if (uniqueMinterRatio < 0.5) flags.push(`only ${(uniqueMinterRatio * 100).toFixed(0)}% unique minters — likely bundled/self-mint`);
  if (sameBlockClusterPct > 40) flags.push(`${sameBlockClusterPct.toFixed(0)}% of mints landed in shared blocks — bot/farm pattern`);
  if (acceleration > 1.5) flags.push(`minting accelerating (${acceleration.toFixed(1)}x)`);
  else if (acceleration < 0.5 && recentRatePerMin < earlyRatePerMin) flags.push('minting decelerating — momentum fading');

  return {
    contract, windowMinutes,
    mintsTotal: mints.length, uniqueMinters, uniqueMinterRatio, sameBlockClusterPct,
    recentRatePerMin, earlyRatePerMin, acceleration,
    lastMintAgoSec, flags,
  };
}

/** Estimated minutes to mint out at the recent rate. null if unknown or stalled. */
export function mintOutEtaMinutes(remaining: bigint, recentRatePerMin: number): number | null {
  if (recentRatePerMin <= 0) return null;
  return Number(remaining) / recentRatePerMin;
}
