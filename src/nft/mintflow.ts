import { formatEther, type Address, isAddress } from 'viem';
import { type InlineKeyboard } from '../alerts/telegram.js';
import type { Bot } from '../alerts/bot.js';
import { listUnlocked } from '../wallet/unlocked.js';
import { readCollection } from './collection.js';
import { readMintInfo } from './mintinfo.js';
import { getOpenSeaData } from './opensea.js';
import { quoteMint, executeMint, type MintQuote } from './minter.js';
import { client } from '../chain/client.js';

/**
 * Telegram multi-step mint flow, driven entirely by callback buttons:
 *   m0  Mint pressed      -> show price / cap / floor / top offer / flip, pick amount
 *   m1  amount picked      -> pick wallet(s)
 *   m2  wallet(s) picked   -> two-tap summary (cost, cap check, sim result), CONFIRM
 *   m3  CONFIRM            -> broadcast, report tx hashes
 *   mx  cancel             -> dismiss
 *
 * Everything reversible lives before m3. m3 is the only step that signs, and the minter
 * re-checks the guardrail + re-simulates there, so nothing broadcasts unverified.
 */
const AMOUNTS = [1, 3, 5, 10];
const TX_URL = (h: string) => `https://robinhoodchain.blockscout.com/tx/${h}`;
const eth = (w: bigint) => Number(formatEther(w)).toFixed(5);

// The mint flow runs on the NFT bot. Injected once at startup so steps don't thread it.
let bot: Bot;
export function setMintBot(b: Bot): void { bot = b; }

/** Returns true if it handled the callback. */
export async function handleMintCallback(id: string, data: string, messageId?: number): Promise<boolean> {
  const parts = data.split('|');
  const action = parts[0];
  if (!['m0', 'm1', 'm2', 'm3', 'mx'].includes(action ?? '') || messageId == null) return false;
  const contract = parts[1] as Address;

  if (action === 'mx') {
    await bot.answer(id, 'cancelled');
    await bot.editText(messageId, '❌ Mint cancelled.');
    return true;
  }
  if (!isAddress(contract)) { await bot.answer(id, 'bad contract'); return true; }

  if (action === 'm0') return step0(id, messageId, contract);
  if (action === 'm1') return step1(id, messageId, contract, Number(parts[2]));
  if (action === 'm2') return step2(id, messageId, contract, Number(parts[2]), parts[3] ?? '');
  if (action === 'm3') return step3(id, messageId, contract, Number(parts[2]), parts[3] ?? '');
  return false;
}

/** Build the mint-info view (economics + amount buttons). Shared by the button flow and the
 *  paste-a-CA flow, so both read identically. Returns null if the address isn't a mintable NFT. */
async function buildMintInfoView(contract: Address): Promise<{ text: string; keyboard: InlineKeyboard } | null> {
  const [col, info, os] = await Promise.all([
    readCollection(contract).catch(() => null),
    readMintInfo(contract),
    getOpenSeaData(contract).catch(() => null),
  ]);

  // Sanity: must look like an NFT with a mint (has supply or a discovered mint interface later).
  if (!col?.isErc721 && info.totalSupply == null && info.maxSupply == null) return null;

  const name = col?.name || col?.symbol || contract.slice(0, 10);
  const price = info.mintPriceWei ?? 0n;
  const supply = info.maxSupply ? `${info.totalSupply ?? 0}/${info.maxSupply}` : `${info.totalSupply ?? 0}/?`;
  const lines = [
    `⛏️ <b>Mint · ${name}</b>`,
    `<code>${contract}</code>`,
    `supply ${supply}${col?.mintProgressPct != null ? ` (${col.mintProgressPct.toFixed(0)}%)` : ''}`,
    `mint price: ${info.priceKnown ? `${eth(price)} ETH` : '❓ unknown (will simulate)'}`,
    `max per wallet: ${info.maxPerWallet != null ? info.maxPerWallet.toString() : 'not exposed'}`,
  ];
  if (os?.available) {
    lines.push(`OpenSea floor: ${os.floorEth != null ? os.floorEth + ' ETH' : 'n/a'} · top offer: ${os.topOfferEth != null ? os.topOfferEth.toFixed(4) + ' ETH' : 'n/a'}`);
    if (info.priceKnown && (os.floorEth != null || os.topOfferEth != null)) {
      const cost = Number(formatEther(price));
      const atFloor = os.floorEth != null ? os.floorEth * 0.975 - cost : null;
      const atOffer = os.topOfferEth != null ? os.topOfferEth * 0.975 - cost : null;
      const fmt = (v: number | null) => (v == null ? 'n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(4)} ETH`);
      lines.push(`flip/NFT: at floor ${fmt(atFloor)} · at top offer ${fmt(atOffer)}`);
    }
  } else {
    lines.push(`OpenSea: ${os?.reason ?? 'unavailable'}`);
  }
  lines.push('', 'Choose amount to mint <b>per wallet</b>:');

  const amountRow = AMOUNTS.map((a) => ({ text: `${a}`, callback_data: `m1|${contract}|${a}` }));
  const keyboard: InlineKeyboard = [amountRow, [{ text: '✖️ Cancel', callback_data: 'mx' }]];
  return { text: lines.join('\n'), keyboard };
}

// Step 0 (button path) — edit the alert message into the mint-info view.
async function step0(id: string, messageId: number, contract: Address): Promise<boolean> {
  await bot.answer(id, 'loading mint info…');
  const view = await buildMintInfoView(contract);
  if (!view) { await bot.editText(messageId, '⚠️ that address is not a mintable NFT collection.'); return true; }
  await bot.editText(messageId, view.text, view.keyboard);
  return true;
}

/** Paste-a-CA path — start the mint flow for an address the user sent as a message. */
export async function startMintFromCa(contract: Address): Promise<void> {
  const loading = await bot.send('⛏️ loading mint info…');
  const view = await buildMintInfoView(contract);
  if (!view) {
    if (loading) await bot.editText(loading, '⚠️ that address is not a mintable NFT collection on this chain.');
    else await bot.send('⚠️ that address is not a mintable NFT collection on this chain.');
    return;
  }
  if (loading) await bot.editText(loading, view.text, view.keyboard);
  else await bot.send(view.text, view.keyboard);
}

// Step 1 — pick wallet(s).
async function step1(id: string, messageId: number, contract: Address, amount: number): Promise<boolean> {
  await bot.answer(id);
  const wallets = listUnlocked('nft');
  if (!wallets.length) { await bot.editText(messageId, '⚠️ No unlocked wallets. Set MINT_PASSWORD + MINT_WALLETS and restart.'); return true; }

  const rows: InlineKeyboard = [];
  for (let i = 0; i < wallets.length; i++) {
    const w = wallets[i]!;
    const bal = await client.getBalance({ address: w.address }).catch(() => 0n);
    rows.push([{ text: `${w.label} · ${eth(bal)} ETH`, callback_data: `m2|${contract}|${amount}|${i}` }]);
  }
  if (wallets.length > 1) rows.push([{ text: `🧺 All ${wallets.length} wallets`, callback_data: `m2|${contract}|${amount}|a` }]);
  rows.push([{ text: '✖️ Cancel', callback_data: 'mx' }]);
  await bot.editText(messageId, `⛏️ Mint <b>${amount}</b> per wallet — choose wallet(s):`, rows);
  return true;
}

function selectedWallets(widx: string): string[] {
  const all = listUnlocked('nft');
  if (widx === 'a') return all.map((w) => w.label);
  const i = Number(widx);
  return all[i] ? [all[i]!.label] : [];
}

// Step 2 — build quotes, show summary + CONFIRM.
async function step2(id: string, messageId: number, contract: Address, amount: number, widx: string): Promise<boolean> {
  await bot.answer(id, 'simulating…');
  const labels = selectedWallets(widx);
  if (!labels.length) { await bot.editText(messageId, '⚠️ wallet selection lost — restart the mint.'); return true; }

  const quotes = await Promise.all(labels.map((l) => quoteMint(contract, l, amount)));
  const lines = [`⛏️ <b>Confirm mint</b> · ${amount} per wallet`];
  let total = 0n;
  let anyOk = false;
  for (const q of quotes) {
    if (q.blocked) {
      lines.push(`❌ ${q.wallet}: ${q.blocked}`);
    } else {
      anyOk = true;
      total += q.totalValueWei;
      const fnName = (q.mintFnSig ?? '').split('(')[0]?.replace('function ', '') ?? 'mint';
      lines.push(`✅ ${q.wallet}: ${q.qty} × ${eth(q.pricePerNftWei)} = ${eth(q.totalValueWei)} ETH  (${fnName})`);
    }
  }
  lines.push('', `total: <b>${eth(total)} ETH</b> across ${quotes.filter((q) => !q.blocked).length} wallet(s)`);
  if (!anyOk) {
    lines.push('', '⚠️ nothing mintable — see reasons above.');
    await bot.editText(messageId, lines.join('\n'), [[{ text: '✖️ Close', callback_data: 'mx' }]]);
    return true;
  }
  lines.push('', 'Tap CONFIRM to broadcast real transactions.');
  const kb: InlineKeyboard = [[
    { text: '✅ CONFIRM MINT', callback_data: `m3|${contract}|${amount}|${widx}` },
    { text: '✖️ Cancel', callback_data: 'mx' },
  ]];
  await bot.editText(messageId, lines.join('\n'), kb);
  return true;
}

// Step 3 — broadcast.
async function step3(id: string, messageId: number, contract: Address, amount: number, widx: string): Promise<boolean> {
  await bot.answer(id, 'broadcasting…');
  const labels = selectedWallets(widx);
  await bot.editText(messageId, `⛏️ Broadcasting ${amount} × ${labels.length} wallet(s)…`);

  const lines = [`⛏️ <b>Mint results</b>`];
  for (const label of labels) {
    const quote = await quoteMint(contract, label, amount);
    if (quote.blocked) { lines.push(`❌ ${label}: ${quote.blocked}`); continue; }
    const r = await executeMint(quote);
    if (r.ok && r.txHash) lines.push(`✅ ${label}: <a href="${TX_URL(r.txHash)}">${r.txHash.slice(0, 12)}…</a>`);
    else lines.push(`❌ ${label}: ${r.error}`);
  }
  await bot.editText(messageId, lines.join('\n'));
  return true;
}
