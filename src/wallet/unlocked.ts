import { createWalletClient, http, fallback, type WalletClient, type Account } from 'viem';
import { config } from '../config.js';
import { robinhood } from '../chain/constants.js';
import { unlockWallet, listWallets, type WalletGroup } from './keystore.js';

/**
 * In-memory unlocked-wallet registry.
 *
 * Every keystore wallet is decrypted ONCE with MINT_PASSWORD (from .env) at startup and held
 * as a viem WalletClient for the process lifetime. We unlock ALL wallets (not a hand-listed
 * MINT_WALLETS) so a wallet created from Telegram is usable immediately. Keys never leave this
 * module. If MINT_PASSWORD is unset, nothing unlocks and signing stays off.
 */
export interface UnlockedWallet {
  label: string;
  address: `0x${string}`;
  group: WalletGroup;
  account: Account;
  client: WalletClient;
}

const unlocked = new Map<string, UnlockedWallet>();

function unlockInto(label: string, group: WalletGroup): boolean {
  try {
    const { account } = unlockWallet(label, config.mint.password);
    const client = createWalletClient({ account, chain: robinhood, transport: fallback(config.rpcHttps.map((u) => http(u))) });
    unlocked.set(label, { label, address: account.address, group, account, client });
    return true;
  } catch {
    return false;
  }
}

/** Unlock every keystore wallet with MINT_PASSWORD. Returns what succeeded/failed. */
export function initUnlockedWallets(): { unlocked: string[]; failed: string[] } {
  unlocked.clear();
  const ok: string[] = [];
  const failed: string[] = [];
  if (!config.mint.password) return { unlocked: ok, failed };
  for (const w of listWallets()) {
    if (unlockInto(w.label, w.group)) ok.push(w.label);
    else failed.push(w.label);
  }
  return { unlocked: ok, failed };
}

/** Unlock a single wallet at runtime (after creating it from Telegram). */
export function unlockNew(label: string, group: WalletGroup): boolean {
  if (!config.mint.password) return false;
  return unlockInto(label, group);
}

export function forgetWallet(label: string): void { unlocked.delete(label); }
export function renameUnlocked(oldLabel: string, newLabel: string): void {
  const w = unlocked.get(oldLabel);
  if (w) { unlocked.delete(oldLabel); unlocked.set(newLabel, { ...w, label: newLabel }); }
}

export const getUnlocked = (label: string): UnlockedWallet | undefined => unlocked.get(label);
export const listUnlocked = (group?: WalletGroup): UnlockedWallet[] =>
  [...unlocked.values()].filter((w) => !group || w.group === group);
export const mintingReady = (): boolean => listUnlocked('nft').length > 0;
