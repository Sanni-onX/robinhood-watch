import { config } from '../config.js';
import type { SafetyReport } from '../safety/engine.js';
import type { BotCommand } from './bot.js';

/**
 * Pure Telegram presentation: keyboard builders, message formatters, URL helpers, and the
 * command lists. No network calls live here — those belong to the Bot class (bot.ts), so
 * these helpers are shared identically by both the token bot and the NFT bot.
 */

export const CHART_URL = (pool: string) => `https://dexscreener.com/robinhood/${pool}`;
export const EXPLORER_URL = (addr: string) => `https://robinhoodchain.blockscout.com/address/${addr}`;

export interface InlineButton { text: string; url?: string; callback_data?: string }
export type InlineKeyboard = InlineButton[][];

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---- keyboards ------------------------------------------------------------

/** `showLiveBuy` adds a manual 🟢 Live Buy row — used when auto-buy was deliberately skipped
 * (e.g. a same-named token was already bought live) but a manual override should still work. */
export function tokenKeyboard(pool: string, opts?: { showLiveBuy?: boolean }): InlineKeyboard {
  const rows: InlineKeyboard = [
    [{ text: '📈 Chart', url: CHART_URL(pool) }, { text: '🔍 Explorer', url: EXPLORER_URL(pool) }],
    [{ text: '🔄 Re-check', callback_data: `rc|${pool}` }, { text: '🔕 Mute 6h', callback_data: `mt|${pool}` }],
    [{ text: '📝 Paper Buy', callback_data: `pb|${pool}` }, { text: '📕 Close', callback_data: `pc|${pool}` }],
  ];
  if (opts?.showLiveBuy) rows.push([{ text: '🟢 Live Buy anyway', callback_data: `lbv|${pool}` }]);
  return rows;
}

/** NFT alert keyboard. The Mint button only appears when minting is enabled. */
export function nftKeyboard(contract: string): InlineKeyboard {
  const rows: InlineKeyboard = [
    [{ text: '🔍 Explorer', url: EXPLORER_URL(contract) }, { text: '🔄 Re-check', callback_data: `nrc|${contract}` }],
  ];
  if (config.mint.enabled) rows.push([{ text: '⛏️ Mint', callback_data: `m0|${contract}` }]);
  rows.push([{ text: '🔕 Mute 6h', callback_data: `nmt|${contract}` }]);
  return rows;
}

// ---- command menus (registered via bot.setCommands) -----------------------

export const TOKEN_BOT_COMMANDS: BotCommand[] = [
  { command: 'help', description: 'show all commands' },
  { command: 'status', description: 'engine status + counts' },
  { command: 'positions', description: 'open positions + close buttons' },
  { command: 'runs', description: 'run tracker — did the algo catch runners?' },
  { command: 'smart', description: 'smart-money wallets the algo watches' },
  { command: 'scoreboard', description: 'paper-trade performance by tier' },
  { command: 'config', description: 'view tunable settings' },
  { command: 'set', description: 'change a setting: /set <key> <value>' },
  { command: 'scan', description: 'evaluate a pool or token address' },
  { command: 'wallets', description: 'list wallets + balances' },
  { command: 'export', description: 'reveal a wallet private key (password-gated)' },
  { command: 'mute', description: 'silence a pool for N hours' },
  { command: 'unmute', description: 'un-silence a pool' },
  { command: 'cancel', description: 'abort a pending export' },
];

export const NFT_BOT_COMMANDS: BotCommand[] = [
  { command: 'help', description: 'NFT bot — mint from alerts' },
  { command: 'nfts', description: 'scan active mints right now' },
  { command: 'automint', description: 'free-mint auto-minter status + toggle' },
  { command: 'list', description: 'list NFTs on OpenSea: /list <contract> <price>' },
  { command: 'wallets', description: 'create + manage mint wallets' },
  { command: 'export', description: 'reveal a wallet private key (password-gated)' },
  { command: 'cancel', description: 'abort a pending export' },
];

// ---- formatters -----------------------------------------------------------

export interface AlertMeta {
  tier: string; name: string;
  liqUsd?: number; vol24Usd?: number; priceChange?: number; momentumNote?: string;
  alreadyBoughtLive?: boolean; // a DIFFERENT contract with this same name was already bought live
}

export function formatTokenAlert(r: SafetyReport, m: AlertMeta): string {
  const dexLabel = r.info?.isV3 ? 'Uniswap v3' : 'Uniswap v2';
  const lines = [
    `🎯 <b>${esc(m.tier)}</b> · <b>${esc(m.name)}</b>`,
    `safety <b>${r.score}/100</b> · ${dexLabel} · ${r.info?.quoteSymbol ?? '?'}-quoted`,
    ``,
    `sim: buy ${r.sim.buyTaxPct.toFixed(1)}% · sell ${r.sim.sellTaxPct.toFixed(1)}% · recovery ${r.sim.recoveryPct.toFixed(1)}%`,
  ];
  if (m.liqUsd != null) lines.push(`liq $${Math.round(m.liqUsd).toLocaleString()}${m.vol24Usd != null ? ` · vol24 $${Math.round(m.vol24Usd).toLocaleString()}` : ''}`);
  if (m.priceChange != null) lines.push(`24h ${m.priceChange >= 0 ? '+' : ''}${m.priceChange.toFixed(1)}%`);
  if (r.holders) lines.push(`holders ${r.holders.holderCount} · top10 ${r.holders.top10Pct.toFixed(0)}% · bundle ${r.holders.earlyBundlePct.toFixed(0)}%`);
  if (m.momentumNote) lines.push(`📈 ${esc(m.momentumNote)}`);
  const notable = r.reasons.filter((x) => /NOT renounced|proxy|blacklist|pull liquidity|serial|holds \d|bundle/i.test(x));
  if (notable.length) lines.push(``, `⚠️ ${esc(notable.slice(0, 3).join(' · '))}`);
  if (m.alreadyBoughtLive) lines.push(``, `🚫 <b>auto-buy skipped</b> — you already bought a different "${esc(m.name.split('/')[0] ?? '')}" contract live. This could be a copycat. Buy manually only if you're sure.`);
  lines.push(``, `<code>${r.token}</code>`);
  return lines.join('\n');
}

export interface SiblingRankItem { pool: string; token: string; score: number; liqUsd: number; medal: string; }

/**
 * Copycat-defense bundle: this name has other active pools; here are the ones that survived
 * the full safety pipeline, ranked. One message, not N — a trader can't tell which of a dozen
 * same-named launches is real just from the name; this is the comparison that answers it.
 */
export function formatSiblingAlert(symbol: string, primary: SiblingRankItem, others: SiblingRankItem[], alreadyBoughtLive?: boolean): string {
  const all = [primary, ...others];
  const lines = [
    `🎯 <b>${esc(symbol)}</b> · ⚠️ ${all.length > 1 ? `${all.length} versions of this name are live` : 'multiple versions of this name are live'} — ranked by safety`,
    `<i>copycats routinely reuse a viral name to bait mis-buys — double-check the contract before you trust a link/CA from anywhere else</i>`,
  ];
  if (alreadyBoughtLive) lines.push(`🚫 <b>auto-buy is off for this name</b> — you already bought a "${esc(symbol)}" contract live before. Pick one below only if you're sure it's the right one.`);
  lines.push(``);
  for (const c of all) {
    lines.push(`${c.medal} safety <b>${c.score}/100</b> · liq $${Math.round(c.liqUsd).toLocaleString()}`);
    lines.push(`<code>${c.token}</code>`);
  }
  return lines.join('\n');
}

/**
 * Paper + Live buy buttons per ranked pool, one row each, plus a chart link for the top pick.
 * No auto-buy happens for a name-collision alert — the trader picks which version to buy live,
 * since only they can tell which one is actually the one they meant to catch.
 */
export function siblingKeyboard(all: SiblingRankItem[]): InlineKeyboard {
  const rows: InlineKeyboard = all.map((c) => [
    { text: `📝 Paper ${c.medal}`, callback_data: `pb|${c.pool}` },
    { text: `🟢 Live ${c.medal}`, callback_data: `lbv|${c.pool}` },
  ]);
  rows.push([{ text: '📈 Chart (top pick)', url: CHART_URL(all[0]!.pool) }]);
  return rows;
}
