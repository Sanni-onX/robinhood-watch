import { formatEther, type Address } from 'viem';
import { discoverActiveMints } from '../nft/discover.js';
import { readMintInfo, discoverMintFn, walletMinted } from '../nft/mintinfo.js';
import { getOpenSeaData } from '../nft/opensea.js';

// A throwaway address; discoverMintFn state-overrides its balance, so it needs no real funds.
const TEST_ADDR = '0x1111111111111111111111111111111111111111' as Address;

async function main() {
  const active = await discoverActiveMints(1000);
  console.log(`testing mint-info + mint-fn discovery on ${Math.min(8, active.length)} live mints\n${'='.repeat(76)}`);

  for (const a of active.slice(0, 8)) {
    const info = await readMintInfo(a.contract);
    const price = info.mintPriceWei ?? 0n;
    const disc = await discoverMintFn(a.contract, TEST_ADDR, 1n, price).catch(() => null);
    const os = await getOpenSeaData(a.contract).catch(() => null);

    console.log(`\n${a.contract}`);
    console.log(`  supply ${info.totalSupply ?? '?'}/${info.maxSupply ?? '?'} · price ${info.priceKnown ? formatEther(price) + ' ETH' : '❓'} · maxPerWallet ${info.maxPerWallet ?? 'n/a'}`);
    if (disc) console.log(`  ✅ mint fn: ${disc.fn.sig}  (value for 1 = ${formatEther(disc.value)} ETH)`);
    else console.log(`  ⚠️ no mint fn simulated cleanly (unknown interface, or mint not open)`);
    console.log(`  OpenSea: ${os?.available ? `floor ${os.floorEth} · offer ${os.topOfferEth}` : os?.reason ?? 'n/a'}`);
  }
  console.log('\n' + '='.repeat(76));
}
main().catch((e) => { console.error(e); process.exit(1); });
