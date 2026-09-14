import type { Address, Hex } from 'viem';
import type { SafetyReport } from '../safety/engine.js';
import type { TierResult } from '../score/tiers.js';

/**
 * Executor interface — deliberately a STUB.
 *
 * Full-auto is the stated destination, so the contract is defined now and the whole system
 * already speaks it: when the paper-trading record justifies going live, you implement
 * `LiveExecutor` behind this same interface and flip MODE. Nothing upstream changes. That's
 * the point of building the seam before the capability — it forces the signal engine to stay
 * independent of execution, and it means the dangerous code (the part that spends money)
 * lands in exactly one small, auditable place instead of being smeared through the app.
 *
 * Guardrails that a live implementation MUST enforce before it ever signs:
 *   - re-run the honeypot sim at the current block (liquidity/hooks can change post-alert)
 *   - hard per-trade cap and daily loss cap, read from config, never overridable by a signal
 *   - slippage bound + minimum-out, or the swap reverts rather than fills at any price
 *   - one open position per token; refuse to average into a losing bag automatically
 *   - the wallet is unlocked for the duration of a single signed tx, then dropped
 */
export interface TradeIntent {
  pool: Address;
  token: Address;
  tier: string;
  sizeUsd: number;
  safety: SafetyReport;
  market: { priceUsd: number; liqUsd: number };
}

export interface TradeResult {
  executed: boolean;
  simulatedOnly: boolean;
  txHash?: Hex;
  reason: string;
}

export interface Executor {
  readonly mode: 'paper' | 'live';
  buy(intent: TradeIntent): Promise<TradeResult>;
  sell(token: Address, fraction: number): Promise<TradeResult>;
}

/** The only executor wired today. Records intent; never signs. */
export class PaperExecutor implements Executor {
  readonly mode = 'paper' as const;
  async buy(intent: TradeIntent): Promise<TradeResult> {
    return { executed: false, simulatedOnly: true, reason: `paper: would buy $${intent.sizeUsd} of ${intent.token} [${intent.tier}]` };
  }
  async sell(token: Address, fraction: number): Promise<TradeResult> {
    return { executed: false, simulatedOnly: true, reason: `paper: would sell ${(fraction * 100).toFixed(0)}% of ${token}` };
  }
}

/**
 * Placeholder for the live path. Left unimplemented ON PURPOSE — implementing it is a
 * deliberate, reviewed step, not something that should quietly exist and be one env var away
 * from firing. When you're ready: unlock a keystore wallet, build the Universal Router
 * calldata, apply the guardrails above, sign, send.
 */
export class LiveExecutor implements Executor {
  readonly mode = 'live' as const;
  constructor(private readonly walletLabel: string) {}
  async buy(): Promise<TradeResult> {
    throw new Error('LiveExecutor not implemented — gate is intentional. Prove the tier on paper first.');
  }
  async sell(): Promise<TradeResult> {
    throw new Error('LiveExecutor not implemented — gate is intentional.');
  }
}

export function makeExecutor(mode: 'paper' | 'live', walletLabel?: string): Executor {
  if (mode === 'live') {
    if (!walletLabel) throw new Error('live mode requires a wallet label');
    return new LiveExecutor(walletLabel);
  }
  return new PaperExecutor();
}
