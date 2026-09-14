import type { SafetyReport } from '../safety/engine.js';
import type { PoolMarket } from '../market/dexscreener.js';
import { minLiquidityUsd, safety as safetySettings, t0Gates, snipeOnly, isDegenMode, DEGEN } from '../settings.js';

/**
 * Three tiers, one indexer, separate brains. Each tier answers a different question and
 * has its own risk appetite. A pool can qualify for more than one; we alert the highest it
 * hits. The safety engine has already run — `safety.passed` is a precondition — so here we
 * only judge OPPORTUNITY, never survival.
 *
 * The scoring is intentionally legible, not a black box: every point is traceable to a
 * market fact, so when you're deciding whether to trust a tier you can see why it fired.
 */
export type Tier = 'T0-snipe' | 'T1-momentum' | 'T2-runner';

export interface TierResult {
  tier: Tier;
  qualifies: boolean;
  score: number;       // 0..100 opportunity score (distinct from safety score)
  note: string;
  reasons: string[];
}

/** Smart-money presence among a token's early buyers (from intel/smartmoney). */
export interface SmartSignal { count: number; totalScore: number; }

const ageMin = (m: PoolMarket) => (m.createdAt ? (Date.now() - m.createdAt) / 60000 : Infinity);
const buyRatio = (b: number, s: number) => (b + s > 0 ? b / (b + s) : 0.5);

/** Liquidity this user can actually exit, derived from their position size. */
function liquidityOk(m: PoolMarket): boolean {
  return m.liqUsd >= minLiquidityUsd();
}

/**
 * T0 — launch snipe. Minutes old, liquidity just seeded, first buyers arriving. Highest
 * ceiling, highest risk, and the tier where you're most outgunned by colocated bots. We
 * require the safety gate to have PASSED (so no honeypot) but accept thin data since there
 * isn't much history yet.
 */
export function scoreT0(safety: SafetyReport, m: PoolMarket, smart?: SmartSignal): TierResult {
  const reasons: string[] = [];
  const age = ageMin(m);
  const g = t0Gates();
  const h = safety.holders;
  const holders = h?.holderCount ?? 0;
  const bundle = h?.earlyBundlePct ?? 100;
  const top10 = h?.top10Pct ?? 100;
  const smartCount = smart?.count ?? 0;
  // Breadth ratio: distinct holders per 5-min buy. Low = a few wallets churning to fake a
  // pump; high = many different buyers. This is the core fake-pump discriminator.
  const breadthRatio = m.buys5m > 0 ? holders / m.buys5m : holders > 0 ? 1 : 0;

  // Smart money substitutes for breadth: 2+ proven winner-pickers buying early is a stronger
  // signal than holder count, and it forms EARLIER — which is exactly what lets us enter a
  // launch before the crowd. Either real breadth OR smart-money conviction unlocks T0.
  const breadthOk = holders >= g.minHolders || smartCount >= 2;

  // HARD GATES. Require real participation (breadth) and refuse a parabolic top. We do NOT
  // gate on earlyBundlePct — at a fresh launch it's ~100% for everyone (all buyers are
  // "early"), so it rejected healthy snipes. Whale concentration is handled by the safety
  // engine's top1/top10 reject; here we just need breadth + sane top10 + no vertical spike.
  const qualifies =
    age <= 15 && liquidityOk(m) && m.vol5mUsd > 0 &&
    !!h &&                              // must have holder data
    breadthOk &&                        // real breadth OR smart-money conviction
    top10 <= 85 &&                      // not overwhelmingly top-heavy
    m.change5m <= g.maxSpike5m;         // not a vertical spike we'd be buying the top of

  let score = 0;
  if (smartCount >= 2) { score += 30; reasons.push(`🧠 ${smartCount} smart wallets early`); }
  else if (smartCount === 1) { score += 15; reasons.push(`🧠 1 smart wallet early`); }
  if (age <= 8) { score += 12; reasons.push(`${age.toFixed(0)}min old`); }

  // Breadth is now the headline signal, not price.
  if (holders >= g.minHolders * 2) { score += 28; reasons.push(`${holders} holders`); }
  else { score += 14; reasons.push(`${holders} holders`); }
  if (breadthRatio >= 0.7) { score += 15; reasons.push('broad buyers'); }
  else if (breadthRatio < 0.3) { score -= 20; reasons.push('⚠️ few wallets churning'); }

  // Buy pressure, but one-sided (all buys, no sells) is accumulation-before-dump, not demand.
  const br = buyRatio(m.buys5m, m.sells5m);
  if (br >= 0.6 && br <= 0.92) { score += 15; reasons.push(`buy pressure ${(br * 100).toFixed(0)}%`); }
  else if (br > 0.95 && m.buys5m > 10) { score -= 10; reasons.push('one-sided flow (no sells)'); }

  // Reward MODERATE momentum; a parabolic move is a red flag, not a green one.
  if (m.change5m > 5 && m.change5m <= 40) { score += 12; reasons.push(`+${m.change5m.toFixed(0)}% 5m`); }
  else if (m.change5m > 40) { score += 2; reasons.push(`+${m.change5m.toFixed(0)}% 5m (hot)`); }

  if (bundle < 20) { score += 10; reasons.push(`low sniper bundle ${bundle.toFixed(0)}%`); }
  score += Math.round((safety.score - 70) * 0.3); // headroom above the raised floor

  return { tier: 'T0-snipe', qualifies, score: clamp(score), note: `launch ${age.toFixed(0)}min · ${holders}h`, reasons };
}

/**
 * T1 — early momentum. The sweet spot. 15–180 min old, survived the launch chaos, showing
 * ORGANIC growth: unique buyers climbing, buy pressure sustained, volume/liquidity healthy
 * but not insane (insane = wash). This is where risk-adjusted return is best, so it gets
 * the most nuanced scoring.
 */
export function scoreT1(safety: SafetyReport, m: PoolMarket, smart?: SmartSignal): TierResult {
  const reasons: string[] = [];
  const age = ageMin(m);
  const vlr = m.liqUsd > 0 ? m.vol24Usd / m.liqUsd : Infinity;
  const qualifies =
    age > 15 && age <= 180 &&
    liquidityOk(m) &&
    m.vol1hUsd > 0 &&
    vlr <= safetySettings().maxVolLiqRatio;

  let score = 0;
  const br1 = buyRatio(m.buys24, m.sells24);
  if (br1 >= 0.6) { score += 25; reasons.push(`sustained buy pressure ${(br1 * 100).toFixed(0)}%`); }
  else if (br1 >= 0.52) score += 12;

  // Acceleration: is the recent hour hot relative to the daily average?
  const hourlyAvg = m.vol24Usd / 24;
  if (hourlyAvg > 0 && m.vol1hUsd > hourlyAvg * 1.5) { score += 25; reasons.push(`volume accelerating (${(m.vol1hUsd / hourlyAvg).toFixed(1)}x avg hr)`); }
  else if (hourlyAvg > 0 && m.vol1hUsd > hourlyAvg) score += 10;

  if (m.change1h > 10) { score += 20; reasons.push(`+${m.change1h.toFixed(0)}% 1h`); }
  else if (m.change1h > 0) score += 8;

  // Healthy vol/liq band: enough activity to move, not so much it's fake.
  if (vlr >= 2 && vlr <= 25) { score += 15; reasons.push(`vol/liq ${vlr.toFixed(1)}x (healthy)`); }

  if (safety.holders && safety.holders.holderCount >= 100 && safety.holders.top10Pct < 40) {
    score += 15; reasons.push(`${safety.holders.holderCount} holders, top10 ${safety.holders.top10Pct.toFixed(0)}%`);
  }
  const sc1 = smart?.count ?? 0;
  if (sc1 >= 1) { score += Math.min(20, sc1 * 10); reasons.push(`🧠 ${sc1} smart wallets in early`); }
  return { tier: 'T1-momentum', qualifies, score: clamp(score), note: `${age.toFixed(0)}min · vlr ${vlr.toFixed(1)}x`, reasons };
}

/**
 * T2 — confirmed runner. Hours+ old, deep enough to hold a real position, still trending.
 * Lowest risk, catches the CASHCAT-type moves late but reliably. Enter on continuation, not
 * exhaustion — so we reward strength that hasn't obviously blown off.
 */
export function scoreT2(safety: SafetyReport, m: PoolMarket, smart?: SmartSignal): TierResult {
  const reasons: string[] = [];
  const age = ageMin(m);
  // Don't chase blowoff tops (BOW -38% was a T2 caught mid-spike) and don't catch a falling
  // knife: reject if it's spiking vertically NOW, already up 3x+ on the day (mean-reversion
  // risk), or actively bleeding.
  const qualifies =
    age > 180 && liquidityOk(m) && m.liqUsd >= 50_000 && m.vol24Usd > m.liqUsd &&
    m.change5m < 20 &&          // not a vertical candle right now
    m.change24h < 300 &&        // not already parabolic (up >3x)
    m.change1h > -15;           // not dumping

  let score = 0;
  // Reward healthy trend, not "already up huge" (that's chasing).
  if (m.change24h > 15 && m.change24h <= 120) { score += 20; reasons.push(`+${m.change24h.toFixed(0)}% 24h`); }
  else if (m.change24h > 0) score += 8;
  // Continuation / consolidation: gently positive 1h, calm 5m.
  if (m.change1h > -2 && m.change1h < 25 && m.change5m < 12) { score += 22; reasons.push('steady continuation'); }
  if (m.liqUsd >= 250_000) { score += 20; reasons.push(`deep liq $${Math.round(m.liqUsd / 1000)}k`); }
  else if (m.liqUsd >= 100_000) score += 10;
  const br = buyRatio(m.buys24, m.sells24);
  if (br >= 0.5) { score += 15; reasons.push('buy/sell balanced+'); }
  if (safety.score >= 90) { score += 20; reasons.push('safety 90+'); }
  const sc2 = smart?.count ?? 0;
  if (sc2 >= 2) { score += 10; reasons.push(`🧠 ${sc2} smart wallets got in early`); }
  return { tier: 'T2-runner', qualifies, score: clamp(score), note: `${(age / 60).toFixed(1)}h old`, reasons };
}

/**
 * Minimum SAFETY (not opportunity) score to even alert a tier. Passing the honeypot gate
 * only means "not an outright trap" — a token can clear it and still be 78% held by one
 * wallet (safety ~45). We refuse to surface those. Snipe is loosest because at launch there
 * simply is less history to score; runners are strictest because there's no excuse.
 */
export const MIN_SAFETY: Record<Tier, number> = {
  'T0-snipe': 70,   // raised from 60 — launches need a higher safety bar, they're the riskiest
  'T1-momentum': 70,
  'T2-runner': 75,
};

/** Run tiers, return the best-qualifying one that clears its safety floor. Snipe-only mode
 *  (paused runners) considers just T0. */
export function classify(safety: SafetyReport, m: PoolMarket, smart?: SmartSignal): TierResult | null {
  if (!safety.passed) return null;
  const scored = snipeOnly()
    ? [scoreT0(safety, m, smart)]
    : [scoreT0(safety, m, smart), scoreT1(safety, m, smart), scoreT2(safety, m, smart)];
  const results = scored
    .filter((r) => r.qualifies && safety.score >= (isDegenMode() ? DEGEN.minSafetyScore : MIN_SAFETY[r.tier]))
    .sort((a, b) => b.score - a.score);
  return results[0] ?? null;
}

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
