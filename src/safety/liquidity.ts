import { isAddressEqual, type Address } from 'viem';
import { getAllTokenTransfers } from '../chain/alchemy.js';
import { BURN_ADDRESSES } from '../chain/constants.js';

/**
 * LP lock / burn status.
 *
 * V2: the pair IS an ERC20 (the LP token). If a large fraction of LP supply sits at a
 * burn address (or a time-lock contract), the deployer physically cannot pull the floor.
 * We reconstruct LP-token balances from the pair's own transfer history — same trick as
 * holders.ts — and sum the burned/locked portion. This is the single most important
 * "can the rug happen" signal for V2.
 *
 * V3: liquidity is an NFT position held in the NonfungiblePositionManager, not a fungible
 * LP token, so "% burned" doesn't map cleanly. We flag that lock status is unverified and
 * lean on reserve depth + the round-trip sim instead. Most rugs still show up as the sim's
 * recovery collapsing when liquidity is pulled.
 */
const KNOWN_LOCKERS: Address[] = [
  // Add verified locker/vault contracts on RH chain here as they're identified.
];

export interface LiquidityReport {
  version: 'v2' | 'v3';
  lpBurnedPct: number;      // v2 only; 0 for v3
  lpLockedPct: number;      // v2 only; tokens at known lockers
  lpSecuredPct: number;     // burned + locked
  verifiable: boolean;      // false for v3
  flags: string[];
}

export async function analyzeLiquidity(
  pair: Address,
  isV3: boolean,
): Promise<LiquidityReport> {
  const flags: string[] = [];
  if (isV3) {
    flags.push('V3 pool — LP-lock not verifiable via burn; relying on reserve depth + sim');
    return { version: 'v3', lpBurnedPct: 0, lpLockedPct: 0, lpSecuredPct: 0, verifiable: false, flags };
  }

  const transfers = await getAllTokenTransfers(pair, 3000);
  const bal = new Map<string, bigint>();
  for (const t of transfers) {
    const v = t.rawValue;
    if (t.from) bal.set(t.from.toLowerCase(), (bal.get(t.from.toLowerCase()) ?? 0n) - v);
    if (t.to) bal.set(t.to.toLowerCase(), (bal.get(t.to.toLowerCase()) ?? 0n) + v);
  }
  // Total minted LP = sum of positive balances (mints come from zero address).
  let total = 0n;
  for (const [, v] of bal) if (v > 0n) total += v;
  if (total === 0n) {
    flags.push('could not reconstruct LP supply');
    return { version: 'v2', lpBurnedPct: 0, lpLockedPct: 0, lpSecuredPct: 0, verifiable: false, flags };
  }

  const posBal = (a: Address): bigint => {
    const v = bal.get(a.toLowerCase()) ?? 0n;
    return v > 0n ? v : 0n;
  };
  let burned = 0n;
  for (const b of BURN_ADDRESSES) burned += posBal(b);
  let locked = 0n;
  for (const l of KNOWN_LOCKERS) locked += posBal(l);

  const lpBurnedPct = Number((burned * 10000n) / total) / 100;
  const lpLockedPct = Number((locked * 10000n) / total) / 100;
  const lpSecuredPct = lpBurnedPct + lpLockedPct;

  if (lpSecuredPct < 50) flags.push(`only ${lpSecuredPct.toFixed(1)}% of LP burned/locked — deployer can pull liquidity`);
  else flags.push(`${lpSecuredPct.toFixed(1)}% of LP burned/locked`);

  return { version: 'v2', lpBurnedPct, lpLockedPct, lpSecuredPct, verifiable: true, flags };
}
