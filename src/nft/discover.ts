import type { Address } from 'viem';
import { zeroAddress } from 'viem';
import { getAssetTransfers } from '../chain/alchemy.js';

/**
 * Discover collections that are actively minting right now, by pulling recent ERC721 mints
 * (transfers from the zero address) chain-wide and grouping by contract. The ones with the
 * most recent mints are where attention is — the exact opposite of scanning a static list.
 *
 * We can't range-scan eth_getLogs on the free tier, but getAssetTransfers with order=desc
 * gives us the most recent mints across the whole chain in one call.
 *
 * Ranked by RECENCY (latest mint block), not cumulative count. A collection that burst-minted
 * hundreds of times an hour ago can still dominate a raw-count ranking long after its own
 * activity has stopped, simply because its share of the fixed lookback window hasn't been
 * diluted yet by fresh chain-wide mints — that starved out genuinely new/current mints and
 * made every /nfts call and every scan cycle show the same stale set. Recency-first means a
 * brand-new mint (even with just 1-2 mints so far) surfaces immediately, and a collection
 * whose burst has ended drops down once something more current exists.
 */
export interface ActiveMint {
  contract: Address;
  recentMints: number;
  latestBlock: number;
}

/**
 * Infrastructure NFTs that "mint" constantly but aren't collections to flip: Uniswap LP
 * position managers mint a position NFT on every add-liquidity. Same idea as excluding
 * launchpad contracts on the token side — filter them or every scan is dominated by noise.
 */
const INFRA_NFTS = new Set<string>([
  '0x58daec3116aae6d93017baaea7749052e8a04fa7', // Uniswap v4 Positions NFT
  '0x73991a25c818bf1f1128deaab1492d45638de0d3', // Uniswap v3 Positions NFT-V1
]);

export async function discoverActiveMints(lookback = 1000): Promise<ActiveMint[]> {
  const page = await getAssetTransfers({
    fromAddress: zeroAddress,
    category: ['erc721'],
    order: 'desc',
    maxCount: lookback,
  });

  const byContract = new Map<string, { count: number; latest: number }>();
  for (const t of page.transfers) {
    const c = t.contractAddress?.toLowerCase();
    if (!c || INFRA_NFTS.has(c)) continue;
    const blk = t.blockNum ? parseInt(t.blockNum, 16) : 0;
    const cur = byContract.get(c) ?? { count: 0, latest: 0 };
    cur.count++;
    cur.latest = Math.max(cur.latest, blk);
    byContract.set(c, cur);
  }

  return [...byContract.entries()]
    .map(([contract, v]) => ({ contract: contract as Address, recentMints: v.count, latestBlock: v.latest }))
    .sort((a, b) => b.latestBlock - a.latestBlock || b.recentMints - a.recentMints);
}
