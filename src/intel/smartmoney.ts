import { isAddressEqual, zeroAddress, type Address } from 'viem';
import { getAssetTransfers } from '../chain/alchemy.js';
import { BURN_ADDRESSES } from '../chain/constants.js';
import { trendingPools } from '../market/dexscreener.js';
import { replaceSmartWallets, smartWalletScores } from '../store/db.js';

/**
 * Smart-money intelligence.
 *
 * Thesis: wallets that were early buyers of MULTIPLE tokens that went on to run are picking
 * winners on purpose, not by luck. When one of them apes a fresh launch, that's the single
 * strongest early entry signal we have — and it forms before holder breadth does, which is
 * exactly what lets us enter early (the whole point of sniping) with confidence.
 *
 * We can't win the speed race, but almost nobody on a 12-day-old chain has this wallet
 * database. It's cheap to build from getAssetTransfers and compounds as more winners appear.
 */

const EXCLUDE = new Set<string>([zeroAddress.toLowerCase(), ...BURN_ADDRESSES.map((a) => a.toLowerCase())]);

/** The first `n` distinct wallets to buy `token` (recipients of transfers out of its pool). */
export async function earlyBuyers(token: Address, pool: Address, n = 40): Promise<Address[]> {
  const page = await getAssetTransfers({
    contract: token, fromAddress: pool, category: ['erc20'], order: 'asc', maxCount: Math.max(n * 2, 100),
  });
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const t of page.transfers) {
    const to = (t.to ?? '').toLowerCase();
    if (!to || EXCLUDE.has(to) || isAddressEqual(to as Address, pool)) continue;
    if (seen.has(to)) continue;
    seen.add(to);
    out.push(to as Address);
    if (out.length >= n) break;
  }
  return out;
}

export interface SmartHit { count: number; totalScore: number; wallets: { address: Address; wins: number }[]; }

/** How many known smart wallets were early buyers of this token, and their combined score. */
export async function smartMoneyForToken(token: Address, pool: Address): Promise<SmartHit> {
  const buyers = await earlyBuyers(token, pool, 30).catch(() => [] as Address[]);
  const scores = smartWalletScores(buyers);
  const wallets = buyers
    .filter((b) => scores.has(b.toLowerCase()))
    .map((b) => ({ address: b, wins: scores.get(b.toLowerCase())!.wins }));
  const totalScore = wallets.reduce((s, w) => s + (scores.get(w.address.toLowerCase())?.score ?? 0), 0);
  return { count: wallets.length, totalScore, wallets };
}

/**
 * Rebuild the smart-wallet set: take the current "winner" tokens (top by market cap), find
 * each one's early buyers, and keep wallets that were early to >= MIN_WINS of them. Score is
 * win count weighted slightly by how big the winners were.
 */
export async function seedSmartWallets(opts: { topWinners?: number; earlyN?: number; minWins?: number } = {}): Promise<{ scanned: number; smart: number }> {
  const topWinners = opts.topWinners ?? 25;
  const earlyN = opts.earlyN ?? 40;
  const minWins = opts.minWins ?? 2;

  // Winners = biggest tokens on the chain right now (they ran). As tracked_runs accumulates we
  // can fold in confirmed peak-multiple runners too.
  const pools = (await trendingPools())
    .filter((p) => p.tokenAddr && p.tokenAddr !== ('0x' as Address) && p.mcapUsd > 0)
    .sort((a, b) => b.mcapUsd - a.mcapUsd)
    .slice(0, topWinners);

  const walletWins = new Map<string, { wins: number; score: number; samples: string[] }>();
  for (const p of pools) {
    const buyers = await earlyBuyers(p.tokenAddr, p.pool, earlyN).catch(() => [] as Address[]);
    // Bigger winners contribute a bit more weight (log-scaled market cap).
    const weight = 1 + Math.log10(Math.max(10, p.mcapUsd)) / 10;
    for (const b of buyers) {
      const k = b.toLowerCase();
      const cur = walletWins.get(k) ?? { wins: 0, score: 0, samples: [] };
      cur.wins += 1;
      cur.score += weight;
      if (cur.samples.length < 3) cur.samples.push(p.name.split('/')[0]!.trim());
      walletWins.set(k, cur);
    }
  }

  const smart = [...walletWins.entries()]
    .filter(([, v]) => v.wins >= minWins)
    .map(([address, v]) => ({ address, wins: v.wins, score: v.score, sample: v.samples.join(',') }));

  replaceSmartWallets(smart);
  return { scanned: pools.length, smart: smart.length };
}
