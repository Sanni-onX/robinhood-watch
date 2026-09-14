import { config } from './config.js';
import { getSetting, setSetting, allSettings } from './store/db.js';

/**
 * Runtime-tunable settings, editable from Telegram via /set and persisted in SQLite.
 *
 * Precedence: DB value (set from TG) → .env default → hardcoded fallback. Secrets and
 * immutables (RPC keys, bot tokens, wallet password/labels) stay in .env and are NOT here —
 * only knobs a trader legitimately wants to change on the fly live in this layer.
 *
 * Values are cached in memory and refreshed on write, so hot-path reads (every scan, every
 * safety eval) never hit the DB.
 */
export interface SettingDef {
  key: string;
  label: string;
  unit: 'usd' | 'pct' | 'x' | 'eth' | 'enum';
  def: number | string;
  min?: number;
  max?: number;
  choices?: string[];
  desc: string;
}

export const SETTING_DEFS: SettingDef[] = [
  { key: 'buy_size_usd', label: 'default buy size', unit: 'usd', def: config.positionSizeUsd, min: 0.1, desc: 'default trade size; manual buys prompt per-trade' },
  { key: 'slippage_pct', label: 'slippage', unit: 'pct', def: 3, min: 0.1, max: 50, desc: 'max slippage on token buys/sells' },
  { key: 'min_liq_multiple', label: 'min-liq multiple', unit: 'x', def: config.minLiquidityMultiple, min: 1, desc: 'require pool liquidity ≥ buy size × this' },
  { key: 'min_liq_usd', label: 'min-liq floor', unit: 'usd', def: config.minLiquidityFloorUsd, min: 0, desc: 'hard minimum pool liquidity' },
  { key: 'max_buy_tax_pct', label: 'max buy tax', unit: 'pct', def: config.safety.maxBuyTaxPct, min: 0, max: 100, desc: 'reject tokens with buy tax above this' },
  { key: 'max_sell_tax_pct', label: 'max sell tax', unit: 'pct', def: config.safety.maxSellTaxPct, min: 0, max: 100, desc: 'reject tokens with sell tax above this' },
  { key: 'max_top10_pct', label: 'max top-10 holders', unit: 'pct', def: config.safety.maxTop10HolderPct, min: 0, max: 100, desc: 'penalise concentration above this' },
  { key: 'max_vol_liq_ratio', label: 'max vol/liq', unit: 'x', def: config.safety.maxVolLiqRatio, min: 1, desc: 'reject wash-trade signature above this' },
  // Anti-fake-pump gates for the T0 launch-snipe tier.
  { key: 't0_min_holders', label: 'T0 min holders', unit: 'x', def: 20, min: 0, desc: 'launch must have this many real holders (breadth, not snipers)' },
  { key: 't0_max_bundle_pct', label: 'T0 max sniper bundle', unit: 'pct', def: 45, min: 0, max: 100, desc: '(unused as hard gate; kept for scoring)' },
  { key: 't0_max_spike_5m', label: 'T0 max 5m spike', unit: 'pct', def: 120, min: 0, desc: 'reject parabolic launches spiking above this in 5min (buying the top)' },
  // Extreme-concentration hard-reject (ALL tiers) — the pure-loss rug signature.
  { key: 'rug_max_top1', label: 'reject if top-1 holder >', unit: 'pct', def: 60, min: 0, max: 100, desc: 'reject if a single wallet holds more than this (whale/rug setup)' },
  { key: 'rug_max_top10', label: 'reject if top-10 >', unit: 'pct', def: 92, min: 0, max: 100, desc: 'reject if top-10 wallets hold more than this' },
  // Freeze-authority reject: a dev who keeps blacklist()/pause() can stop you selling after you buy.
  { key: 'reject_freeze_authority', label: 'reject blacklist/pause authority', unit: 'enum', def: 'on', choices: ['on', 'off'], desc: 'on = reject tokens whose active owner can blacklist or pause trading' },
  // Fake-volume / wash gate: once a token has real trade count, demand must be spread across wallets.
  { key: 'wash_min_swaps', label: 'wash gate: min swaps to judge', unit: 'x', def: 25, min: 0, desc: 'only apply the unique-trader test once a token has this many trades' },
  { key: 'wash_min_traders', label: 'wash gate: min unique traders', unit: 'x', def: 6, min: 0, desc: 'at that swap count, require at least this many distinct buyers+sellers' },
  { key: 'wash_max_roundtrip_pct', label: 'wash gate: max round-trip %', unit: 'pct', def: 80, min: 0, max: 100, desc: 'reject if more than this % of traders both buy AND sell (wash cycling)' },
  { key: 'max_mint_eth', label: 'max mint spend', unit: 'eth', def: config.mint.maxMintEth, min: 0, desc: 'hard cap per mint transaction' },
  { key: 'mode', label: 'mode', unit: 'enum', def: config.mode, choices: ['paper', 'live'], desc: 'paper = no real trades; live = real buys on snipe' },
  { key: 'snipe_only', label: 'snipe-only (pause runners)', unit: 'enum', def: 'on', choices: ['on', 'off'], desc: 'on = only T0 launch snipes; off = also T1/T2 runners' },
  { key: 'buy_size_eth', label: 'live buy size', unit: 'eth', def: 0.0005, min: 0, desc: 'ETH spent per live snipe buy' },
  { key: 'max_trade_eth', label: 'max per-trade ETH', unit: 'eth', def: 0.01, min: 0, desc: 'hard cap: a single live buy can never exceed this' },
  // Free-mint auto-minter. Off by default (dry-run alerts). Only FREE mints are ever auto-minted.
  { key: 'automint_enabled', label: 'auto-mint free mints', unit: 'enum', def: 'off', choices: ['off', 'on'], desc: 'on = auto-mint qualifying FREE mints (real tx, gas only)' },
  { key: 'automint_qty', label: 'auto-mint qty/wallet', unit: 'x', def: 10, min: 1, desc: 'how many to mint per wallet (capped by per-wallet limit)' },
  { key: 'automint_daily_max', label: 'auto-mint daily cap', unit: 'x', def: 0, min: 0, desc: 'max collections auto-minted per 24h (0 = unlimited; free mints so gas-only)' },
  { key: 'automint_min_unique', label: 'auto-mint min unique minters', unit: 'x', def: 30, min: 0, desc: 'require this many distinct minters (real demand)' },
  { key: 'automint_max_eta_min', label: 'auto-mint max mint-out ETA', unit: 'x', def: 60, min: 1, desc: 'only mint if it sells out within this many minutes' },
  { key: 'automint_min_supply', label: 'auto-mint min supply', unit: 'x', def: 300, min: 0, desc: 'skip collections with maxSupply below this (too small for secondary market)' },
  { key: 'automint_require_opensea', label: 'auto-mint require OpenSea', unit: 'enum', def: 'on', choices: ['on', 'off'], desc: 'on = only auto-mint collections listed on OpenSea (has secondary market)' },
  { key: 'automint_require_offer', label: 'auto-mint require offer', unit: 'enum', def: 'off', choices: ['off', 'on'], desc: 'on = only auto-mint if there is already a live bid on OpenSea' },
  // Mint-vs-live-offer arbitrage alert: mint now, flip straight into an existing OpenSea bid.
  { key: 'nft_flip_min_roi_pct', label: 'flip alert min ROI', unit: 'pct', def: 20, min: 0, desc: 'notify only if minting + instantly selling into the best offer nets at least this much profit' },
  // Quick take-profit: an alternative to the scale-out ladder for fast pump-then-rug tokens —
  // sell EVERYTHING the instant the target multiple hits, no pullback confirmation. Off by
  // default; the ladder remains the default strategy until this is switched on.
  { key: 'quick_tp_enabled', label: 'quick take-profit mode', unit: 'enum', def: 'off', choices: ['off', 'on'], desc: 'on = sell 100% at quick_tp_multiple instead of scale-out ladder' },
  { key: 'quick_tp_multiple', label: 'quick TP target', unit: 'x', def: 3, min: 1.1, desc: 'sell the whole position the instant price hits this multiple (only when quick_tp_enabled=on)' },
  // Degen mode: ONE switch that loosens every probabilistic entry gate (concentration, breadth,
  // liquidity floor, spike tolerance, safety-score bar) and forces quick take-profit — for
  // volume over survival. Does NOT touch the absolute scam gates (honeypot sim, drainer
  // fingerprint, deployer blacklist, freeze-authority, wash-trade) — those catch certain fraud,
  // not risk appetite, and stay on regardless. Your tuned individual settings are untouched
  // underneath; flipping this off instantly restores them.
  { key: 'degen_mode', label: 'degen mode', unit: 'enum', def: 'off', choices: ['off', 'on'], desc: 'on = loosen entry gates + force quick take-profit for max call volume; off = your tuned settings' },
];

/** What degen_mode loosens every probabilistic gate TO — see the setting's comment above for
 * what stays untouched. Not individually exposed as settings: this is meant to be one switch,
 * not six more knobs. */
export const DEGEN = {
  minLiqUsd: 1000,      // real T0 liquidity starts ~$900 — this barely filters anything
  maxTop1: 40,           // vs your tuned rug_max_top1 (default 60) — tighter than base on purpose
  maxTop10: 80,          // vs your tuned rug_max_top10 (default 65)
  minHolders: 5,        // vs t0_min_holders (default 20) — enter on much thinner breadth
  maxSpike5m: 400,      // vs t0_max_spike_5m (default 120) — don't reject an already-hot pump
  minSafetyScore: 45,   // vs the tier's normal safety floor (70 for T0)
  tpMultiple: 3,
};

const DEF_BY_KEY = new Map(SETTING_DEFS.map((d) => [d.key, d]));
const cache = new Map<string, string>();

/** Load persisted overrides into cache. Call once at startup. */
export function initSettings(): void {
  cache.clear();
  const persisted = allSettings();
  for (const d of SETTING_DEFS) cache.set(d.key, persisted[d.key] ?? String(d.def));
}

export function getRaw(key: string): string {
  if (cache.has(key)) return cache.get(key)!;
  const d = DEF_BY_KEY.get(key);
  return d ? (getSetting(key) ?? String(d.def)) : '';
}
export const getNum = (key: string): number => Number(getRaw(key));

export interface SetResult { ok: boolean; message: string }

/** Validate + persist a setting. Returns a human message for the /set reply. */
export function setValue(key: string, raw: string): SetResult {
  const d = DEF_BY_KEY.get(key);
  if (!d) return { ok: false, message: `unknown setting "${key}". /config to list.` };

  let value = raw.trim();
  if (d.unit === 'enum') {
    if (!d.choices!.includes(value)) return { ok: false, message: `${key} must be one of: ${d.choices!.join(', ')}` };
  } else {
    const n = Number(value);
    if (!Number.isFinite(n)) return { ok: false, message: `${key} must be a number` };
    if (d.min != null && n < d.min) return { ok: false, message: `${key} must be ≥ ${d.min}` };
    if (d.max != null && n > d.max) return { ok: false, message: `${key} must be ≤ ${d.max}` };
    value = String(n);
  }
  setSetting(key, value);
  cache.set(key, value);
  return { ok: true, message: `✅ ${d.label} (${key}) = ${fmt(d, value)}` };
}

export function fmt(d: SettingDef, value: string): string {
  switch (d.unit) {
    case 'usd': return `$${Number(value).toLocaleString()}`;
    case 'pct': return `${value}%`;
    case 'x': return `${value}×`;
    case 'eth': return `${value} ETH`;
    default: return value;
  }
}

// ---- convenience typed accessors used across the app ----
export const buySizeUsd = () => getNum('buy_size_usd');
export const slippagePct = () => getNum('slippage_pct');
export const mode = () => getRaw('mode') as 'paper' | 'live';
export const snipeOnly = () => getRaw('snipe_only') === 'on';
export const buySizeEth = () => getNum('buy_size_eth');
export const maxTradeEth = () => getNum('max_trade_eth');
export const maxMintEth = () => getNum('max_mint_eth');
export const isDegenMode = () => getRaw('degen_mode') === 'on';

/** Liquidity a pool must have for the current buy size — derived, not fixed. */
export function minLiquidityUsd(): number {
  const floor = isDegenMode() ? DEGEN.minLiqUsd : getNum('min_liq_usd');
  return Math.max(floor, buySizeUsd() * getNum('min_liq_multiple'));
}

export function safety() {
  return {
    maxBuyTaxPct: getNum('max_buy_tax_pct'),
    maxSellTaxPct: getNum('max_sell_tax_pct'),
    maxTop10HolderPct: getNum('max_top10_pct'),
    maxVolLiqRatio: getNum('max_vol_liq_ratio'),
  };
}

/** T0 launch-snipe anti-fake-pump gates. */
export function t0Gates() {
  if (isDegenMode()) {
    return { minHolders: DEGEN.minHolders, maxBundlePct: getNum('t0_max_bundle_pct'), maxSpike5m: DEGEN.maxSpike5m };
  }
  return {
    minHolders: getNum('t0_min_holders'),
    maxBundlePct: getNum('t0_max_bundle_pct'),
    maxSpike5m: getNum('t0_max_spike_5m'),
  };
}

/** Free-mint auto-minter config. */
export function autoMint() {
  return {
    enabled: getRaw('automint_enabled') === 'on',
    qty: getNum('automint_qty'),
    dailyMax: getNum('automint_daily_max'),
    minUnique: getNum('automint_min_unique'),
    maxEtaMin: getNum('automint_max_eta_min'),
    minSupply: getNum('automint_min_supply'),
    requireOpenSea: getRaw('automint_require_opensea') === 'on',
    requireOffer: getRaw('automint_require_offer') === 'on',
  };
}

/** Whale-concentration reject thresholds (all tiers) — genuine single-holder rug setup. */
export function rugGates() {
  if (isDegenMode()) return { maxTop1: DEGEN.maxTop1, maxTop10: DEGEN.maxTop10 };
  return {
    maxTop1: getNum('rug_max_top1'),
    maxTop10: getNum('rug_max_top10'),
  };
}

/** Minimum ROI% to notify on a mint-price-vs-live-offer flip opportunity. */
export const nftFlipMinRoiPct = () => getNum('nft_flip_min_roi_pct');

/** Quick take-profit mode: null (off) keeps the scale-out ladder; set = sell-all at this multiple.
 * Degen mode forces this on at DEGEN.tpMultiple unless you've explicitly set your own via
 * quick_tp_enabled — your explicit choice always wins over the degen default. */
export function quickTpParams(): { multiple: number } | null {
  if (getRaw('quick_tp_enabled') === 'on') return { multiple: getNum('quick_tp_multiple') };
  if (isDegenMode()) return { multiple: DEGEN.tpMultiple };
  return null;
}

/** Reject tokens whose active owner can freeze selling (blacklist / pause). */
export const rejectFreezeAuthority = () => getRaw('reject_freeze_authority') === 'on';

/** Fake-volume / wash-trade gate thresholds. */
export function washGate() {
  return {
    minSwaps: getNum('wash_min_swaps'),
    minTraders: getNum('wash_min_traders'),
    maxRoundTripPct: getNum('wash_max_roundtrip_pct'),
  };
}

/** Render the whole config for /config. */
export function renderConfig(): string {
  const lines = ['<b>⚙️ Settings</b> (change with /set &lt;key&gt; &lt;value&gt;)', ''];
  for (const d of SETTING_DEFS) lines.push(`<code>${d.key}</code> = <b>${fmt(d, getRaw(d.key))}</b> — ${d.desc}`);
  lines.push('', `derived min liquidity: $${minLiquidityUsd().toLocaleString()}`);
  return lines.join('\n');
}
