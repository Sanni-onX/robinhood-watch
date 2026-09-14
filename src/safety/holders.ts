import { getAddress, isAddressEqual, zeroAddress, type Address } from 'viem';
import { getAllTokenTransfers } from '../chain/alchemy.js';
import { BURN_ADDRESSES } from '../chain/constants.js';

/**
 * Reconstruct current holder balances from a token's full transfer history and measure
 * concentration. We can't call a "top holders" endpoint on the free tier, but a freshly
 * launched memecoin has few thousand transfers at most, so replaying them from genesis is
 * cheap and exact.
 *
 * Concentration is computed over *wallets only*: the pool itself and burn addresses hold
 * tokens but aren't a rug risk, so they're excluded from the top-N. A dev who splits supply
 * across 15 fresh wallets to dodge a naive top-1 check still shows up in top-10.
 */
export interface HolderReport {
  holderCount: number;
  top10Pct: number;
  top1Pct: number;
  circulating: bigint;         // excludes pool + burn
  earlyBundlePct: number;      // % of circulating held by wallets that received in the first 3 blocks
  transfersScanned: number;
  truncated: boolean;
  // Organic-demand / wash-trade signal, measured from pool-touching transfers.
  poolSwaps: number;           // transfers into/out of the pool (≈ trades)
  uniqueBuyers: number;        // distinct wallets that received tokens FROM the pool
  uniqueSellers: number;       // distinct wallets that sent tokens TO the pool
  uniqueTraders: number;       // distinct wallets on either side
  roundTripPct: number;        // % of traders that both bought AND sold (wash signature)
  flags: string[];
}

export async function analyzeHolders(
  token: Address,
  poolAddresses: Address[],
  cap = 6000,
): Promise<HolderReport> {
  const transfers = await getAllTokenTransfers(token, cap);
  const flags: string[] = [];
  const truncated = transfers.length >= cap;
  if (truncated) flags.push(`holder scan truncated at ${cap} transfers — figures approximate`);

  const poolSet = new Set(poolAddresses.map((a) => a.toLowerCase()));
  const bal = new Map<string, bigint>();
  const firstSeenBlock = new Map<string, number>();
  let launchBlock = Number.MAX_SAFE_INTEGER;

  // Wash-trade / organic-demand tracking, from transfers that touch the pool.
  const buyers = new Set<string>();
  const sellers = new Set<string>();
  let poolSwaps = 0;

  for (const t of transfers) {
    const blk = t.blockNum ? parseInt(t.blockNum, 16) : 0;
    launchBlock = Math.min(launchBlock, blk);
    const v = t.rawValue;
    const from = t.from?.toLowerCase();
    const to = t.to?.toLowerCase();
    if (from && !isAddressEqual(t.from as Address, zeroAddress)) {
      bal.set(from, (bal.get(from) ?? 0n) - v);
    }
    if (to) {
      bal.set(to, (bal.get(to) ?? 0n) + v);
      if (!firstSeenBlock.has(to)) firstSeenBlock.set(to, blk);
    }
    // Pool OUT -> wallet = a buy; wallet -> pool IN = a sell. Ignore mints (zero addr) and
    // pool↔pool. This is trade breadth: real demand needs many distinct counterparties.
    const fromPool = !!from && poolSet.has(from);
    const toPool = !!to && poolSet.has(to);
    if (fromPool && to && !toPool && !isAddressEqual(t.to as Address, zeroAddress)) { buyers.add(to); poolSwaps++; }
    else if (toPool && from && !fromPool) { sellers.add(from); poolSwaps++; }
  }

  const excluded = new Set<string>([
    ...poolSet,
    ...BURN_ADDRESSES.map((a) => a.toLowerCase()),
    zeroAddress.toLowerCase(),
  ]);

  const wallets = [...bal.entries()]
    .filter(([a, v]) => v > 0n && !excluded.has(a))
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0));

  const circulating = wallets.reduce((s, [, v]) => s + v, 0n);
  const top10 = wallets.slice(0, 10).reduce((s, [, v]) => s + v, 0n);
  const top1 = wallets[0]?.[1] ?? 0n;

  const earlyCut = launchBlock + 3;
  const earlyHeld = wallets
    .filter(([a]) => (firstSeenBlock.get(a) ?? Infinity) <= earlyCut)
    .reduce((s, [, v]) => s + v, 0n);

  const top10Pct = circulating > 0n ? Number((top10 * 10000n) / circulating) / 100 : 0;
  const top1Pct = circulating > 0n ? Number((top1 * 10000n) / circulating) / 100 : 0;
  const earlyBundlePct = circulating > 0n ? Number((earlyHeld * 10000n) / circulating) / 100 : 0;

  const uniqueTraders = new Set([...buyers, ...sellers]).size;
  const roundTrippers = [...buyers].filter((b) => sellers.has(b)).length;
  const roundTripPct = uniqueTraders > 0 ? (roundTrippers / uniqueTraders) * 100 : 0;

  if (top1Pct > 25) flags.push(`single wallet holds ${top1Pct.toFixed(1)}% of circulating supply`);
  if (top10Pct > 60) flags.push(`top-10 wallets hold ${top10Pct.toFixed(1)}% — heavy concentration`);
  if (earlyBundlePct > 40) flags.push(`${earlyBundlePct.toFixed(1)}% held by first-3-block (sniper/bundle) wallets`);
  if (poolSwaps >= 25 && uniqueTraders < 6) flags.push(`${poolSwaps} swaps but only ${uniqueTraders} unique traders — wash signature`);
  if (poolSwaps >= 20 && roundTripPct > 70) flags.push(`${roundTripPct.toFixed(0)}% of traders both buy & sell — round-trip wash`);

  return {
    holderCount: wallets.length,
    top10Pct,
    top1Pct,
    circulating,
    earlyBundlePct,
    transfersScanned: transfers.length,
    truncated,
    poolSwaps,
    uniqueBuyers: buyers.size,
    uniqueSellers: sellers.size,
    uniqueTraders,
    roundTripPct,
    flags,
  };
}
