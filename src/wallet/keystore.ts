import { randomBytes, scryptSync, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import type { Address, Hex } from 'viem';

/**
 * Local encrypted keystore. This is the whole point of the "self-hosted, no central
 * custody" decision: a private key is generated ON THIS MACHINE, encrypted at rest with a
 * password-derived key, and never transmitted anywhere. If this project is ever shared with
 * friends, each of them runs their own copy with their own keystore — nobody, including the
 * author, can touch anyone else's funds. The blast radius of a compromise is exactly one
 * user, and only if their password is also taken.
 *
 * Format is the standard Web3 Secret Storage shape (scrypt + aes-256-gcm) so a keystore
 * file is portable to other tools if the user ever wants out.
 */
const DIR = 'wallets';

/** 'token' = the single trading wallet; 'nft' = mint wallets (many). */
export type WalletGroup = 'token' | 'nft';

interface KeystoreFile {
  version: 1;
  label: string;
  address: Address;
  group?: WalletGroup;    // absent on legacy files -> treated as 'nft'
  crypto: {
    cipher: 'aes-256-gcm';
    ciphertext: string;   // hex
    iv: string;           // hex
    tag: string;          // hex (GCM auth tag)
    kdf: 'scrypt';
    salt: string;         // hex
    n: number; r: number; p: number; dklen: number;
  };
  createdAt: number;
}

const path = (label: string) => join(DIR, `${sanitize(label)}.json`);
const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, '_');

function deriveKey(password: string, salt: Buffer, n: number, r: number, p: number, dklen: number): Buffer {
  // maxmem must be raised for these scrypt params or Node throws.
  return scryptSync(password, salt, dklen, { N: n, r, p, maxmem: 256 * 1024 * 1024 });
}

export interface WalletMeta { label: string; address: Address; createdAt: number; group: WalletGroup; }

/** Create a new random wallet, encrypt it under `password`, persist it. Returns address. */
export function createWallet(label: string, password: string, group: WalletGroup = 'nft'): WalletMeta {
  mkdirSync(DIR, { recursive: true });
  if (existsSync(path(label))) throw new Error(`wallet "${label}" already exists`);
  const pk = generatePrivateKey();
  return importWallet(label, pk, password, group);
}

/** Import an existing private key under `label`, encrypted with `password`. */
export function importWallet(label: string, privateKey: Hex, password: string, group: WalletGroup = 'nft'): WalletMeta {
  mkdirSync(DIR, { recursive: true });
  if (existsSync(path(label))) throw new Error(`wallet "${label}" already exists`);
  const account = privateKeyToAccount(privateKey);

  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const n = 1 << 17, r = 8, p = 1, dklen = 32; // n=131072: ~strong, ~0.1s
  const key = deriveKey(password, salt, n, r, p, dklen);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(privateKey.slice(2), 'hex')), cipher.final()]);
  const tag = cipher.getAuthTag();

  const file: KeystoreFile = {
    version: 1, label, address: account.address, group,
    crypto: {
      cipher: 'aes-256-gcm', ciphertext: ct.toString('hex'), iv: iv.toString('hex'),
      tag: tag.toString('hex'), kdf: 'scrypt', salt: salt.toString('hex'), n, r, p, dklen,
    },
    createdAt: Date.now(),
  };
  writeFileSync(path(label), JSON.stringify(file, null, 2), { mode: 0o600 });
  return { label, address: account.address, createdAt: file.createdAt, group };
}

/** Decrypt a wallet's private key. Kept in memory only for the duration of a signing op. */
export function unlockWallet(label: string, password: string): { account: ReturnType<typeof privateKeyToAccount>; privateKey: Hex } {
  const file = JSON.parse(readFileSync(path(label), 'utf8')) as KeystoreFile;
  const c = file.crypto;
  const key = deriveKey(password, Buffer.from(c.salt, 'hex'), c.n, c.r, c.p, c.dklen);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(c.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(c.tag, 'hex'));
  let pt: Buffer;
  try {
    pt = Buffer.concat([decipher.update(Buffer.from(c.ciphertext, 'hex')), decipher.final()]);
  } catch {
    throw new Error('wrong password or corrupted keystore');
  }
  const pk = ('0x' + pt.toString('hex')) as Hex;
  const account = privateKeyToAccount(pk);
  // Sanity: decrypted key must match the stored address.
  if (!timingSafeEqual(Buffer.from(account.address.toLowerCase()), Buffer.from(file.address.toLowerCase())))
    throw new Error('decrypted key does not match stored address');
  return { account, privateKey: pk };
}

export function listWallets(group?: WalletGroup): WalletMeta[] {
  if (!existsSync(DIR)) return [];
  return readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const file = JSON.parse(readFileSync(join(DIR, f), 'utf8')) as KeystoreFile;
      return { label: file.label, address: file.address, createdAt: file.createdAt, group: (file.group ?? 'nft') as WalletGroup };
    })
    .filter((w) => !group || w.group === group)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** Rename a wallet (its keystore file). Fails if the target label already exists. */
export function renameWallet(oldLabel: string, newLabel: string): void {
  const from = path(oldLabel), to = path(newLabel);
  if (!existsSync(from)) throw new Error(`no wallet "${oldLabel}"`);
  if (existsSync(to)) throw new Error(`"${newLabel}" already exists`);
  const file = JSON.parse(readFileSync(from, 'utf8')) as KeystoreFile;
  file.label = newLabel;
  writeFileSync(to, JSON.stringify(file, null, 2), { mode: 0o600 });
  rmSync(from);
}

/** Permanently delete a wallet's keystore file. The caller MUST have warned about balance/export. */
export function deleteWallet(label: string): void {
  const p = path(label);
  if (!existsSync(p)) throw new Error(`no wallet "${label}"`);
  rmSync(p);
}
