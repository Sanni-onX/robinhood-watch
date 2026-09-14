import 'dotenv/config';
import { createWalletClient, http, type Hex } from 'viem';
import swap from '../execute/swap.bytecode.json' with { type: 'json' };
import { unlockWallet } from '../wallet/keystore.js';
import { config } from '../config.js';
import { robinhood } from '../chain/constants.js';
import { client } from '../chain/client.js';

/**
 * Deploy the SwapExecutor from the `main` trading wallet. Run once:
 *   npm run deploy:swap
 * Then put the printed address into .env as SWAP_EXECUTOR=0x… and `pm2 restart rhwatch`.
 * This spends a little real ETH (gas) — it's a deliberate, one-time on-chain action.
 */
const { account } = unlockWallet('main', config.mint.password);
console.log('deploying SwapExecutor from', account.address);
const wc = createWalletClient({ account, chain: robinhood, transport: http(config.rpcHttp) });
const hash = await wc.deployContract({ abi: swap.abi as any, bytecode: swap.creation as Hex, account, chain: robinhood });
console.log('tx:', hash, '— waiting for receipt…');
const r = await client.waitForTransactionReceipt({ hash });
console.log('\nSTATUS:', r.status, '| gas used:', r.gasUsed.toString());
console.log('DEPLOYED AT:', r.contractAddress);
console.log('\n→ add to .env:  SWAP_EXECUTOR=' + r.contractAddress);
process.exit(0);
