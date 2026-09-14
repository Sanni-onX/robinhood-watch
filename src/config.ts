import 'dotenv/config';

function req(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`Missing ${k} in .env (copy .env.example)`);
  return v;
}
const num = (k: string, d: number) => Number(process.env[k] ?? d);

const ALCHEMY_KEY = req('ALCHEMY_KEY');
const ALCHEMY_KEY_2 = process.env.ALCHEMY_KEY_2 ?? '';
const KEYS = [ALCHEMY_KEY, ...(ALCHEMY_KEY_2 ? [ALCHEMY_KEY_2] : [])];
const rpc = (k: string) => `https://robinhood-mainnet.g.alchemy.com/v2/${k}`;
const ws = (k: string) => `wss://robinhood-mainnet.g.alchemy.com/v2/${k}`;
const nft = (k: string) => `https://robinhood-mainnet.g.alchemy.com/nft/v3/${k}`;

export const config = {
  rpcHttp: rpc(ALCHEMY_KEY),
  rpcWs: ws(ALCHEMY_KEY),
  nftApi: nft(ALCHEMY_KEY),
  // Fallback lists (primary first). A second Alchemy key kicks in when the first rate-limits.
  rpcHttps: KEYS.map(rpc),
  rpcWss: KEYS.map(ws),
  nftApis: KEYS.map(nft),

  telegram: {
    token: process.env.TELEGRAM_BOT_TOKEN ?? '',
    chatId: process.env.TELEGRAM_CHAT_ID ?? '',
    enabled: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
  },
  // Optional second bot for NFT alerts/minting. Falls back to the main bot when unset.
  nftTelegram: {
    token: process.env.TELEGRAM_NFT_BOT_TOKEN ?? '',
    chatId: process.env.TELEGRAM_CHAT_ID ?? '',
    enabled: Boolean(process.env.TELEGRAM_NFT_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
  },

  /**
   * The liquidity floor is DERIVED from position size, not fixed. A $1 trader and a
   * $5k trader should not see the same pools: the $5k trader would be exit liquidity.
   */
  positionSizeUsd: num('POSITION_SIZE_USD', 100),
  minLiquidityMultiple: num('MIN_LIQUIDITY_MULTIPLE', 50),
  minLiquidityFloorUsd: num('MIN_LIQUIDITY_USD', 15_000),

  safety: {
    maxBuyTaxPct: num('MAX_BUY_TAX_PCT', 10),
    maxSellTaxPct: num('MAX_SELL_TAX_PCT', 10),
    maxTop10HolderPct: num('MAX_TOP10_HOLDER_PCT', 60),
    maxVolLiqRatio: num('MAX_VOL_LIQ_RATIO', 75),
  },

  mode: (process.env.MODE ?? 'paper') as 'paper' | 'live',
  /** Which subsystems to start: 'token' = signals/trading only, 'nft' = minting only, 'both' = everything. */
  runSide: (process.env.RUN_SIDE ?? 'both') as 'token' | 'nft' | 'both',

  mint: {
    password: process.env.MINT_PASSWORD ?? '',
    maxMintEth: num('MAX_MINT_ETH', 0.1),
    // Signing is enabled whenever a password exists; all keystore wallets auto-unlock with it.
    enabled: Boolean(process.env.MINT_PASSWORD),
  },
  openseaKey: process.env.OPENSEA_API_KEY ?? '',
  swapExecutor: (process.env.SWAP_EXECUTOR ?? '') as `0x${string}`, // deployed SwapExecutor address
} as const;

/** The actual liquidity a pool must have for THIS user to be allowed to touch it. */
export function minLiquidityUsd(): number {
  return Math.max(
    config.minLiquidityFloorUsd,
    config.positionSizeUsd * config.minLiquidityMultiple,
  );
}
