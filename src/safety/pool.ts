import { getAddress, type Address } from 'viem';
import { client } from '../chain/client.js';
import { QUOTE_TOKENS, WETH } from '../chain/constants.js';

/** Minimal pool metadata resolved directly from the pool contract (no indexer needed). */
export interface PoolInfo {
  pool: Address;
  isV3: boolean;
  token0: Address;
  token1: Address;
  /** the non-quote side — the actual memecoin */
  token: Address;
  /** the quote side — WETH/VIRTUAL/etc */
  quote: Address;
  quoteSymbol: string;
}

const SEL = {
  token0: '0x0dfe1681',
  token1: '0xd21220a7',
  fee: '0xddca3f43', // v3 only; reverts on v2
} as const;

async function slotAddr(pool: Address, sel: string): Promise<Address | null> {
  try {
    const r = await client.call({ to: pool, data: sel as `0x${string}` });
    if (!r.data || r.data.length < 42) return null;
    return getAddress('0x' + r.data.slice(-40));
  } catch {
    return null;
  }
}

export async function resolvePool(pool: Address): Promise<PoolInfo | null> {
  const [t0, t1] = await Promise.all([slotAddr(pool, SEL.token0), slotAddr(pool, SEL.token1)]);
  if (!t0 || !t1) return null;

  let isV3 = false;
  try {
    const r = await client.call({ to: pool, data: SEL.fee });
    isV3 = Boolean(r.data && r.data !== '0x');
  } catch {
    isV3 = false; // fee() reverted => v2
  }

  const q0 = QUOTE_TOKENS[t0.toLowerCase() as Address];
  const q1 = QUOTE_TOKENS[t1.toLowerCase() as Address];
  let quote: Address, token: Address, quoteSymbol: string;
  if (q0) { quote = t0; token = t1; quoteSymbol = q0.symbol; }
  else if (q1) { quote = t1; token = t0; quoteSymbol = q1.symbol; }
  else {
    // Neither side is a known quote. Default to WETH-side heuristic; caller may reject.
    quote = t1; token = t0; quoteSymbol = 'UNKNOWN';
  }

  return { pool, isV3, token0: t0, token1: t1, token, quote, quoteSymbol };
}
