import 'dotenv/config';
import { type Address } from 'viem';
import { initUnlockedWallets, listUnlocked } from '../src/wallet/unlocked.js';
import { quoteMint, executeMint } from '../src/nft/minter.js';

const CONTRACT: Address = '0x244e84798679c5a112b0269431898938d00f2f17';
const QTY = 1;

async function main() {
  const { unlocked, failed } = initUnlockedWallets();
  console.log(`Unlocked ${unlocked.length} wallets: ${unlocked.join(', ')}`);
  if (failed.length) console.log(`Failed: ${failed.join(', ')}`);

  const wallets = listUnlocked('nft');
  console.log(`\nMinting ${QTY} from ${CONTRACT} across ${wallets.length} NFT wallets...\n`);

  let minted = 0;
  let errors = 0;
  for (const w of wallets) {
    process.stdout.write(`${w.label}: quoting... `);
    const quote = await quoteMint(CONTRACT, w.label, QTY);
    if (quote.blocked) {
      console.log(`❌ blocked: ${quote.blocked}`);
      errors++;
      continue;
    }
    process.stdout.write(`minting... `);
    const r = await executeMint(quote);
    if (r.ok && r.txHash) {
      console.log(`✅ tx ${r.txHash}`);
      minted++;
    } else {
      console.log(`❌ ${r.error}`);
      errors++;
    }
  }

  console.log(`\nDone: ${minted} minted, ${errors} errors out of ${wallets.length} wallets.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
