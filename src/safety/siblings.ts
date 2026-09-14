import type { Address } from 'viem';
import { searchPairsByName, type PoolMarket } from '../market/dexscreener.js';
import { evaluate, type SafetyReport } from './engine.js';

/**
 * Copycat / name-squat defense. Confirmed pattern on this chain (2026-07-14): a single viral
 * name draws dozens of separate scam deployments riding the same symbol to bait mis-buys —
 * "TITCAT" had 27 distinct pools, "nothing" 13, "FUR" 6. A bot (or trader) that reacts to
 * whichever instance it happens to see first has no way to know if that's the legitimate
 * launch or one of the copies — there's always a main one, then scam launches follow it.
 *
 * This runs the SAME safety pipeline that already proved reliable at catching the TITCAT/
 * "nothing" traps (honeypot sim, forensics, holder concentration, deployer history) across
 * every currently-active pool sharing a symbol, discards anything that fails it outright, and
 * ranks the survivors by safety score. Full evaluation (not the fast path) is used deliberately
 * — the whale-concentration and wash-trade hard gates only run in full mode, and those are
 * exactly the checks that matter here.
 */
const MAX_TO_EVALUATE = 6; // pre-filter by liquidity before the expensive full safety pass

export interface SiblingCandidate { market: PoolMarket; safety: SafetyReport; }

const symbolOf = (name: string): string => (name || '').split('/')[0]!.trim().toUpperCase();

/**
 * Find every currently-active pool sharing `symbol` (excluding `excludePool`), evaluate the
 * highest-liquidity handful in parallel, and return the ones that PASS safety, best first.
 * Empty array if this symbol turns out to be unique, or nothing else survives the guardrails.
 */
export async function findHealthiestSiblings(symbol: string, excludePool: Address): Promise<SiblingCandidate[]> {
  const wanted = symbol.toUpperCase();
  const matches = await searchPairsByName(symbol).catch(() => [] as PoolMarket[]);
  const others = matches.filter((m) =>
    symbolOf(m.name) === wanted &&
    m.pool.toLowerCase() !== excludePool.toLowerCase() &&
    m.pool.length === 42, // exclude V4 (bytes32 id) pools up front — evaluate() can't assess
  );                      // them yet, so don't burn the evaluation budget on guaranteed skips
  if (!others.length) return [];

  const candidates = [...others].sort((a, b) => b.liqUsd - a.liqUsd).slice(0, MAX_TO_EVALUATE);
  const evaluated = await Promise.all(
    candidates.map(async (m) => {
      const safety = await evaluate(m.pool, { liquidityUsd: m.liqUsd, volume24Usd: m.vol24Usd }).catch(() => null);
      return safety ? { market: m, safety } : null;
    }),
  );

  return evaluated
    .filter((c): c is SiblingCandidate => !!c && c.safety.passed)
    .sort((a, b) => b.safety.score - a.safety.score);
}
