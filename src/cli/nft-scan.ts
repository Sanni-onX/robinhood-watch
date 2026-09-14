import { discoverActiveMints } from '../nft/discover.js';
import { evaluateMint } from '../nft/engine.js';

/**
 * One-shot NFT scan: find what's actively minting on Robinhood Chain and score each mint.
 * Run: npm run nft
 */
async function main() {
  console.log('discovering active mints on Robinhood Chain…');
  const active = await discoverActiveMints(1000);
  if (!active.length) { console.log('no active ERC721 mints found in recent history.'); return; }

  console.log(`found ${active.length} collections with recent mints. Scoring top ${Math.min(8, active.length)}:\n${'='.repeat(78)}`);
  for (const a of active.slice(0, 8)) {
    try {
      const s = await evaluateMint(a.contract);
      const badge = { strong: '🟢 STRONG', watch: '🟡 WATCH', weak: '🟠 WEAK', avoid: '🔴 AVOID' }[s.verdict];
      const name = s.collection.name || s.collection.symbol || a.contract.slice(0, 12);
      const supply = s.collection.maxSupply ? `${s.collection.totalSupply}/${s.collection.maxSupply} (${s.collection.mintProgressPct?.toFixed(0)}%)` : `${s.collection.totalSupply}/? (open?)`;
      console.log(`\n${badge} ${s.score}  ${name}`);
      console.log(`   ${a.contract}`);
      console.log(`   supply ${supply}  price ${s.collection.mintPriceWei != null ? (Number(s.collection.mintPriceWei) / 1e18).toFixed(5) + ' ETH' : '?'}`);
      console.log(`   momentum: ${s.momentum.mintsTotal} mints, ${(s.momentum.uniqueMinterRatio * 100).toFixed(0)}% unique, ${s.momentum.recentRatePerMin.toFixed(1)}/min, accel ${s.momentum.acceleration.toFixed(1)}x`);
      console.log(`   mint-out ETA: ${s.mintOutEtaMin != null ? s.mintOutEtaMin.toFixed(0) + ' min' : 'n/a'}`);
      console.log(`   flip: ${s.flip.note}`);
      if (s.reasons.length) console.log(`   notes: ${s.reasons.slice(0, 4).join(' | ')}`);
    } catch (e) {
      console.log(`\n   ${a.contract} — eval failed: ${(e as Error).message}`);
    }
  }
  console.log('\n' + '='.repeat(78));
}

main().catch((e) => { console.error(e); process.exit(1); });
