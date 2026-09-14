import type { Address } from 'viem';
import { config } from '../config.js';

/**
 * Thin wrapper over Alchemy's enhanced JSON-RPC. These three methods are the ONLY
 * way to read backwards on the free tier — eth_getLogs is capped at a 10-block
 * (~1 second) window on Robinhood Chain, so anything historical goes through here.
 */

/** Rate-limit tracking: callers can shrink their batch sizes instead of losing entire cycles. */
let _lastRateLimit = 0;
let _rlCount = 0;
const RL_DECAY_MS = 60_000; // after 1 min without a 429, reset the counter

export function rateLimited(): boolean { return Date.now() - _lastRateLimit < RL_DECAY_MS; }

/** How much to shrink evaluation breadth: 1.0 = no shrink, 0.25 = evaluate 25% as many. */
export function rateLimitShrink(): number {
  if (!rateLimited()) { _rlCount = 0; return 1.0; }
  // Each consecutive 429 halves the batch, floored at 25%.
  return Math.max(0.25, 1 / Math.pow(2, _rlCount));
}

function markRateLimit() {
  _lastRateLimit = Date.now();
  _rlCount = Math.min(_rlCount + 1, 4); // cap backoff at 1/16
}

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  let lastErr: Error | null = null;
  // Try each Alchemy key in turn; on a 429/network error, fall through to the backup key.
  for (const url of config.rpcHttps) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      if (res.status === 429) { markRateLimit(); lastErr = new Error('rate limited'); continue; }
      const j = (await res.json()) as any;
      if (j.error) throw new Error(`${method}: ${j.error.message}`);
      return j.result as T;
    } catch (e) {
      lastErr = e as Error; // try next key
    }
  }
  throw lastErr ?? new Error(`${method}: all RPCs failed`);
}

/** GET an Alchemy NFT-API path, rotating to the backup key on a 429. Returns parsed JSON or null. */
export async function nftApiFetch(path: string): Promise<any | null> {
  for (const base of config.nftApis) {
    try {
      const res = await fetch(`${base}${path}`);
      if (res.status === 429) continue; // rate limited → try backup key
      if (!res.ok) return null;
      return await res.json();
    } catch { /* try next key */ }
  }
  return null;
}

export interface Transfer {
  blockNum: string;
  hash: string;
  from: Address;
  to: Address | null;
  value: number | null;
  rawValue: bigint;
  asset: string | null;
  category: string;
  tokenId: string | null;
  contractAddress: Address | null; // the token contract this transfer belongs to
}

export interface TransferPage {
  transfers: Transfer[];
  pageKey?: string;
}

/**
 * alchemy_getAssetTransfers over an arbitrary block range (full history if fromBlock=0x0).
 * Works on the free tier at any range, unlike eth_getLogs.
 */
export async function getAssetTransfers(opts: {
  contract?: Address;
  fromAddress?: Address;
  toAddress?: Address;
  category?: string[];
  fromBlock?: string;
  toBlock?: string;
  order?: 'asc' | 'desc';
  maxCount?: number;
  pageKey?: string;
}): Promise<TransferPage> {
  const params: any = {
    fromBlock: opts.fromBlock ?? '0x0',
    toBlock: opts.toBlock ?? 'latest',
    category: opts.category ?? ['erc20'],
    order: opts.order ?? 'asc',
    maxCount: '0x' + (opts.maxCount ?? 1000).toString(16),
    withMetadata: false,
    excludeZeroValue: false,
  };
  if (opts.contract) params.contractAddresses = [opts.contract];
  if (opts.fromAddress) params.fromAddress = opts.fromAddress;
  if (opts.toAddress) params.toAddress = opts.toAddress;
  if (opts.pageKey) params.pageKey = opts.pageKey;

  const r = await rpc<any>('alchemy_getAssetTransfers', [params]);
  const transfers: Transfer[] = (r.transfers ?? []).map((t: any) => ({
    blockNum: t.blockNum,
    hash: t.hash,
    from: t.from,
    to: t.to,
    value: t.value,
    rawValue: t.rawContract?.value ? BigInt(t.rawContract.value) : 0n,
    asset: t.asset,
    category: t.category,
    tokenId: t.erc721TokenId ?? t.tokenId ?? null,
    contractAddress: t.rawContract?.address ?? null,
  }));
  return { transfers, pageKey: r.pageKey };
}

/** Pull up to `cap` transfers of a single token from genesis, following pagination. */
export async function getAllTokenTransfers(
  contract: Address,
  cap = 5000,
  category: string[] = ['erc20'],
): Promise<Transfer[]> {
  const out: Transfer[] = [];
  let pageKey: string | undefined;
  do {
    const page = await getAssetTransfers({ contract, category, order: 'asc', maxCount: 1000, pageKey });
    out.push(...page.transfers);
    pageKey = page.pageKey;
  } while (pageKey && out.length < cap);
  return out.slice(0, cap);
}

export interface TokenBalance {
  contractAddress: Address;
  tokenBalance: string;
}
export async function getTokenBalances(owner: Address, contracts?: Address[]): Promise<TokenBalance[]> {
  const params: unknown[] = contracts ? [owner, contracts] : [owner, 'erc20'];
  const r = await rpc<any>('alchemy_getTokenBalances', params);
  return (r.tokenBalances ?? []).filter((b: any) => b.tokenBalance && b.tokenBalance !== '0x' + '0'.repeat(64));
}
