import {
  encodeFunctionData,
  decodeFunctionResult,
  type Address,
  type Hex,
} from 'viem';
import sim from './sim.bytecode.json' with { type: 'json' };
import { client } from '../chain/client.js';
import { SIM_ADDRESS, SIM_CALLER, WETH } from '../chain/constants.js';

const SIM_ABI = sim.abi as any;
const SIM_CODE = sim.deployedBytecode as Hex;

export interface SimReport {
  ok: boolean;              // did the round trip physically complete
  isHoneypot: boolean;      // bought but could not sell -> trap
  reason?: string;
  buyTaxPct: number;
  sellTaxPct: number;
  transferOk: boolean;      // token is movable to a normal wallet
  recoveryPct: number;      // wethOut / wethIn * 100. <100 is the true cost to enter+exit.
  buyGas: bigint;
  sellGas: bigint;
}

/**
 * Simulate buying `amountInWeth` of `token` from `pool` and immediately selling back,
 * entirely inside one eth_call. We override three slices of state:
 *   1. inject the sim contract's runtime bytecode at SIM_ADDRESS
 *   2. give SIM_CALLER a big ETH balance (it's the tx origin/sender)
 *   3. give SIM_ADDRESS ETH too, since it wraps ETH->WETH via deposit()
 *
 * Nothing is broadcast. No key, no gas, no risk. This is the only honeypot check that
 * actually reflects on-exit behaviour rather than guessing from bytecode.
 */
export async function simulateRoundTrip(
  pool: Address,
  token: Address,
  isV3: boolean,
  amountInWeth: bigint,
): Promise<SimReport> {
  const data = encodeFunctionData({
    abi: SIM_ABI,
    functionName: 'run',
    args: [pool, token, WETH, isV3, amountInWeth],
  });

  const bigBal = 10n ** 24n; // 1,000,000 ETH, plenty

  let raw: Hex;
  try {
    // viem exposes state overrides on `call` via `stateOverride`.
    const res = await client.call({
      account: SIM_CALLER,
      to: SIM_ADDRESS,
      data,
      value: amountInWeth,
      stateOverride: [
        { address: SIM_ADDRESS, code: SIM_CODE, balance: bigBal },
        { address: SIM_CALLER, balance: bigBal },
      ],
    });
    raw = (res.data ?? '0x') as Hex;
  } catch (e: any) {
    return {
      ok: false,
      isHoneypot: true,
      reason: `sim reverted: ${(e?.shortMessage ?? e?.message ?? 'unknown').slice(0, 140)}`,
      buyTaxPct: 100,
      sellTaxPct: 100,
      transferOk: false,
      recoveryPct: 0,
      buyGas: 0n,
      sellGas: 0n,
    };
  }

  if (raw === '0x') {
    return {
      ok: false, isHoneypot: true, reason: 'sim returned empty',
      buyTaxPct: 100, sellTaxPct: 100, transferOk: false, recoveryPct: 0,
      buyGas: 0n, sellGas: 0n,
    };
  }

  const r = decodeFunctionResult({ abi: SIM_ABI, functionName: 'run', data: raw }) as any;

  const buyTaxPct = pct(r.weGotTokens, r.poolSentTokens);
  const sellTaxPct = pct(r.pairGotTokens, r.weSentTokens);
  const recoveryPct = r.wethIn > 0n ? Number((r.wethOut * 10000n) / r.wethIn) / 100 : 0;

  let isHoneypot = false;
  let reason: string | undefined;
  if (!r.buyOk) {
    isHoneypot = true;
    reason = 'cannot buy (or bought tokens never arrived)';
  } else if (!r.sellOk) {
    isHoneypot = true;
    reason = 'BOUGHT BUT CANNOT SELL — classic honeypot';
  } else if (!r.transferOk) {
    isHoneypot = true;
    reason = 'token transfer to a normal wallet blocked';
  } else if (recoveryPct < 50) {
    isHoneypot = true;
    reason = `round-trip recovers only ${recoveryPct.toFixed(1)}% — de facto trap`;
  }

  return {
    ok: r.buyOk && r.sellOk,
    isHoneypot,
    reason,
    buyTaxPct,
    sellTaxPct,
    transferOk: r.transferOk,
    recoveryPct,
    buyGas: r.buyGas,
    sellGas: r.sellGas,
  };
}

/** tax% = (1 - got/expected) * 100, clamped to [0,100]. */
function pct(got: bigint, expected: bigint): number {
  if (expected === 0n) return 100;
  const kept = Number((got * 10000n) / expected) / 100;
  return Math.min(100, Math.max(0, 100 - kept));
}
