import type { Address } from 'viem';
import { defineChain } from 'viem';

/**
 * Robinhood Chain mainnet. Arbitrum Orbit L2, live 2026-07-01.
 *
 * Every address below was discovered empirically off-chain-state, not from docs:
 * the factories by calling `factory()` on live pools pulled from GeckoTerminal,
 * WETH by tallying the most-paired token across those pools. Uniswap's canonical
 * cross-chain addresses (0x1F98431c..., 0x000000000004444c...) have NO bytecode
 * here, so do not assume them.
 */
export const CHAIN_ID = 4663;

export const robinhood = defineChain({
  id: CHAIN_ID,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.mainnet.chain.robinhood.com'] } },
  blockExplorers: { default: { name: 'Explorer', url: 'https://explorer.chain.robinhood.com' } },
});

/** ~100ms blocks => ~864k blocks/day. Never range-scan; subscribe. */
export const BLOCK_TIME_MS = 100;

export const UNIV2_FACTORY: Address = '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f';
export const UNIV3_FACTORY: Address = '0x1f7d7550b1b028f7571e69a784071f0205fd2efa';

/**
 * Router addresses observed transporting DRAINS: a scam token whitelists one of these so it can
 * transferFrom any holder with no approval, and the router swaps the victim's tokens out. Each
 * drainer token whitelists ONE of them (ROBINSCAN→0x922f31, NINJAS→0x6cc528). We impersonate
 * each in the anti-drainer probe (drainer.ts) to catch tokens that whitelist a known router.
 * The code-fingerprint blacklist is the primary defence; this is the behavioural backstop.
 */
export const DRAINER_ROUTERS: Address[] = [
  '0x922f313089976a9de725d1bc62aa470847109c5e',
  '0x6cc5281533156755942f3a216f6955a1f7180d24',
];

export const WETH: Address = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';

/** Tokens that count as "the money side" of a pair. A pool must have one of these. */
export const QUOTE_TOKENS: Record<Address, { symbol: string; decimals: number }> = {
  '0x0bd7d308f8e1639fab988df18a8011f41eacad73': { symbol: 'WETH', decimals: 18 },
  '0xc6911796042b15d7fa4f6cde69e245ddcd3d9c31': { symbol: 'VIRTUAL', decimals: 18 },
};

/** Addresses that mean LP tokens are gone for good. */
export const BURN_ADDRESSES: Address[] = [
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
];

/** Event topic0s we subscribe to. */
export const TOPIC = {
  /** V2 PairCreated(address indexed,address indexed,address,uint256) */
  PairCreated: '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9',
  /** V3 PoolCreated(address indexed,address indexed,uint24 indexed,int24,address) */
  PoolCreated: '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118',
  /** ERC20/721 Transfer(address indexed,address indexed,uint256) */
  Transfer: '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  /** V2 Swap */
  V2Swap: '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822',
  /** V3 Swap */
  V3Swap: '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67',
} as const;

/** GeckoTerminal network slug (verified: `robinhood`, not `robinhood-chain`). */
export const GT_NETWORK = 'robinhood';

/** Address the honeypot simulator bytecode is injected at via eth_call state override. */
export const SIM_ADDRESS: Address = '0x00000000000000000000000000000000515d1111';
/** Throwaway caller whose ETH balance we fabricate in the override. */
export const SIM_CALLER: Address = '0x00000000000000000000000000000000ca11e400';
