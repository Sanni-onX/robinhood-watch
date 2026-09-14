import { createWallet, unlockWallet, listWallets } from '../wallet/keystore.js';
import { rmSync } from 'node:fs';

try { rmSync('wallets', { recursive: true, force: true }); } catch {}

const w = createWallet('test-fren', 'hunter2pass');
console.log('created:', w.address);

const { account } = unlockWallet('test-fren', 'hunter2pass');
console.log('unlock (correct pw):', account.address, account.address === w.address ? '-> MATCH' : '-> MISMATCH');

try {
  unlockWallet('test-fren', 'wrongpass');
  console.log('ERROR: wrong password was accepted!');
} catch (e) {
  console.log('wrong pw rejected:', (e as Error).message);
}

console.log('list:', listWallets().map((x) => `${x.label} ${x.address}`).join(', '));
rmSync('wallets', { recursive: true, force: true });
console.log('cleanup done');
