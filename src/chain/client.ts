import { createPublicClient, http, fallback } from 'viem';
import { config } from '../config.js';
import { robinhood } from './constants.js';

/**
 * HTTP client for reads/simulations. We fall back to the public RPC if Alchemy
 * hiccups, but Alchemy is primary because only it serves alchemy_getAssetTransfers
 * (our only way to look backwards on the free tier — eth_getLogs is capped at a
 * 10-block / ~1-second window here).
 */
export const client = createPublicClient({
  chain: robinhood,
  // Primary Alchemy key → backup Alchemy key (if set) → public RPC. viem's fallback transport
  // fails over automatically on errors, including rate limits.
  transport: fallback([
    ...config.rpcHttps.map((u) => http(u)),
    http('https://rpc.mainnet.chain.robinhood.com'),
  ]),
});

export type PublicClient = typeof client;
