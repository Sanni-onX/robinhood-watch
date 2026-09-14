import type { Address } from 'viem';
import { db } from '../store/db.js';
import { onePool } from '../market/dexscreener.js';
import { resolvePool } from '../safety/pool.js';
import { analyzeHolders } from '../safety/holders.js';
import { analyzeLiquidity } from '../safety/liquidity.js';
import { analyzeDeployer } from '../safety/deployer.js';

// Every token we tracked (i.e. alerted). Includes peak reached + alert price.
const rows = db.prepare(`
  SELECT DISTINCT pool, token, name, alert_price, peak_price, last_price, alert_ts
  FROM tracked_runs ORDER BY alert_ts DESC
`).all() as any[];

interface Row {
  name: string; label: string; peakX: number; liqNow: number;
  lpSecured: number | null; holders: number; top10: number; bundle: number;
  deployerPrior: number; isLaunchpad: boolean; isV3: boolean;
}

const results: Row[] = [];
console.log(`analyzing ${rows.length} alerted tokens…\n`);

for (const r of rows) {
  try {
    const peakX = r.alert_price > 0 ? r.peak_price / r.alert_price : 0;
    const m = await onePool(r.pool as Address).catch(() => null);
    const liqNow = m?.liqUsd ?? 0;
    const info = await resolvePool(r.pool as Address).catch(() => null);
    const isV3 = info?.isV3 ?? false;

    // Label by CURRENT state: rug = liquidity pulled; runner = big peak + still liquid.
    let label: string;
    if (liqNow < 2000) label = 'RUG';
    else if (peakX >= 3) label = 'RUNNER';
    else if (peakX >= 1.5) label = 'MILD';
    else label = 'FLAT';

    const [holders, liq, dep] = await Promise.all([
      analyzeHolders(r.token as Address, [r.pool as Address]).catch(() => null),
      analyzeLiquidity(r.pool as Address, isV3).catch(() => null),
      analyzeDeployer(r.token as Address).catch(() => null),
    ]);

    const row: Row = {
      name: (r.name || '').split('/')[0].trim().slice(0, 14),
      label, peakX, liqNow,
      lpSecured: liq?.verifiable ? liq.lpSecuredPct : null,
      holders: holders?.holderCount ?? 0,
      top10: holders?.top10Pct ?? 0,
      bundle: holders?.earlyBundlePct ?? 0,
      deployerPrior: dep?.priorTokenCount ?? 0,
      isLaunchpad: dep?.isLaunchpad ?? false,
      isV3,
    };
    results.push(row);
    console.log(`${label.padEnd(7)} ${row.name.padEnd(15)} peak ${peakX.toFixed(1)}x liqNow $${Math.round(liqNow).toLocaleString().padEnd(9)} LP ${row.lpSecured != null ? row.lpSecured.toFixed(0) + '%' : 'v3?'} · ${row.holders}h top10 ${row.top10.toFixed(0)}% bundle ${row.bundle.toFixed(0)}% · deployerPrior ${row.deployerPrior}`);
  } catch (e) {
    console.log(`  err ${r.name}: ${(e as Error).message}`);
  }
}

// ---- aggregate: rugs vs runners ----
function agg(label: string) {
  const g = results.filter((r) => r.label === label);
  if (!g.length) return null;
  const avg = (f: (r: Row) => number) => g.reduce((s, r) => s + f(r), 0) / g.length;
  const pct = (f: (r: Row) => boolean) => (g.filter(f).length / g.length) * 100;
  return {
    n: g.length,
    avgHolders: avg((r) => r.holders),
    avgTop10: avg((r) => r.top10),
    avgBundle: avg((r) => r.bundle),
    lpBurnedPct: pct((r) => (r.lpSecured ?? 0) >= 50),
    v3Pct: pct((r) => r.isV3),
    avgDeployerPrior: avg((r) => r.deployerPrior),
  };
}
console.log('\n================ RUGS vs RUNNERS ================');
for (const label of ['RUG', 'FLAT', 'MILD', 'RUNNER']) {
  const a = agg(label);
  if (!a) continue;
  console.log(`${label}: n=${a.n} · avgHolders ${a.avgHolders.toFixed(0)} · top10 ${a.avgTop10.toFixed(0)}% · bundle ${a.avgBundle.toFixed(0)}% · LP-burned ${a.lpBurnedPct.toFixed(0)}% · v3 ${a.v3Pct.toFixed(0)}% · deployerPrior ${a.avgDeployerPrior.toFixed(1)}`);
}
process.exit(0);
