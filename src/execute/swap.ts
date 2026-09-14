import { encodeFunctionData, decodeFunctionResult, parseAbi, isAddress, maxUint256, type Address, type Hex } from 'viem';
import artifact from './swap.bytecode.json' with { type: 'json' };
import { client } from '../chain/client.js';
import { config } from '../config.js';
import { getUnlocked } from '../wallet/unlocked.js';
import { slippagePct, maxTradeEth } from '../settings.js';
import { parseEther } from 'viem';

/**
 * Live swap execution via our deployed SwapExecutor. Every trade quotes expected output first
 * (an eth_call — the same simulation that validated the contract), then sends the real tx with
 * a min-out derived from the slippage setting, so a swap reverts rather than fills at a bad
 * price. A per-trade ETH cap is enforced here, un-overridable by any caller.
 */
const ABI = artifact.abi as any;
const ERC20 = parseAbi([
  'function approve(address,uint256) returns (bool)',
  'function allowance(address,address) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);

export const executorReady = () => Boolean(config.swapExecutor && isAddress(config.swapExecutor));
const EXEC = () => config.swapExecutor as Address;

/** Actual on-chain token balance — the DB's token_amount can drift (fees, drains, external moves). */
export async function tokenBalance(token: Address, owner: Address): Promise<bigint> {
  return (await client.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [owner] }).catch(() => 0n)) as bigint;
}
const minOut = (expected: bigint) => (expected * BigInt(Math.round((100 - slippagePct()) * 100))) / 10000n;

/** Expected tokens out for buying `ethWei` of `token` (eth_call, no spend). */
export async function quoteBuy(from: Address, pool: Address, token: Address, isV3: boolean, ethWei: bigint): Promise<bigint> {
  const data = encodeFunctionData({ abi: ABI, functionName: 'buy', args: [pool, token, isV3, 0n] });
  const res = await client.call({ account: from, to: EXEC(), data, value: ethWei, stateOverride: [{ address: from, balance: 10n ** 24n }] });
  return decodeFunctionResult({ abi: ABI, functionName: 'buy', data: (res.data ?? '0x') as Hex }) as bigint;
}

export interface BuyResult { ok: boolean; txHash?: Hex; tokensOut?: bigint; error?: string }

/** Buy `token` with `ethWei` from an unlocked wallet. Enforces the per-trade cap + slippage. */
export async function execBuy(walletLabel: string, pool: Address, token: Address, isV3: boolean, ethWei: bigint): Promise<BuyResult> {
  if (!executorReady()) return { ok: false, error: 'SwapExecutor not deployed (set SWAP_EXECUTOR)' };
  const w = getUnlocked(walletLabel);
  if (!w) return { ok: false, error: `wallet "${walletLabel}" not unlocked` };
  const cap = parseEther(String(maxTradeEth()));
  if (ethWei > cap) return { ok: false, error: `${ethWei} > max_trade_eth cap` };
  const bal = await client.getBalance({ address: w.address });
  if (bal < ethWei + parseEther('0.0003')) return { ok: false, error: `insufficient balance (${bal} wei)` };

  try {
    const expected = await quoteBuy(w.address, pool, token, isV3, ethWei);
    if (expected <= 0n) return { ok: false, error: 'quote returned 0 out' };
    const data = encodeFunctionData({ abi: ABI, functionName: 'buy', args: [pool, token, isV3, minOut(expected)] });
    const before = await tokenBalance(token, w.address);
    const txHash = await w.client.sendTransaction({ account: w.account, chain: w.client.chain, to: EXEC(), data, value: ethWei });
    // sendTransaction only confirms BROADCAST, not on-chain success — a mined tx can still
    // revert (price moved past minOut, etc.) and sendTransaction will never throw for that.
    // We MUST check the receipt before telling any caller "this trade happened."
    const receipt = await client.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') return { ok: false, txHash, error: 'transaction reverted on-chain' };
    // Report the ACTUAL amount received (balance delta), not the pre-trade quote — the two can
    // differ slightly under real slippage even when the trade succeeds.
    const after = await tokenBalance(token, w.address);
    const tokensOut = after > before ? after - before : expected;
    return { ok: true, txHash, tokensOut };
  } catch (e) {
    return { ok: false, error: (e as Error).message.slice(0, 140) };
  }
}

export interface SellResult { ok: boolean; txHash?: Hex; error?: string }

/** Sell `tokenAmount` of `token` for ETH from an unlocked wallet (approves the executor if needed). */
export async function execSell(walletLabel: string, pool: Address, token: Address, isV3: boolean, tokenAmount: bigint): Promise<SellResult> {
  if (!executorReady()) return { ok: false, error: 'SwapExecutor not deployed' };
  const w = getUnlocked(walletLabel);
  if (!w) return { ok: false, error: `wallet "${walletLabel}" not unlocked` };
  if (tokenAmount <= 0n) return { ok: false, error: 'nothing to sell' };

  // Cap to the ACTUAL balance so a stale/inflated amount can't revert the whole sell.
  const bal = await tokenBalance(token, w.address);
  if (bal === 0n) return { ok: false, error: 'wallet holds 0 of this token (moved/drained)' };
  if (tokenAmount > bal) tokenAmount = bal;

  try {
    // Approve the executor once (max) if needed.
    const allowance = await client.readContract({ address: token, abi: ERC20, functionName: 'allowance', args: [w.address, EXEC()] });
    if (allowance < tokenAmount) {
      const approveData = encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [EXEC(), maxUint256] });
      const ah = await w.client.sendTransaction({ account: w.account, chain: w.client.chain, to: token, data: approveData });
      await client.waitForTransactionReceipt({ hash: ah });
    }
    // Quote expected ETH out (eth_call sell now that we hold + approved). This is the STRANDING
    // guard: the executor pulls the tokens into itself BEFORE swapping, so a swap that yields ~0
    // (dead/illiquid pool — the token got rugged after we bought) would leave the tokens sitting
    // in the executor forever, because a min-out of 0 lets `require(ethOut >= 0)` pass on a
    // zero-output swap. We refuse unless the quote proves a real payout, and pass that as a strict
    // positive min-out so a bad on-chain fill REVERTS (tokens stay in the wallet) instead.
    let quotedEth: bigint;
    try {
      const qd = encodeFunctionData({ abi: ABI, functionName: 'sell', args: [pool, token, isV3, tokenAmount, 0n] });
      const res = await client.call({ account: w.address, to: EXEC(), data: qd });
      quotedEth = decodeFunctionResult({ abi: ABI, functionName: 'sell', data: (res.data ?? '0x') as Hex }) as bigint;
    } catch (e) {
      return { ok: false, error: `sell would revert on-chain (${((e as Error).message ?? '').slice(0, 70)})` };
    }
    if (quotedEth === 0n) return { ok: false, error: 'pool yields 0 — no liquidity (rugged); not selling, would strand tokens' };
    const minEth = minOut(quotedEth);
    const data = encodeFunctionData({ abi: ABI, functionName: 'sell', args: [pool, token, isV3, tokenAmount, minEth] });
    const txHash = await w.client.sendTransaction({ account: w.account, chain: w.client.chain, to: EXEC(), data });
    // Same principle as execBuy: broadcast success != execution success. A sell that reverts
    // on-chain (price moved past minEth between quote and mining) must NOT be reported as sold —
    // that's exactly what let a reverted TRUMP sell get booked as a real 30% exit.
    const receipt = await client.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') return { ok: false, txHash, error: 'transaction reverted on-chain' };
    return { ok: true, txHash };
  } catch (e) {
    return { ok: false, error: (e as Error).message.slice(0, 140) };
  }
}
