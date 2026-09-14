import { parseEther, type Address } from 'viem';
import { safety as safetySettings, rugGates, rejectFreezeAuthority, washGate } from '../settings.js';
import { WETH } from '../chain/constants.js';
import { resolvePool, type PoolInfo } from './pool.js';
import { simulateRoundTrip, type SimReport } from './simulate.js';
import { analyzeContract, type Forensics } from './forensics.js';
import { analyzeHolders, type HolderReport } from './holders.js';
import { analyzeLiquidity, type LiquidityReport } from './liquidity.js';
import { analyzeDeployer, type DeployerReport } from './deployer.js';
import { checkDrainable, tokenFingerprint, type DrainReport } from './drainer.js';
import { isBlacklistedDeployer, isBlacklistedFingerprint } from '../store/db.js';

/**
 * The safety gate. Nothing reaches a scoring tier without passing through here.
 *
 * Design stance: the round-trip simulation is the hard gate — if you can't sell, nothing
 * else matters and we reject outright. Everything else (concentration, mint authority,
 * LP lock, deployer history) is scored into a 0–100 safety number and a list of reasons,
 * so the tiers can set their own risk appetite. A T0 sniper might accept a 60; a T2
 * position-taker should want 85+.
 *
 * A high safety score is NOT a buy signal. It means "not obviously a trap." Upside is the
 * scorer's job; this module only decides what's survivable.
 */
export interface SafetyReport {
  pool: Address;
  token: Address;
  info: PoolInfo | null;
  passed: boolean;          // cleared the hard gate (sellable + within tax bounds)
  skipped?: string;         // set when we CAN'T evaluate (unsupported), distinct from a REJECT
  score: number;            // 0..100, higher = safer
  hardFail?: string;        // set when passed=false due to an actual failure
  reasons: string[];        // scored risk notes
  sim: SimReport;
  forensics?: Forensics;
  holders?: HolderReport;
  liquidity?: LiquidityReport;
  deployer?: DeployerReport;
  ranMs: number;
}

export interface EngineOpts {
  /** WETH notional for the round-trip sim. Small is fine; we measure ratios, not size. */
  simAmountWeth?: bigint;
  /** Skip the slower historical checks (holders/deployer) for a fast pre-screen. */
  fast?: boolean;
  liquidityUsd?: number;
  volume24Usd?: number;
}

export async function evaluate(pool: Address, opts: EngineOpts = {}): Promise<SafetyReport> {
  const t0 = Date.now();
  const simAmount = opts.simAmountWeth ?? parseEther('0.001');
  const reasons: string[] = [];

  // A 32-byte id (66 hex chars) is a Uniswap V4 pool key, not a contract address. V4 uses a
  // singleton PoolManager with per-pool hooks — a different discovery + sim path we haven't
  // built yet. Skip cleanly rather than mislabel it a failure.
  if (pool.length !== 42) {
    return skip(pool, pool, null, 'Uniswap V4 pool (bytes32 id) — not yet supported', t0);
  }

  const sf = safetySettings();

  const info = await resolvePool(pool);
  if (!info) {
    return skip(pool, pool, null, 'could not resolve pool token0/token1 (non-standard pool)', t0);
  }

  // The round-trip sim funds itself with WETH via deposit(). A non-WETH-quoted pool can't be
  // simulated this way (we'd need to acquire the quote asset first), so skip rather than
  // report a false honeypot. Most RH-chain memecoins are WETH-quoted; VIRTUAL etc. are a TODO.
  if (info.quote.toLowerCase() !== WETH.toLowerCase()) {
    return skip(pool, info.token, info, `${info.quoteSymbol}-quoted pool — sim requires WETH (not yet supported)`, t0);
  }

  // 0) FAST HARD GATE: is this a known drainer template? Every token minted from the same scam
  // factory shares a code fingerprint (ROBINSCAN/NINJAS etc. — whitelist a router that can move
  // any holder's balance with no approval). Reject on sight, before spending a sim on it.
  const fp = await tokenFingerprint(info.token).catch(() => null);
  if (fp && isBlacklistedFingerprint(fp)) {
    return hardFail(pool, info.token, info, 'known wallet-drainer code template — will move your tokens out after you buy', t0);
  }

  // 1) HARD GATE: can we actually round-trip? This is non-negotiable.
  const sim = await simulateRoundTrip(pool, info.token, info.isV3, simAmount);
  if (sim.isHoneypot) {
    const r = hardFail(pool, info.token, info, sim.reason ?? 'honeypot', t0);
    r.sim = sim;
    return r;
  }
  if (sim.buyTaxPct > sf.maxBuyTaxPct) {
    const r = hardFail(pool, info.token, info, `buy tax ${sim.buyTaxPct.toFixed(1)}% > ${sf.maxBuyTaxPct}%`, t0);
    r.sim = sim; return r;
  }
  if (sim.sellTaxPct > sf.maxSellTaxPct) {
    const r = hardFail(pool, info.token, info, `sell tax ${sim.sellTaxPct.toFixed(1)}% > ${sf.maxSellTaxPct}%`, t0);
    r.sim = sim; return r;
  }

  // vol/liq wash-trade / pulled-LP sanity (Cap: $7 liq, $2.5M vol).
  if (opts.liquidityUsd && opts.volume24Usd && opts.liquidityUsd > 0) {
    const ratio = opts.volume24Usd / opts.liquidityUsd;
    if (ratio > sf.maxVolLiqRatio) {
      const r = hardFail(pool, info.token, info, `vol/liq ratio ${Math.round(ratio)}x > ${sf.maxVolLiqRatio}x — wash/pulled-LP signature`, t0);
      r.sim = sim; return r;
    }
  }

  // 2) SCORED CHECKS. Start at 100, subtract for each risk.
  let score = 100;
  score -= (sim.buyTaxPct + sim.sellTaxPct) * 1.5; // real friction, lightly penalised

  const forensics = await analyzeContract(info.token);
  reasons.push(...forensics.flags);

  // HARD GATE: freeze authority. A live owner with blacklist()/pause() can stop you selling
  // AFTER you buy — the honeypot sim only proves you can sell right now, not that you still
  // can once the dev flips a switch. Reject unless that power is renounced (or none exists).
  if (rejectFreezeAuthority() && !forensics.ownerRenounced && (forensics.hasBlacklist || forensics.hasPause)) {
    const which = [forensics.hasBlacklist && 'blacklist', forensics.hasPause && 'pause'].filter(Boolean).join(' + ');
    const r = hardFail(pool, info.token, info, `owner can freeze trading (${which}) and is NOT renounced — can block your exit`, t0);
    r.sim = sim; r.forensics = forensics;
    return r;
  }

  if (forensics.isProxy) score -= 35;
  if (forensics.hasMint && !forensics.ownerRenounced) score -= 25;
  if (forensics.hasBlacklist && !forensics.ownerRenounced) score -= 30;
  if (forensics.hasPause && !forensics.ownerRenounced) score -= 15;
  if (forensics.hasFeeSetter && !forensics.ownerRenounced) score -= 20;

  const liquidity = await analyzeLiquidity(pool, info.isV3);
  reasons.push(...liquidity.flags);
  if (liquidity.verifiable && liquidity.lpSecuredPct < 50) score -= 30;

  let holders: HolderReport | undefined;
  let deployer: DeployerReport | undefined;
  if (!opts.fast) {
    [holders, deployer] = await Promise.all([
      analyzeHolders(info.token, [pool]).catch(() => undefined),
      analyzeDeployer(info.token).catch(() => undefined),
    ]);
    if (holders) {
      reasons.push(...holders.flags);
      // HARD REJECT on a single-whale holder — the clearest rug setup (one wallet can dump/pull
      // on everyone). We DON'T use earlyBundlePct here: at a fresh launch every holder is an
      // "early" buyer, so bundle is ~100% even for healthy launches — using it rejected every
      // T0 snipe. Whale concentration (top1/top10) is age-independent and is the real signal;
      // pump-then-rug damage is covered by the exit engine's liquidity kill-switch anyway.
      const rg = rugGates();
      if (holders.top1Pct > rg.maxTop1 || holders.top10Pct > rg.maxTop10) {
        const r = hardFail(pool, info.token, info, `whale concentration (top1 ${holders.top1Pct.toFixed(0)}% · top10 ${holders.top10Pct.toFixed(0)}%) — rug setup`, t0);
        r.sim = sim; r.forensics = forensics; r.holders = holders; r.liquidity = liquidity; r.deployer = deployer;
        return r;
      }
      // HARD GATE: fake volume. Real demand is spread across many wallets. Once a token has a
      // meaningful trade count, too few unique traders — or most of them round-tripping (buying
      // AND selling) — is a wash-trade signature, not organic interest. Fresh launches have few
      // swaps so this never fires on them (poolSwaps < minSwaps).
      const wg = washGate();
      if (holders.poolSwaps >= wg.minSwaps && holders.uniqueTraders < wg.minTraders) {
        const r = hardFail(pool, info.token, info, `fake volume — ${holders.poolSwaps} swaps but only ${holders.uniqueTraders} unique traders (wash)`, t0);
        r.sim = sim; r.forensics = forensics; r.holders = holders; r.liquidity = liquidity; r.deployer = deployer;
        return r;
      }
      // Round-trip wash: nearly all traders both buy AND sell. In a BROAD market that's just
      // normal churn, so only reject when the trader set is also narrow (few wallets cycling
      // volume among themselves). A wide, diverse market is never rejected on this.
      if (holders.poolSwaps >= wg.minSwaps && holders.roundTripPct > wg.maxRoundTripPct && holders.uniqueTraders < 40) {
        const r = hardFail(pool, info.token, info, `wash trade — ${holders.roundTripPct.toFixed(0)}% of just ${holders.uniqueTraders} traders both buy & sell (cycling volume)`, t0);
        r.sim = sim; r.forensics = forensics; r.holders = holders; r.liquidity = liquidity; r.deployer = deployer;
        return r;
      }
      if (holders.top1Pct > 25) score -= 15;
      if (holders.top10Pct > sf.maxTop10HolderPct) score -= 20;
      if (holders.earlyBundlePct > 40) score -= 20;
    }
    if (deployer) {
      reasons.push(...deployer.flags);
      // Serial-scammer backstop: if this originator has drained one of our live positions
      // before, never touch anything they launch again. Certain, and independent of the sim.
      if (isBlacklistedDeployer(deployer.originator)) {
        const r = hardFail(pool, info.token, info, `deployer ${deployer.originator?.slice(0, 10)}… drained a prior position — blacklisted`, t0);
        r.sim = sim; r.forensics = forensics; r.holders = holders; r.liquidity = liquidity; r.deployer = deployer;
        return r;
      }
      // Only an EOA originator's token count is a rug signal. A launchpad/factory contract
      // handling many tokens is just infrastructure — penalising it flags every token equally.
      if (!deployer.isLaunchpad) {
        if (deployer.priorTokenCount >= 8) score -= 30;
        else if (deployer.priorTokenCount >= 3) score -= 12;
      }
    }
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  // FINAL HARD GATE — is it safe to HOLD? The round-trip sim proves buy+sell, but a whole
  // scam class passes that and then moves the tokens straight out of your wallet in a tx you
  // never signed (confirmed on-chain: ROBINSCAN/NINJAS via the Universal Router). We fabricate
  // a holder and check whether any third party can pull their balance with no approval. This
  // runs only on tokens that already cleared every other gate, so its cost is paid rarely.
  const drain = await checkDrainable(info.token, pool, deployer?.originator).catch((): DrainReport => ({ checked: false, drainable: false }));
  if (drain.drainable) {
    const r = hardFail(pool, info.token, info, `DRAINER — ${drain.vector}`, t0);
    r.sim = sim; r.forensics = forensics; r.holders = holders; r.liquidity = liquidity; r.deployer = deployer;
    return r;
  }
  if (drain.checked) reasons.push('hold-safety: no third-party drain path found');

  return {
    pool, token: info.token, info,
    passed: true, score,
    reasons,
    sim, forensics, holders, liquidity, deployer,
    ranMs: Date.now() - t0,
  };
}

function hardFail(pool: Address, token: Address, info: PoolInfo | null, why: string, t0: number): SafetyReport {
  return {
    pool, token, info,
    passed: false, score: 0, hardFail: why,
    reasons: [why],
    sim: { ok: false, isHoneypot: true, buyTaxPct: 100, sellTaxPct: 100, transferOk: false, recoveryPct: 0, buyGas: 0n, sellGas: 0n },
    ranMs: Date.now() - t0,
  };
}

/** We couldn't evaluate this pool (unsupported shape). NOT a rejection — just no verdict. */
function skip(pool: Address, token: Address, info: PoolInfo | null, why: string, t0: number): SafetyReport {
  return {
    pool, token, info,
    passed: false, skipped: why, score: 0,
    reasons: [why],
    sim: { ok: false, isHoneypot: false, buyTaxPct: 0, sellTaxPct: 0, transferOk: false, recoveryPct: 0, buyGas: 0n, sellGas: 0n },
    ranMs: Date.now() - t0,
  };
}
