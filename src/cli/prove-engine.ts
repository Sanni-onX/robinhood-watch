import type { Address } from 'viem';
import { evaluate } from '../safety/engine.js';
import { GT_NETWORK } from '../chain/constants.js';
import { minLiquidityUsd } from '../config.js';

// Pull live pools and run the FULL safety engine on each.
async function main() {
  const gt = await fetch(
    `https://api.geckoterminal.com/api/v2/networks/${GT_NETWORK}/trending_pools?page=1`,
    { headers: { Accept: 'application/json' } },
  ).then((r) => r.json() as any);

  const pools = (gt.data ?? []).slice(0, 10).map((p: any) => ({
    pool: p.id.replace('robinhood_', '') as Address,
    name: p.attributes.name as string,
    liq: Number(p.attributes.reserve_in_usd ?? 0),
    vol: Number(p.attributes.volume_usd?.h24 ?? 0),
  }));

  console.log(`\nFull safety engine on ${pools.length} live pools`);
  console.log(`min liquidity for this profile: $${minLiquidityUsd().toLocaleString()}\n${'='.repeat(80)}`);

  for (const p of pools) {
    const r = await evaluate(p.pool, { liquidityUsd: p.liq, volume24Usd: p.vol });
    const badge = r.skipped ? '⚪ SKIP' : !r.passed ? '⛔ REJECT' : r.score >= 80 ? `🟢 PASS ${r.score}` : r.score >= 60 ? `🟡 PASS ${r.score}` : `🟠 WEAK ${r.score}`;
    console.log(`\n${badge}  ${p.name}`);
    console.log(`   ${p.pool.slice(0, 20)}…  liq=$${Math.round(p.liq).toLocaleString()} vol24=$${Math.round(p.vol).toLocaleString()}  (${r.ranMs}ms)`);
    if (r.skipped) { console.log(`   skipped: ${r.skipped}`); continue; }
    if (r.info) console.log(`   ${r.info.isV3 ? 'v3' : 'v2'}  token=${r.info.token}  quote=${r.info.quoteSymbol}`);
    if (!r.passed) { console.log(`   HARD FAIL: ${r.hardFail}`); continue; }
    console.log(`   sim: buyTax ${r.sim.buyTaxPct.toFixed(1)}% sellTax ${r.sim.sellTaxPct.toFixed(1)}% recovery ${r.sim.recoveryPct.toFixed(1)}%`);
    if (r.holders) console.log(`   holders: ${r.holders.holderCount} wallets, top1 ${r.holders.top1Pct.toFixed(1)}%, top10 ${r.holders.top10Pct.toFixed(1)}%, earlyBundle ${r.holders.earlyBundlePct.toFixed(1)}%`);
    if (r.deployer) console.log(`   originator: ${r.deployer.originator ?? '?'}  priorTokens=${r.deployer.priorTokenCount}`);
    if (r.liquidity) console.log(`   liquidity: ${r.liquidity.verifiable ? r.liquidity.lpSecuredPct.toFixed(1) + '% secured' : 'v3 (unverifiable)'}`);
    if (r.reasons.length) console.log(`   notes: ${r.reasons.slice(0, 4).join(' | ')}`);
  }
  console.log('\n' + '='.repeat(80));
}

main().catch((e) => { console.error(e); process.exit(1); });
