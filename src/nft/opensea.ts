import type { Address } from 'viem';
import { config } from '../config.js';

/**
 * OpenSea API v2 client for Robinhood Chain (chain slug `robinhood`, confirmed present in
 * OpenSea's supported-chains list). Provides the floor price and top collection offer the
 * user wants before deciding to mint.
 *
 * Requires OPENSEA_API_KEY. Alchemy's openSeaMetadata.floorPrice is null for this chain, so
 * this is the real path. Every call is defensive: any failure returns nulls and the caller
 * says "unavailable" rather than guessing.
 */
const CHAIN = 'robinhood';
const BASE = 'https://api.opensea.io/api/v2';

export interface OpenSeaData {
  available: boolean;
  slug: string | null;
  floorEth: number | null;
  topOfferEth: number | null;
  topOfferer: Address | null;      // who actually has to pay if this offer is accepted
  topOfferWethWei: bigint | null;  // total WETH the offerer would need to cover this offer
  volumeEth: number | null;
  reason?: string;
}

async function osFetch(path: string): Promise<any | null> {
  if (!config.openseaKey) return null;
  try {
    const res = await fetch(`${BASE}${path}`, { headers: { 'X-API-KEY': config.openseaKey, Accept: 'application/json' } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** Map a contract address to its OpenSea collection slug on Robinhood Chain. */
async function contractSlug(contract: Address): Promise<string | null> {
  const j = await osFetch(`/chain/${CHAIN}/contract/${contract}`);
  return j?.collection ?? null;
}

export async function getOpenSeaData(contract: Address): Promise<OpenSeaData> {
  if (!config.openseaKey) {
    return { available: false, slug: null, floorEth: null, topOfferEth: null, topOfferer: null, topOfferWethWei: null, volumeEth: null, reason: 'no OPENSEA_API_KEY set' };
  }
  const slug = await contractSlug(contract);
  if (!slug) {
    return { available: false, slug: null, floorEth: null, topOfferEth: null, topOfferer: null, topOfferWethWei: null, volumeEth: null, reason: 'collection not listed on OpenSea yet' };
  }

  // Floor + volume from stats; best collection offer from the offers endpoint.
  const [stats, offers] = await Promise.all([
    osFetch(`/collections/${slug}/stats`),
    osFetch(`/offers/collection/${slug}`),
  ]);

  const floorEth = stats?.total?.floor_price ?? null;
  const volumeEth = stats?.total?.volume ?? null;

  // Best offer: highest per-item price across active collection offers.
  let topOfferEth: number | null = null;
  let topOfferer: Address | null = null;
  let topOfferWethWei: bigint | null = null;
  for (const o of offers?.offers ?? []) {
    const params = o?.protocol_data?.parameters;
    const consideration = params?.offer?.[0]; // WETH offered
    const startAmount = consideration ? Number(consideration.startAmount) : NaN;
    const qty = Number(params?.consideration?.[0]?.startAmount ?? 1) || 1; // items requested
    if (!Number.isNaN(startAmount)) {
      const perItem = startAmount / 1e18 / qty;
      if (topOfferEth == null || perItem > topOfferEth) {
        topOfferEth = perItem;
        topOfferer = (params?.offerer ?? null) as Address | null;
        topOfferWethWei = BigInt(consideration.startAmount);
      }
    }
  }

  return {
    available: floorEth != null || topOfferEth != null,
    slug,
    floorEth: floorEth != null ? Number(floorEth) : null,
    topOfferEth,
    topOfferer,
    topOfferWethWei,
    volumeEth: volumeEth != null ? Number(volumeEth) : null,
  };
}

/**
 * Mint-now-and-instantly-flip economics: mint at `mintPriceEth`, immediately accept the best
 * live collection offer (`topOfferEth`) via Seaport. Unlike a floor listing — which needs a
 * buyer to show up — an existing offer is a GUARANTEED fill the moment you hold the NFT, so
 * this is a firmer number than floor-based flip math (see floor.ts's flipMath, which this
 * mirrors the fee methodology of). OpenSea's taker fee (~2.5%) and any royalty come off the
 * offer before it reaches you; both are subtracted here rather than assumed away.
 */
export interface OfferFlip {
  computable: boolean;
  mintCostEth: number;
  offerEth: number | null;
  netFromOfferEth: number | null;   // offer * (1 - fee - royalty)
  netProfitEth: number | null;      // netFromOffer - mintCost
  roiPct: number | null;
}

export function offerFlipMath(opts: {
  mintPriceEth: number;
  topOfferEth: number | null;
  gasEth?: number;
  feePct?: number;
  royaltyPct?: number;
}): OfferFlip {
  const gas = opts.gasEth ?? 0.0005;
  const fee = (opts.feePct ?? 2.5) / 100;
  const roy = (opts.royaltyPct ?? 0) / 100;
  const mintCostEth = opts.mintPriceEth + gas;

  if (opts.topOfferEth == null) {
    return { computable: false, mintCostEth, offerEth: null, netFromOfferEth: null, netProfitEth: null, roiPct: null };
  }
  const netFromOfferEth = opts.topOfferEth * (1 - fee - roy);
  const netProfitEth = netFromOfferEth - mintCostEth;
  const roiPct = mintCostEth > 0 ? (netProfitEth / mintCostEth) * 100 : Infinity;
  return { computable: true, mintCostEth, offerEth: opts.topOfferEth, netFromOfferEth, netProfitEth, roiPct };
}
