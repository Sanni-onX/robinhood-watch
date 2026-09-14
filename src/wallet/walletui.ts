import { formatEther, parseEther, isAddress, type Address } from 'viem';
import type { Bot } from '../alerts/bot.js';
import type { CallbackEvent, MessageEvent } from '../alerts/bot.js';
import type { InlineKeyboard, InlineButton } from '../alerts/telegram.js';
import { EXPLORER_URL } from '../alerts/telegram.js';
import { config } from '../config.js';
import {
  createWallet, listWallets, renameWallet, deleteWallet, unlockWallet, type WalletGroup,
} from './keystore.js';
import {
  unlockNew, listUnlocked, forgetWallet, renameUnlocked,
} from './unlocked.js';
import { ethBalance, nftHoldings, transferEth, sweepEth, nftTokenList, gatherNfts, collectionsAcross, erc20Holdings, migrateWallet } from './manage.js';

/**
 * Telegram wallet manager, shared by both bots but scoped to a wallet group ('token' = the
 * single trading wallet; 'nft' = mint wallets). Everything edits one message (list ⇄ detail).
 * Money moves (withdraw/distribute) require a typed input then a two-tap confirm — the pending
 * input is held per (chat, group) and consumed by handleWalletMessage.
 */

const PER_PAGE = 6;
const eth = (w: bigint) => (+formatEther(w)).toFixed(5);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

// ---- pending typed-input state -------------------------------------------
type Pending =
  | { type: 'rename'; group: WalletGroup; label: string }
  | { type: 'withdraw'; group: WalletGroup; label: string; to?: Address; amount?: 'all' | bigint }
  | { type: 'distribute'; group: WalletGroup; label: string; amount?: bigint }
  | { type: 'migrate'; group: WalletGroup; label: string };
const pending = new Map<string, Pending>();
const pkey = (chatId: number, group: WalletGroup) => `${chatId}:${group}`;

function nextLabel(group: WalletGroup): string {
  const existing = new Set(listWallets().map((w) => w.label));
  if (group === 'token') { let n = 1; while (existing.has(`main${n === 1 ? '' : n}`)) n++; return n === 1 ? 'main' : `main${n}`; }
  let n = 1; while (existing.has(`mint${n}`)) n++; return `mint${n}`;
}

// ---- key export (password-gated, self-destructing) -------------------------
// Shared by BOTH bots (token + NFT) — a wallet's group doesn't restrict which bot can export
// it, since /export takes a label directly. Keyed by chatId only, so the two bots (different
// chats) never collide even though they share this one map.
const pendingExport = new Map<number, { label: string; expires: number; attempts: number }>();
const EXPORT_WINDOW_MS = 120_000;
const KEY_SELFDESTRUCT_MS = 60_000;

export async function startExport(bot: Bot, chatId: number, label: string): Promise<void> {
  const w = listWallets().find((x) => x.label === label);
  if (!w) { await bot.send(`no wallet "${label}". /wallets to list.`); return; }
  pendingExport.set(chatId, { label, expires: Date.now() + EXPORT_WINDOW_MS, attempts: 0 });
  await bot.send([
    `⚠️ <b>Export ${label}</b> — <code>${w.address}</code>`,
    ``,
    `Reply with the wallet <b>password</b> to reveal its private key.`,
    `• This exposes your key in this chat (Telegram servers + history see it).`,
    `• The key message self-destructs in ${KEY_SELFDESTRUCT_MS / 1000}s.`,
    `• I <b>cannot delete your password message</b> in a private chat — delete it yourself right after.`,
    `• /cancel to abort. Expires in ${EXPORT_WINDOW_MS / 1000}s.`,
  ].join('\n'));
}

export function cancelExport(chatId: number): boolean {
  return pendingExport.delete(chatId);
}

/** Consume a typed reply as an export password. Returns true if a pending export handled it. */
export async function handleExportMessage(bot: Bot, e: MessageEvent): Promise<boolean> {
  const pend = pendingExport.get(e.chatId);
  if (!pend) return false;
  if (Date.now() > pend.expires) { pendingExport.delete(e.chatId); await bot.send('export window expired — /export again.'); return true; }

  const password = e.text.trim();
  try {
    const { account, privateKey } = unlockWallet(pend.label, password);
    pendingExport.delete(e.chatId);
    const msgId = await bot.send([
      `🔑 <b>${pend.label}</b> — <code>${account.address}</code>`,
      ``,
      `<code>${privateKey}</code>`,
      ``,
      `⏳ self-destructs in ${KEY_SELFDESTRUCT_MS / 1000}s. Import it into your wallet NOW, then <b>delete your password message above</b>.`,
    ].join('\n'));
    if (msgId) setTimeout(() => { bot.delete(msgId).catch(() => {}); }, KEY_SELFDESTRUCT_MS);
  } catch {
    pend.attempts += 1;
    if (pend.attempts >= 3) {
      pendingExport.delete(e.chatId);
      await bot.send('❌ too many wrong attempts — export aborted. /export to retry.');
    } else {
      await bot.send(`wrong password (${pend.attempts}/3). try again or /cancel.`);
    }
  }
  return true;
}

// ---- renderers ------------------------------------------------------------

export async function renderWalletList(group: WalletGroup, page: number): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const wallets = listWallets(group);
  const title = group === 'token' ? '💼 <b>Trading wallet</b>' : '💼 <b>Mint wallets</b>';
  if (!wallets.length) {
    return {
      text: `${title}\n\nno wallets yet.`,
      keyboard: [[{ text: '➕ Create wallet', callback_data: 'wcr' }], [{ text: '↻ Refresh', callback_data: 'wl|0' }]],
    };
  }
  const totalPages = Math.ceil(wallets.length / PER_PAGE);
  const p = Math.max(0, Math.min(page, totalPages - 1));
  const slice = wallets.slice(p * PER_PAGE, p * PER_PAGE + PER_PAGE);
  const bals = await Promise.all(slice.map((w) => ethBalance(w.address)));
  const totalAll = (await Promise.all(wallets.map((w) => ethBalance(w.address)))).reduce((s, b) => s + b, 0n);

  const lines: string[] = [];
  const selectBtns: InlineButton[] = [];
  for (let i = 0; i < slice.length; i++) {
    const w = slice[i]!;
    lines.push(`• <b>${w.label}</b> — ${eth(bals[i]!)} ETH\n  <code>${w.address}</code>`);
    selectBtns.push({ text: `${w.label} · ${eth(bals[i]!)}`, callback_data: `wv|${w.label}` });
  }
  const text = [
    `${title} · ${wallets.length} · total ${eth(totalAll)} ETH · pg ${p + 1}/${totalPages}`,
    '',
    lines.join('\n'),
    '',
    '👇 select a wallet to manage',
  ].join('\n');

  const kb: InlineKeyboard = [];
  for (let i = 0; i < selectBtns.length; i += 2) kb.push(selectBtns.slice(i, i + 2));
  const nav: InlineButton[] = [];
  if (p > 0) nav.push({ text: '← Prev', callback_data: `wl|${p - 1}` });
  nav.push({ text: '➕ Create', callback_data: 'wcr' });
  if (p < totalPages - 1) nav.push({ text: 'Next →', callback_data: `wl|${p + 1}` });
  kb.push(nav);
  // Gather all NFTs into one wallet — the multi-wallet mint consolidation.
  if (group === 'nft' && wallets.length > 1) kb.push([{ text: '📦 Gather all NFTs → 1 wallet', callback_data: 'wgn' }]);
  kb.push([{ text: '↻ Refresh', callback_data: `wl|${p}` }]);
  return { text, keyboard: kb };
}

async function renderWalletDetail(group: WalletGroup, label: string): Promise<{ text: string; keyboard: InlineKeyboard } | null> {
  const w = listWallets(group).find((x) => x.label === label);
  if (!w) return null;
  const [bal, nfts] = await Promise.all([ethBalance(w.address), nftHoldings(w.address)]);
  const nftLines = nfts.length
    ? nfts.slice(0, 12).map((n) => `  • ${n.name} ×${n.count}`).join('\n')
    : '  (none)';
  const text = [
    `💼 <b>${w.label}</b> · ${group}`,
    `<code>${w.address}</code>`,
    ``,
    `balance: <b>${eth(bal)} ETH</b>`,
    `NFTs held:`,
    nftLines,
  ].join('\n');
  const kb: InlineKeyboard = [
    [{ text: '📤 Withdraw', callback_data: `wwd|${label}` }, ...(group === 'nft' ? [{ text: '💸 Distribute', callback_data: `wdist|${label}` }] : [])],
    [{ text: '🔑 Export key', callback_data: `wexp|${label}` }, { text: '🔄 Migrate all → new wallet', callback_data: `wmig|${label}` }],
    [{ text: '✏️ Rename', callback_data: `wrn|${label}` }, { text: '🗑 Delete', callback_data: `wdel|${label}` }],
    [{ text: '🔍 Explorer', url: EXPLORER_URL(w.address) }, { text: '⬅ Back', callback_data: 'wl|0' }],
  ];
  return { text, keyboard: kb };
}

// ---- callback handling ----------------------------------------------------

/** Returns true if this callback was a wallet action. `group` comes from which bot fired. */
export async function handleWalletCallback(bot: Bot, group: WalletGroup, e: CallbackEvent): Promise<boolean> {
  const parts = e.data.split('|');
  const [action, arg] = parts;
  if (!action || !action.startsWith('w')) return false;
  const mid = e.messageId;
  const editList = async (pg = 0) => { const v = await renderWalletList(group, pg); if (mid) await bot.editText(mid, v.text, v.keyboard); };
  const editDetail = async (label: string) => { const d = await renderWalletDetail(group, label); if (mid) { if (d) await bot.editText(mid, d.text, d.keyboard); else await editList(); } };

  switch (action) {
    case 'wl': await bot.answer(e.id); await editList(Number(arg ?? 0)); return true;
    case 'wv': await bot.answer(e.id); await editDetail(arg!); return true;
    case 'wcr': {
      await bot.answer(e.id, 'creating…');
      if (!config.mint.password) { await bot.send('⚠️ set MINT_PASSWORD in .env first (it encrypts wallets).'); return true; }
      const label = nextLabel(group);
      const meta = createWallet(label, config.mint.password, group);
      unlockNew(label, group);
      await bot.send(`✅ <b>${label}</b> created (${group}).\nFund it:\n<code>${meta.address}</code>`);
      await editList(0);
      return true;
    }
    case 'wrn': {
      await bot.answer(e.id);
      pending.set(pkey(e.chatId ?? 0, group), { type: 'rename', group, label: arg! });
      await bot.send(`✏️ reply with the new name for <b>${arg}</b> (letters/numbers only).`);
      return true;
    }
    case 'wexp': {
      await bot.answer(e.id);
      await startExport(bot, e.chatId ?? 0, arg!);
      return true;
    }
    case 'wwd': {
      await bot.answer(e.id);
      pending.set(pkey(e.chatId ?? 0, group), { type: 'withdraw', group, label: arg! });
      await bot.send(`📤 withdraw from <b>${arg}</b>\nreply with: <code>&lt;destination address&gt; &lt;amount ETH or "all"&gt;</code>\ne.g. <code>0xabc… 0.5</code> or <code>0xabc… all</code>`);
      return true;
    }
    case 'wdist': {
      await bot.answer(e.id);
      const others = listUnlocked('nft').filter((w) => w.label !== arg);
      if (!others.length) { await bot.send('no other mint wallets to distribute to.'); return true; }
      pending.set(pkey(e.chatId ?? 0, group), { type: 'distribute', group, label: arg! });
      await bot.send(`💸 distribute from <b>${arg}</b> to the other ${others.length} mint wallet(s)\nreply with the ETH amount to send to EACH (e.g. <code>0.02</code>).`);
      return true;
    }
    case 'wdel': {
      await bot.answer(e.id);
      const w = listWallets(group).find((x) => x.label === arg);
      if (!w) { await editList(); return true; }
      const bal = await ethBalance(w.address);
      const warn = bal > 0n ? `\n\n⚠️ this wallet still holds <b>${eth(bal)} ETH</b>. Withdraw or export the key first — deleting is permanent.` : '';
      if (mid) await bot.editText(mid, `🗑 delete <b>${w.label}</b>?${warn}`, [
        [{ text: '✅ Confirm delete', callback_data: `wdelc|${arg}` }, { text: '✖️ Cancel', callback_data: `wv|${arg}` }],
      ]);
      return true;
    }
    case 'wdelc': {
      await bot.answer(e.id, 'deleted');
      try { deleteWallet(arg!); forgetWallet(arg!); } catch { /* ignore */ }
      await editList(0);
      return true;
    }
    case 'wok': { // execute a pending withdraw/distribute after confirm
      await bot.answer(e.id, 'sending…');
      await executePending(bot, e.chatId ?? 0, group, mid);
      return true;
    }
    case 'wcx': {
      await bot.answer(e.id, 'cancelled');
      pending.delete(pkey(e.chatId ?? 0, group));
      await editDetail(arg ?? '');
      return true;
    }
    case 'wgn': { // gather NFTs — first pick WHICH collection (or everything)
      await bot.answer(e.id, 'reading collections…');
      const cols = await collectionsAcross(listWallets('nft').map((w) => ({ label: w.label, address: w.address })));
      if (!cols.length) { if (mid) await bot.editText(mid, '📦 No NFTs held in any mint wallet.', [[{ text: '⬅ Back', callback_data: 'wl|0' }]]); return true; }
      const rows: InlineKeyboard = cols.slice(0, 20).map((c) => [{ text: `${(c.name || c.contract.slice(0, 10)).slice(0, 24)} · ${c.count}`, callback_data: `wgc|${c.contract}` }]);
      rows.unshift([{ text: `🌐 Everything (${cols.reduce((s, c) => s + c.count, 0)} NFTs)`, callback_data: 'wgc|ALL' }]);
      rows.push([{ text: '✖️ Cancel', callback_data: 'wl|0' }]);
      if (mid) await bot.editText(mid, '📦 <b>Gather NFTs</b> — pick a collection to gather:', rows);
      return true;
    }
    case 'wgc': { // chosen collection (or ALL) -> pick the target wallet
      await bot.answer(e.id);
      const sel = arg!; // a contract address, or 'ALL'
      const rows: InlineKeyboard = listWallets('nft').map((w) => [{ text: `→ ${w.label}`, callback_data: `wgtt|${sel}|${w.label}` }]);
      rows.push([{ text: '✖️ Cancel', callback_data: 'wl|0' }]);
      if (mid) await bot.editText(mid, `📦 Gather ${sel === 'ALL' ? 'ALL collections' : 'this collection'} into which wallet?`, rows);
      return true;
    }
    case 'wgtt': { // count + confirm
      await bot.answer(e.id, 'counting…');
      const sel = arg!, target = parts[2]!;
      const others = listWallets('nft').filter((w) => w.label !== target);
      let total = 0;
      for (const w of others) {
        const toks = await nftTokenList(w.address, sel === 'ALL' ? undefined : (sel as any)).catch(() => []);
        total += toks.length;
      }
      const what = sel === 'ALL' ? 'ALL NFTs' : 'this collection';
      if (total === 0) {
        // Nothing to move — skip the confirm step entirely rather than offer a no-op button.
        if (mid) await bot.editText(mid, `✅ <b>Nothing to gather</b> — no other wallet holds ${sel === 'ALL' ? 'any NFTs' : 'this collection'}.\n${target} already has it all (or it was never elsewhere).`, [[{ text: '⬅ Back', callback_data: 'wl|0' }]]);
        return true;
      }
      const text = `📦 <b>Gather ${what} → ${target}</b>\nfrom ${others.length} wallet(s) · ~${total} NFT(s)\n\nOne transfer per NFT (gas each). Confirm?`;
      if (mid) await bot.editText(mid, text, [[{ text: '✅ CONFIRM', callback_data: `wggo|${sel}|${target}` }, { text: '✖️ Cancel', callback_data: 'wl|0' }]]);
      return true;
    }
    case 'wggo': { // execute the gather
      await bot.answer(e.id, 'gathering…');
      const sel = arg!, target = parts[2]!;
      const tw = listWallets('nft').find((w) => w.label === target);
      if (!tw) { await editList(); return true; }
      if (mid) await bot.editText(mid, `📦 Gathering → ${target}… (one tx per NFT, give it a moment)`);
      const labels = listUnlocked('nft').map((w) => w.label);
      const { perWallet, totalSent } = await gatherNfts(target, tw.address, labels, sel === 'ALL' ? undefined : (sel as Address));
      const totalFound = perWallet.reduce((s, p) => s + p.r.total, 0);
      const totalErrors = perWallet.reduce((s, p) => s + p.r.errors.length, 0);

      let lines: string[];
      if (totalFound === 0) {
        // Nothing to move isn't a failure — the other wallets simply don't hold this (they may
        // already be concentrated in the target). Say so plainly instead of "Gathered 0".
        lines = [`✅ <b>Nothing to gather</b> — no other mint wallet holds ${sel === 'ALL' ? 'any NFTs' : 'this collection'}.\n${target} already has it all (or it was never elsewhere).`];
      } else if (totalSent === 0) {
        lines = [`❌ <b>Gather failed</b> — found ${totalFound} NFT(s) elsewhere but moved 0.`];
        for (const p of perWallet) if (p.r.total > 0) lines.push(`${p.label}: ${p.r.sent}/${p.r.total}${p.r.errors[0] ? ` · ${p.r.errors[0]}` : ''}`);
      } else {
        lines = [`📦 <b>Gathered ${totalSent}/${totalFound} NFT(s) → ${target}</b>`];
        for (const p of perWallet) {
          if (p.r.total === 0) continue;
          lines.push(`${p.label}: ${p.r.sent}/${p.r.total}${p.r.errors.length ? ` · ${p.r.errors.length} err` : ''}`);
        }
        if (totalErrors > 0) lines.push(`\n⚠️ ${totalErrors} failed — likely no gas in the source wallet(s).`);
      }
      await bot.send(lines.join('\n'));
      await editList();
      return true;
    }
    case 'wmig': { // migrate everything out — pick a destination
      await bot.answer(e.id);
      const from = arg!;
      const others = listWallets(group).filter((x) => x.label !== from);
      const rows: InlineKeyboard = others.map((x) => [{ text: `→ ${x.label} (${short(x.address)})`, callback_data: `wmigt|${from}|${x.label}` }]);
      rows.push([{ text: '🆕 New fresh wallet', callback_data: `wmign|${from}` }]);
      rows.push([{ text: '📝 Type an address', callback_data: `wmiga|${from}` }]);
      rows.push([{ text: '✖️ Cancel', callback_data: `wv|${from}` }]);
      if (mid) await bot.editText(mid, `🔄 Migrate <b>everything</b> out of <b>${from}</b> (tokens + NFTs + ETH).\nPick a destination:`, rows);
      return true;
    }
    case 'wmigt': { // destination = an existing wallet
      await bot.answer(e.id, 'reading balances…');
      const from = arg!, toLabel = parts[2]!;
      const tw = listWallets(group).find((x) => x.label === toLabel);
      if (!tw) { await editDetail(from); return true; }
      const v = await renderMigrateConfirm(group, from, tw.address as Address, toLabel);
      if (mid && v) await bot.editText(mid, v.text, v.keyboard);
      return true;
    }
    case 'wmign': { // destination = a brand-new wallet (create + unlock)
      await bot.answer(e.id, 'creating fresh wallet…');
      const from = arg!;
      if (!config.mint.password) { await bot.send('⚠️ set MINT_PASSWORD in .env first (it encrypts wallets).'); return true; }
      const label = nextLabel(group);
      const meta = createWallet(label, config.mint.password, group);
      unlockNew(label, group);
      const v = await renderMigrateConfirm(group, from, meta.address as Address, label);
      if (mid && v) await bot.editText(mid, v.text, v.keyboard);
      return true;
    }
    case 'wmiga': { // destination = a typed address
      await bot.answer(e.id);
      pending.set(pkey(e.chatId ?? 0, group), { type: 'migrate', group, label: arg! });
      await bot.send(`🔄 migrate <b>${arg}</b> → reply with the destination address (<code>0x…</code>).`);
      return true;
    }
    case 'wmigo': { // execute the migration
      await bot.answer(e.id, 'migrating…');
      const from = arg!, toAddr = parts[2] as Address;
      if (!toAddr || !isAddress(toAddr)) { await bot.send('bad destination address.'); return true; }
      if (mid) await bot.editText(mid, `🔄 Migrating <b>${from}</b> → <code>${short(toAddr)}</code>…\n(one tx per token & NFT, then ETH — give it a moment)`);
      const r = await migrateWallet(from, toAddr);
      const lines = [
        `🔄 <b>Migration done — ${from} → ${short(toAddr)}</b>`,
        `• tokens: ${r.tokens.sent}/${r.tokens.total}${r.tokens.errors.length ? ` · ${r.tokens.errors.length} couldn't move` : ''}`,
        `• NFTs: ${r.nfts.sent}/${r.nfts.total}${r.nfts.errors.length ? ` · ${r.nfts.errors.length} couldn't move` : ''}`,
        `• ETH: ${r.eth.ok ? `swept ${eth(r.eth.amountWei ?? 0n)} ETH` : `not swept (${r.eth.error})`}`,
      ];
      if (group === 'token') lines.push('', 'ℹ️ To trade from the new wallet, rename it to <b>main</b> (select it → ✏️ Rename).');
      await bot.send(lines.join('\n'));
      await editList(0);
      return true;
    }
    default: return false;
  }
}

/** Summary + confirm for a full wallet migration (tokens + NFTs + ETH). */
async function renderMigrateConfirm(group: WalletGroup, fromLabel: string, toAddr: Address, toName?: string): Promise<{ text: string; keyboard: InlineKeyboard } | null> {
  const w = listWallets(group).find((x) => x.label === fromLabel);
  if (!w) return null;
  const [bal, tokens, nfts] = await Promise.all([
    ethBalance(w.address),
    erc20Holdings(w.address),
    nftTokenList(w.address).catch(() => []),
  ]);
  const text = [
    `🔄 <b>Migrate ${fromLabel} → ${toName ?? short(toAddr)}</b>`,
    `<code>${toAddr}</code>`,
    ``,
    `• ${tokens.length} token(s)`,
    `• ${nfts.length} NFT(s)`,
    `• ${eth(bal)} ETH (swept last, minus gas)`,
    ``,
    tokens.length + nfts.length === 0 && bal === 0n ? '⚠️ nothing to move.' : 'Sends one tx per token & NFT, then the ETH. Confirm?',
  ].join('\n');
  const kb: InlineKeyboard = [[
    { text: '✅ CONFIRM migrate', callback_data: `wmigo|${fromLabel}|${toAddr}` },
    { text: '✖️ Cancel', callback_data: `wv|${fromLabel}` },
  ]];
  return { text, keyboard: kb };
}

/** Consume a typed reply as pending wallet input. Returns true if it was handled. */
export async function handleWalletMessage(bot: Bot, group: WalletGroup, e: MessageEvent): Promise<boolean> {
  const key = pkey(e.chatId, group);
  const p = pending.get(key);
  if (!p) return false;
  const txt = e.text.trim();

  if (p.type === 'rename') {
    const clean = txt.replace(/[^a-zA-Z0-9._-]/g, '');
    if (!clean) { await bot.send('invalid name. try letters/numbers.'); return true; }
    try { renameWallet(p.label, clean); renameUnlocked(p.label, clean); await bot.send(`✅ renamed to <b>${clean}</b>`); }
    catch (err) { await bot.send(`rename failed: ${(err as Error).message}`); }
    pending.delete(key);
    const v = await renderWalletList(group, 0); await bot.send(v.text, v.keyboard);
    return true;
  }

  if (p.type === 'withdraw') {
    const [addr, amtRaw] = txt.split(/\s+/);
    if (!addr || !isAddress(addr) || !amtRaw) { await bot.send('format: <code>&lt;address&gt; &lt;amount|all&gt;</code>'); return true; }
    const amount = amtRaw.toLowerCase() === 'all' ? 'all' : (() => { try { return parseEther(amtRaw); } catch { return null; } })();
    if (amount === null) { await bot.send('bad amount.'); return true; }
    pending.set(key, { ...p, to: addr as Address, amount });
    await bot.send(
      `📤 <b>Confirm withdraw</b>\nfrom ${p.label}\nto <code>${addr}</code>\namount: <b>${amount === 'all' ? 'ALL (minus gas)' : eth(amount) + ' ETH'}</b>`,
      [[{ text: '✅ CONFIRM', callback_data: 'wok' }, { text: '✖️ Cancel', callback_data: `wcx|${p.label}` }]],
    );
    return true;
  }

  if (p.type === 'distribute') {
    let amount: bigint; try { amount = parseEther(txt); } catch { await bot.send('bad amount, e.g. 0.02'); return true; }
    const others = listUnlocked('nft').filter((w) => w.label !== p.label);
    pending.set(key, { ...p, amount });
    await bot.send(
      `💸 <b>Confirm distribute</b>\nfrom ${p.label}\n${eth(amount)} ETH → each of ${others.length} wallet(s)\ntotal: <b>${eth(amount * BigInt(others.length))} ETH</b> (+gas)`,
      [[{ text: '✅ CONFIRM', callback_data: 'wok' }, { text: '✖️ Cancel', callback_data: `wcx|${p.label}` }]],
    );
    return true;
  }

  if (p.type === 'migrate') {
    if (!isAddress(txt)) { await bot.send('not a valid address — reply with a <code>0x…</code> address.'); return true; }
    pending.delete(key);
    const v = await renderMigrateConfirm(p.group, p.label, txt as Address);
    if (v) await bot.send(v.text, v.keyboard);
    else await bot.send('wallet not found.');
    return true;
  }
  return false;
}

async function executePending(bot: Bot, chatId: number, group: WalletGroup, _mid?: number): Promise<void> {
  const key = pkey(chatId, group);
  const p = pending.get(key);
  pending.delete(key);
  if (!p) { await bot.send('nothing pending.'); return; }

  if (p.type === 'withdraw' && p.to) {
    const r = p.amount === 'all' ? await sweepEth(p.label, p.to) : await transferEth(p.label, p.to, p.amount as bigint);
    await bot.send(r.ok ? `✅ sent ${eth(r.amountWei ?? 0n)} ETH\ntx: <code>${r.txHash}</code>` : `❌ ${r.error}`);
    return;
  }
  if (p.type === 'distribute' && p.amount) {
    const others = listUnlocked('nft').filter((w) => w.label !== p.label);
    const lines: string[] = [`💸 <b>Distribute results</b>`];
    for (const w of others) {
      const r = await transferEth(p.label, w.address, p.amount);
      lines.push(r.ok ? `✅ ${w.label}: ${eth(p.amount)} ETH` : `❌ ${w.label}: ${r.error}`);
    }
    await bot.send(lines.join('\n'));
    return;
  }
}
