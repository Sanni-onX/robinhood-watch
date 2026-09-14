import 'dotenv/config';
import { createWallet, listWallets } from '../wallet/keystore.js';
const pw = process.env.MINT_PASSWORD;
const label = process.argv[2] || 'mint1';
if (!pw) { console.error('MINT_PASSWORD not set in .env'); process.exit(1); }
const existing = listWallets().find((w) => w.label === label);
if (existing) { console.log(`exists: ${label} -> ${existing.address}`); process.exit(0); }
const w = createWallet(label, pw);
console.log(`CREATED ${w.label} -> ${w.address}`);
