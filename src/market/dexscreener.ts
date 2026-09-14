import type { Address } from 'viem';
import { WETH } from '../chain/constants.js';

/**
 * DexScreener market data for Robinhood Chain (chain slug `robinhood`, verified supported).
 * Chosen over GeckoTerminal for far higher free-tier rate limits and richer fields
 * (per-window buys/sells, marketCap, pairCreatedAt) — no API key needed.
 *
 * DexScreener has no "trending pools" endpoint, so we derive the active universe from the
 * WETH token's pairs (top ~30 by liquidity) and sort ourselves. Brand-new launches are caught
 * by the on-chain WS watcher, not here.
 *
 * A short price cache + stale-on-error fallback keeps the interactive positions view snappy
 * and prevents "n/a" flicker when a burst of lookups gets throttled.
 */
const BASE = 'https://api.dexscreener.com';
const CHAIN = 'robinhood';
const H = { Accept: 'application/json' };

export interface PoolMarket {
  pool: Address;
  tokenAddr: Address;   // the base (memecoin) token
  name: string;
  dex: string;
  isV3: boolean;
  priceUsd: number;
  priceNative: number;
  mcapUsd: number;
  liqUsd: number;
  vol24Usd: number;
  vol1hUsd: number;
  vol5mUsd: number;
  change5m: number;
  change1h: number;
  change24h: number;
  buys24: number;
  sells24: number;
  buys5m: number;
  sells5m: number;
  createdAt: number; // ms
}

const num = (v: any) => Number(v ?? 0);

function toMarket(p: any): PoolMarket {
  const labels: string[] = (p.labels ?? []).map((l: string) => String(l).toLowerCase());
  return {
    pool: p.pairAddress as Address,
    tokenAddr: (p.baseToken?.address ?? '0x') as Address,
    name: `${p.baseToken?.symbol ?? '?'}/${p.quoteToken?.symbol ?? '?'}`,
    dex: [p.dexId, ...(p.labels ?? [])].filter(Boolean).join(' '),
    isV3: labels.some((l) => l.includes('v3')),
    priceUsd: num(p.priceUsd),
    priceNative: num(p.priceNative), // token price in WETH; priceUsd/priceNative = ETH price
    mcapUsd: num(p.marketCap ?? p.fdv),
    liqUsd: num(p.liquidity?.usd),
    vol24Usd: num(p.volume?.h24),
    vol1hUsd: num(p.volume?.h1),
    vol5mUsd: num(p.volume?.m5),
    change5m: num(p.priceChange?.m5),
    change1h: num(p.priceChange?.h1),
    change24h: num(p.priceChange?.h24),
    buys24: num(p.txns?.h24?.buys),
    sells24: num(p.txns?.h24?.sells),
    buys5m: num(p.txns?.m5?.buys),
    sells5m: num(p.txns?.m5?.sells),
    createdAt: num(p.pairCreatedAt),
  };
}

async function jget(url: string): Promise<any | null> {
  try {
    const r = await fetch(url, { headers: H });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

// ---- price cache -----------------------------------------------------------
const POOL_TTL_MS = 20_000;
const poolCache = new Map<string, { m: PoolMarket; ts: number }>();
const cachePut = (m: PoolMarket) => poolCache.set(m.pool.toLowerCase(), { m, ts: Date.now() });

// ---- active pool universe (WETH pairs) -------------------------------------
let activeCache: { pairs: PoolMarket[]; ts: number } = { pairs: [], ts: 0 };
const ACTIVE_TTL_MS = 15_000;

async function activePairs(): Promise<PoolMarket[]> {
  if (activeCache.pairs.length && Date.now() - activeCache.ts < ACTIVE_TTL_MS) return activeCache.pairs;
  const j = await jget(`${BASE}/token-pairs/v1/${CHAIN}/${WETH}`);
  const arr: any[] = Array.isArray(j) ? j : (j?.pairs ?? []);
  const pairs = arr.filter((p) => p.chainId === CHAIN && p.pairAddress).map(toMarket);
  pairs.forEach(cachePut);
  if (pairs.length) activeCache = { pairs, ts: Date.now() };
  return pairs.length ? pairs : activeCache.pairs;
}

/** Active pools, sorted by 24h volume (our "trending"). */
export async function trendingPools(): Promise<PoolMarket[]> {
  return [...(await activePairs())].sort((a, b) => b.vol24Usd - a.vol24Usd);
}

/** Recently-created active pools (<6h), newest first. */
export async function newPools(): Promise<PoolMarket[]> {
  const now = Date.now();
  return [...(await activePairs())]
    .filter((p) => p.createdAt && now - p.createdAt < 6 * 3600_000)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** One pool by pair address, cached (stale value on throttle/error instead of null). */
export async function onePool(pairAddr: Address): Promise<PoolMarket | null> {
  const key = pairAddr.toLowerCase();
  const c = poolCache.get(key);
  if (c && Date.now() - c.ts < POOL_TTL_MS) return c.m;
  const j = await jget(`${BASE}/latest/dex/pairs/${CHAIN}/${pairAddr}`);
  const p = (j?.pairs ?? [])[0];
  if (p) { const m = toMarket(p); cachePut(m); return m; }
  return c?.m ?? null;
}

/** Batch-fetch many pools in one request per 30, populating the cache. */
export async function poolsByAddress(addrs: Address[]): Promise<Map<string, PoolMarket>> {
  const map = new Map<string, PoolMarket>();
  for (let i = 0; i < addrs.length; i += 30) {
    const chunk = addrs.slice(i, i + 30);
    const j = await jget(`${BASE}/latest/dex/pairs/${CHAIN}/${chunk.join(',')}`);
    for (const p of j?.pairs ?? []) { const m = toMarket(p); map.set(m.pool.toLowerCase(), m); cachePut(m); }
  }
  return map;
}

/** Given a token, its deepest pool (for /scan when a token, not a pool, is pasted). */
export async function tokenTopPool(token: Address): Promise<PoolMarket | null> {
  const j = await jget(`${BASE}/token-pairs/v1/${CHAIN}/${token}`);
  const arr: any[] = Array.isArray(j) ? j : (j?.pairs ?? []);
  const pairs = arr.filter((p) => p.chainId === CHAIN && p.pairAddress).map(toMarket).sort((a, b) => b.liqUsd - a.liqUsd);
  return pairs[0] ?? null;
}

/**
 * Free-text search (name/symbol), scoped to this chain — used for copycat/name-squat defense.
 * Confirmed live: a single viral name can have DOZENS of separate deployments chain-wide (one
 * legitimate launch, then scam copies riding the same name to bait mis-buys — verified 27
 * distinct "TITCAT" pools, 13 "nothing", 6 "FUR" on 2026-07-14). No API key needed.
 */
export async function searchPairsByName(query: string): Promise<PoolMarket[]> {
  const j = await jget(`${BASE}/latest/dex/search?q=${encodeURIComponent(query)}`);
  const arr: any[] = j?.pairs ?? [];
  return arr.filter((p) => p.chainId === CHAIN && p.pairAddress).map(toMarket);
}
