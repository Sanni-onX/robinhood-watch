// Verifies the export path: a wallet's exported private key round-trips to the same address,
// and wrong passwords are rejected. This is exactly what the /export onMessage handler relies on.
import { rmSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
import { createWallet, unlockWallet } from '../wallet/keystore.js';

try { rmSync('wallets', { recursive: true, force: true }); } catch {}
const created = createWallet('exp-test', 'CorrectHorse9');
console.log('created address:', created.address);

// Correct password -> reveals key -> key must reproduce the same address.
const { account, privateKey } = unlockWallet('exp-test', 'CorrectHorse9');
const reimported = privateKeyToAccount(privateKey).address;
console.log('exported privKey length:', privateKey.length, '(66 = 0x + 64 hex)');
console.log('key round-trips to address:', reimported, reimported === created.address ? '-> MATCH ✅' : '-> MISMATCH ❌');

// Wrong password -> must throw (this is the gate).
try { unlockWallet('exp-test', 'wrong'); console.log('❌ wrong password accepted!'); }
catch { console.log('wrong password rejected ✅'); }

rmSync('wallets', { recursive: true, force: true });
console.log('cleanup done');
