import type { Address } from 'viem';
import { checkDrainable, tokenFingerprint } from '../safety/drainer.js';
import { db, isBlacklistedFingerprint } from '../store/db.js';

async function verdictLine(name: string, token: Address, pool: Address, expectBad: boolean): Promise<void> {
  const fp = await tokenFingerprint(token).catch(() => null);
  const fpBad = isBlacklistedFingerprint(fp);
  const r = await checkDrainable(token, pool).catch((e) => ({ checked: false, drainable: false, vector: 'error: ' + e.message } as any));
  const caught = fpBad || r.drainable;
  const mark = expectBad ? (caught ? '✅ CAUGHT' : '❌ MISSED') : (caught ? '🚨 FLAGGED' : '🟢 clean');
  const how = fpBad ? 'known drainer template' : r.drainable ? r.vector : !r.checked ? 'slot not found (behavioural n/a)' : 'no drain path';
  console.log(`${name.padEnd(14)} ${mark}  — ${how}`);
}

/**
 * Validates the anti-drainer detector against ground truth:
 *   - ROBINSCAN + NINJAS were confirmed drained on-chain  -> MUST report drainable
 *   - tokens we currently hold that have NOT drained        -> MUST report NOT drainable
 * Run: npx tsx src/cli/validate-drainer.ts
 */

// Confirmed drainers (token, pool). Pool = the pair the drain routed tokens into.
const KNOWN_DRAINERS: { name: string; token: Address; pool: Address }[] = [
  { name: 'ROBINSCAN', token: '0x230ED4CA95b9aEbb6561D8946e1005F18ddB9c40', pool: '0x66A5B489eb1E25aeaFe2ceCF7dB5a203cad77387' },
  { name: 'Ninjas', token: '0x49E82e68d429a96b5696C2593EA865ACC4fFE2ec', pool: '0xf941075a914F153e304F452C24231c6544A95b27' },
];

function livePositions(): { name: string; token: Address; pool: Address }[] {
  try {
    return (db.prepare("SELECT name, token, pool FROM paper_trades WHERE is_live = 1").all() as any[])
      .map((r) => ({ name: r.name as string, token: r.token as Address, pool: r.pool as Address }));
  } catch { return []; }
}

async function run() {
  console.log('=== KNOWN DRAINERS (expect: CAUGHT) ===');
  for (const d of KNOWN_DRAINERS) await verdictLine(d.name, d.token, d.pool, true);

  console.log('\n=== CURRENT LIVE POSITIONS (expect: clean, unless a scam) ===');
  const live = livePositions();
  if (!live.length) console.log('(no live positions in DB)');
  const seen = new Set<string>();
  for (const p of live) {
    const k = (p.name ?? '') + p.token;
    if (seen.has(k)) continue; seen.add(k);
    await verdictLine(p.name ?? '?', p.token, p.pool, false);
  }
}

run().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
