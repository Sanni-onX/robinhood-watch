import type { Address } from 'viem';
import { config } from '../config.js';
import { nftApiFetch } from '../chain/alchemy.js';
import { getOpenSeaData } from './opensea.js';

/**
 * Secondary-market floor provider — pluggable, and HONEST about absence.
 *
 * Two paths, tried in order:
 *   1. Alchemy NFT API (openSeaMetadata.floorPrice) — fast but historically null on chain 4663.
 *   2. Direct OpenSea API v2 (requires OPENSEA_API_KEY) — reads floor + top collection offer.
 *
 * If both fail, returns null and the engine reports "not computable" instead of guessing.
 */
export interface FloorQuote {
  source: 'alchemy-opensea' | 'opensea-api' | 'none';
  floorEth: number | null;
  topBidEth: number | null;   // what you could actually sell INTO right now
  available: boolean;
}

async function fromAlchemy(contract: Address): Promise<FloorQuote> {
  try {
    const j = await nftApiFetch(`/getContractMetadata?contractAddress=${contract}`);
    if (!j) return none();
    const fp = j?.openSeaMetadata?.floorPrice;
    if (typeof fp === 'number' && fp > 0) {
      return { source: 'alchemy-opensea', floorEth: fp, topBidEth: null, available: true };
    }
    return none();
  } catch {
    return none();
  }
}

/** Fallback: read floor + top offer directly from OpenSea API v2 (the working path on chain 4663). */
async function fromOpenSea(contract: Address): Promise<FloorQuote> {
  try {
    const os = await getOpenSeaData(contract);
    if (!os.available) return none();
    return {
      source: 'opensea-api',
      floorEth: os.floorEth,
      topBidEth: os.topOfferEth,
      available: os.floorEth != null || os.topOfferEth != null,
    };
  } catch {
    return none();
  }
}

const none = (): FloorQuote => ({ source: 'none', floorEth: null, topBidEth: null, available: false });

export async function getFloor(contract: Address): Promise<FloorQuote> {
  // Order of preference; first available wins.
  const alchemy = await fromAlchemy(contract);
  if (alchemy.available) return alchemy;
  const opensea = await fromOpenSea(contract);
  if (opensea.available) return opensea;
  return none();
}

/**
 * Gas-adjusted flip economics. Returns null-bearing fields when the floor is unknown so the
 * caller can say so plainly instead of pretending. OpenSea taker fee default 2.5%; creators
 * may add royalties on top, which we subtract when known.
 */
export interface FlipMath {
  computable: boolean;
  mintCostEth: number;
  floorEth: number | null;
  grossOnFloorEth: number | null;   // floor * (1 - fees - royalty)
  netProfitEth: number | null;      // gross - mintCost - gas
  roiPct: number | null;
  note: string;
}

export function flipMath(opts: {
  mintPriceEth: number;
  floor: FloorQuote;
  gasEth?: number;
  feePct?: number;
  royaltyPct?: number;
}): FlipMath {
  const gas = opts.gasEth ?? 0.0005;
  const fee = (opts.feePct ?? 2.5) / 100;
  const roy = (opts.royaltyPct ?? 0) / 100;
  const mintCost = opts.mintPriceEth + gas;

  if (!opts.floor.available || opts.floor.floorEth == null) {
    return {
      computable: false, mintCostEth: mintCost, floorEth: null,
      grossOnFloorEth: null, netProfitEth: null, roiPct: null,
      note: 'secondary floor unavailable on this chain yet — flip return not computable',
    };
  }
  const floor = opts.floor.floorEth;
  const gross = floor * (1 - fee - roy);
  const net = gross - mintCost;
  const roi = mintCost > 0 ? (net / mintCost) * 100 : Infinity;
  return {
    computable: true, mintCostEth: mintCost, floorEth: floor,
    grossOnFloorEth: gross, netProfitEth: net, roiPct: roi,
    note: net > 0 ? `+${net.toFixed(4)} ETH per mint at floor (${roi.toFixed(0)}% ROI)` : `underwater ${net.toFixed(4)} ETH at floor`,
  };
}
