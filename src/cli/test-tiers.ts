import type { Address } from 'viem';
import { initSettings } from '../settings.js';
import { evaluate } from '../safety/engine.js';
import { trendingPools, newPools } from '../market/dexscreener.js';
import { classify, scoreT0 } from '../score/tiers.js';
initSettings();

const pools = [...await newPools(), ...await trendingPools()].filter(p => p.pool.length === 42).slice(0, 14);
console.log(`evaluating ${pools.length} live pools with NEW anti-fake-pump gates\n${'='.repeat(80)}`);
for (const m of pools) {
  const s = await evaluate(m.pool as Address, { liquidityUsd: m.liqUsd, volume24Usd: m.vol24Usd });
  if (!s.passed) { console.log(`⛔ ${m.name.slice(0,20).padEnd(21)} safety-reject: ${(s.hardFail||s.skipped||'').slice(0,40)}`); continue; }
  const t = classify(s, m);
  const h = s.holders;
  const age = m.createdAt ? ((Date.now()-m.createdAt)/60000).toFixed(0)+'min' : '?';
  const t0 = scoreT0(s, m);
  console.log(`${t ? '🎯 '+t.tier.padEnd(12)+' '+String(t.score).padStart(3) : '·  no-tier    '.padEnd(16)} ${m.name.slice(0,18).padEnd(19)} age=${age.padEnd(6)} safety=${s.score} holders=${h?.holderCount??'?'} bundle=${h?.earlyBundlePct?.toFixed(0)??'?'}% ch5m=${m.change5m.toFixed(0)}% ${t0.qualifies?'':'[T0-blocked]'}`);
}
console.log('='.repeat(80));
process.exit(0);
