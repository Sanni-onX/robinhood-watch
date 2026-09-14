import { getAddress, decodeAbiParameters, type Address } from 'viem';
import { client } from '../chain/client.js';

/**
 * On-chain collection reads. Everything the mint-momentum engine needs comes from the
 * contract itself — supply progress, mint price — so it works TODAY on Robinhood Chain even
 * though OpenSea/Alchemy secondary-market data isn't flowing yet. That independence is the
 * point: mint-out prediction should never depend on a third party that may not cover a
 * 10-day-old chain.
 */
const SEL = {
  totalSupply: '0x18160ddd',
  name: '0x06fdde03',
  symbol: '0x95d89b41',
} as const;

// maxSupply / mint price live under many different names across contracts; try them in order.
const MAX_SUPPLY_SELECTORS = ['0xd5abeb01' /*maxSupply*/, '0x6817c76c' /*MAX_SUPPLY*/, '0x32cb6b0c' /*maxTotalSupply*/, '0x009a9b7b' /*maxSupply()*/];
const PRICE_SELECTORS = ['0x6817c76c' /*cost*/, '0xa035b1fe' /*price/mintPrice*/, '0x13faede6' /*cost()*/, '0xd0e30db0' /*n/a*/, '0xc6275255' /*publicPrice*/, '0x91b7f5ed' /*setPrice? skip*/];

async function callUint(addr: Address, sel: string): Promise<bigint | null> {
  try {
    const r = await client.call({ to: addr, data: sel as `0x${string}` });
    if (!r.data || r.data === '0x') return null;
    return BigInt(r.data.slice(0, 66));
  } catch {
    return null;
  }
}
async function callString(addr: Address, sel: string): Promise<string | null> {
  try {
    const r = await client.call({ to: addr, data: sel as `0x${string}` });
    if (!r.data || r.data === '0x') return null;
    try { return decodeAbiParameters([{ type: 'string' }], r.data as `0x${string}`)[0] as string; }
    catch { return Buffer.from(r.data.slice(2), 'hex').toString('utf8').replace(/\0/g, '').trim() || null; }
  } catch {
    return null;
  }
}

export interface Collection {
  address: Address;
  name: string | null;
  symbol: string | null;
  totalSupply: bigint;
  maxSupply: bigint | null;
  mintPriceWei: bigint | null;
  mintProgressPct: number | null; // null if maxSupply unknown
  isErc721: boolean;
}

export async function readCollection(address: Address): Promise<Collection> {
  const addr = getAddress(address);
  const [name, symbol, totalSupply] = await Promise.all([
    callString(addr, SEL.name),
    callString(addr, SEL.symbol),
    callUint(addr, SEL.totalSupply),
  ]);

  let maxSupply: bigint | null = null;
  for (const s of MAX_SUPPLY_SELECTORS) {
    const v = await callUint(addr, s);
    // sanity: a plausible collection cap, and >= what's minted
    if (v && v > 0n && v < 10_000_000n && (totalSupply == null || v >= totalSupply)) { maxSupply = v; break; }
  }

  let mintPriceWei: bigint | null = null;
  for (const s of PRICE_SELECTORS) {
    const v = await callUint(addr, s);
    // plausible mint price: under 100 ETH, and not equal to maxSupply (selector collision guard)
    if (v != null && v < 10n ** 20n && v !== maxSupply) { mintPriceWei = v; break; }
  }

  const ts = totalSupply ?? 0n;
  const mintProgressPct = maxSupply && maxSupply > 0n ? Number((ts * 10000n) / maxSupply) / 100 : null;

  return {
    address: addr, name, symbol,
    totalSupply: ts, maxSupply, mintPriceWei, mintProgressPct,
    isErc721: totalSupply != null,
  };
}
