import { createWallet, importWallet, listWallets, unlockWallet } from '../wallet/keystore.js';
import { client } from '../chain/client.js';
import { formatEther, type Hex } from 'viem';
import { createInterface } from 'node:readline';

/**
 * Wallet management CLI. Passwords are read from a hidden prompt, never from argv (argv is
 * visible in process listings and shell history). Keys are generated and stored locally,
 * encrypted — see keystore.ts for the custody rationale.
 *
 * Usage:
 *   npm run wallet -- new <label>
 *   npm run wallet -- import <label>
 *   npm run wallet -- list
 *   npm run wallet -- balance <label>
 */
function prompt(question: string, hidden = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  if (hidden) {
    const out = process.stdout as any;
    (rl as any)._writeToOutput = (s: string) => { if (s.includes(question)) out.write(question); };
  }
  return new Promise((res) => rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); res(a); }));
}

async function main() {
  const [cmd, label] = process.argv.slice(2);

  switch (cmd) {
    case 'new': {
      if (!label) return fail('usage: wallet new <label>');
      const pw = await prompt('set password: ', true);
      const pw2 = await prompt('confirm password: ', true);
      if (pw !== pw2) return fail('passwords do not match');
      if (pw.length < 8) return fail('password must be at least 8 characters');
      const w = createWallet(label, pw);
      console.log(`\ncreated wallet "${w.label}"`);
      console.log(`address: ${w.address}`);
      console.log(`\nFund this address with ETH on Robinhood Chain (4663) for gas + trading.`);
      console.log(`The private key is encrypted in wallets/${label}.json and never leaves this machine.`);
      break;
    }
    case 'import': {
      if (!label) return fail('usage: wallet import <label>');
      const pk = await prompt('private key (0x...): ', true);
      const pw = await prompt('set password: ', true);
      const w = importWallet(label, pk.trim() as Hex, pw);
      console.log(`\nimported "${w.label}" -> ${w.address}`);
      break;
    }
    case 'list': {
      const ws = listWallets();
      if (!ws.length) { console.log('no wallets. create one: npm run wallet -- new <label>'); break; }
      console.log('wallets:');
      for (const w of ws) console.log(`  ${w.label.padEnd(16)} ${w.address}`);
      break;
    }
    case 'balance': {
      if (!label) return fail('usage: wallet balance <label>');
      const w = listWallets().find((x) => x.label === label);
      if (!w) return fail(`no wallet "${label}"`);
      const bal = await client.getBalance({ address: w.address });
      console.log(`${w.address}: ${formatEther(bal)} ETH`);
      break;
    }
    case 'verify': {
      // Prove a wallet can be unlocked with the given password (no signing, no broadcast).
      if (!label) return fail('usage: wallet verify <label>');
      const pw = await prompt('password: ', true);
      const { account } = unlockWallet(label, pw);
      console.log(`unlocked OK -> ${account.address}`);
      break;
    }
    default:
      console.log('commands: new <label> | import <label> | list | balance <label> | verify <label>');
  }
}

function fail(msg: string) { console.error(msg); process.exit(1); }
main().catch((e) => { console.error(e.message); process.exit(1); });
