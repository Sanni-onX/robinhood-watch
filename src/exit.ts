/**
 * Exit engine — derived from the rug analysis: on this chain ~75% of tokens we catch
 * pump-then-rug (peak, then LP pulled to zero). So the exit is where survival lives:
 *
 *   1. Liquidity kill-switch — if pool liquidity drops sharply from its peak, the rug is IN
 *      PROGRESS; dump everything immediately. Highest priority, checked first.
 *   2. Quick take-profit (opt-in, off by default) — sell everything the instant a target
 *      multiple hits, no pullback confirmation needed. Mutually exclusive with the ladder.
 *   3. Trailing stop — once in profit, a drop of TRAIL% off the peak price exits the rest.
 *   4. Hard stop — a dud that never ran and is now underwater.
 *   5. Scale-out ladder (default strategy) — take initials at ~2x (recovers cost so a later
 *      rug is house-money), then bank more at 3x / 5x / 10x, leaving a small moon bag.
 *   6. Time stop — cut stragglers after a long window.
 *
 * Pure and testable: given the position + current price/liquidity + peak state, return the
 * single highest-priority action (or null). The paper loop and (later) the live executor both
 * drive off this, so the strategy lives in exactly one place.
 */
export interface Position {
  entryPrice: number;
  peakPrice: number;    // max price seen since entry
  peakLiq: number;      // max pool liquidity seen since entry
  stage: number;        // how many scale-out rungs already taken
  soldFraction: number; // fraction of the ORIGINAL position already sold (0..1)
  ageMin: number;
}
export interface Market { price: number; liq: number; }
export interface ExitAction { sellFraction: number; reason: string; final: boolean; stageAfter: number; }

export interface ExitParams {
  liqKillFrac: number;   // sell-all if liq < peakLiq * this
  trailFrac: number;     // sell-all if price < peakPrice * (1 - this), once in profit
  hardStopX: number;     // sell-all if multiple <= this and never ran
  timeStopMin: number;   // sell-all after this long
  // When set, REPLACES the scale-out ladder: sell the whole position the instant price hits
  // this multiple, rather than waiting for confirmation. Off (null) by default — the ladder
  // stays the default strategy; this is an opt-in switch, not a replacement.
  quickTp: { multiple: number } | null;
}
export const DEFAULT_EXIT: ExitParams = {
  liqKillFrac: 0.55,
  trailFrac: 0.35,
  hardStopX: 0.6,
  timeStopMin: 360,
  quickTp: null,
};

// Scale-out ladder as CUMULATIVE fraction of the ORIGINAL position sold by each multiple.
// Strategy: 30% out at 2x, another 30% at 5x (60% cumulative), then HOLD the remaining 40%
// (protected only by the trailing stop + liquidity kill-switch — a reversal/rug still exits
// it, so it's never hold-to-zero).
const LADDER: { atX: number; cumSold: number }[] = [
  { atX: 3, cumSold: 0.30 },
  { atX: 5, cumSold: 0.60 },
];

export function decideExit(m: Market, p: Position, params: ExitParams = DEFAULT_EXIT): ExitAction | null {
  const mult = p.entryPrice > 0 ? m.price / p.entryPrice : 0;
  const peakMult = p.entryPrice > 0 ? p.peakPrice / p.entryPrice : 0;

  // 1) Liquidity kill-switch — the rug is happening. Get out of everything, now.
  if (p.peakLiq > 0 && m.liq < p.peakLiq * params.liqKillFrac) {
    return { sellFraction: 1, reason: `liquidity pulled (${Math.round((m.liq / p.peakLiq) * 100)}% of peak)`, final: true, stageAfter: p.stage };
  }

  // 2) Quick take-profit (opt-in, off by default) — sell the WHOLE position the instant price
  // hits the target multiple. Built for tokens that pump fast then rug fast: waiting for a
  // trailing-stop pullback to CONFIRM the top means giving back a chunk of the run before
  // exiting — by design, this mode doesn't wait for confirmation, it just takes the money the
  // moment the target is hit. Checked before the trailing stop and REPLACES the ladder entirely
  // while active (mutually exclusive — see decideExit's caller for how to switch between them).
  if (params.quickTp && mult >= params.quickTp.multiple) {
    return { sellFraction: 1, reason: `quick TP ${params.quickTp.multiple}x`, final: true, stageAfter: p.stage + 1 };
  }

  // 3) Trailing stop — only once we've been meaningfully in profit (>=1.5x peak).
  if (peakMult >= 1.5 && m.price < p.peakPrice * (1 - params.trailFrac)) {
    return { sellFraction: 1, reason: `trail stop (−${Math.round(params.trailFrac * 100)}% off peak ${peakMult.toFixed(1)}x)`, final: true, stageAfter: p.stage };
  }

  // 4) Hard stop — a dud that never ran and is now underwater.
  if (peakMult < 1.5 && mult <= params.hardStopX) {
    return { sellFraction: 1, reason: `stop loss (${mult.toFixed(2)}x)`, final: true, stageAfter: p.stage };
  }

  // 5) Scale-out ladder — sell enough of the REMAINING to reach the cumulative target of the
  // ORIGINAL (so "30% at 2x, 30% at 5x" is 30% of original each time, holding exactly 40%).
  // Skipped entirely when quick take-profit mode is active (step 2 already handles the exit).
  if (!params.quickTp && p.stage < LADDER.length) {
    const rung = LADDER[p.stage]!;
    if (mult >= rung.atX) {
      const remaining = Math.max(0, 1 - p.soldFraction);
      const sellFraction = remaining > 0 ? Math.min(1, Math.max(0, (rung.cumSold - p.soldFraction) / remaining)) : 0;
      return { sellFraction, reason: `scale-out ${rung.atX}x → ${Math.round(rung.cumSold * 100)}% sold`, final: false, stageAfter: p.stage + 1 };
    }
  }

  // 6) Time stop — bank whatever's left after the window.
  if (p.ageMin >= params.timeStopMin) {
    return { sellFraction: 1, reason: `time stop (${Math.round(p.ageMin)}min)`, final: true, stageAfter: p.stage };
  }

  return null;
}
