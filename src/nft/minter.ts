import { parseEther, formatEther, type Address, type Hex } from 'viem';
import { maxMintEth } from '../settings.js';
import { client } from '../chain/client.js';
import { discoverMintFn, readMintInfo, walletMinted } from './mintinfo.js';
import { getUnlocked, type UnlockedWallet } from '../wallet/unlocked.js';

/**
 * The only place real money moves. Every path is guarded:
 *   1. minting must be enabled (MINT_PASSWORD + unlocked wallet)
 *   2. the mint function must simulate cleanly (discoverMintFn) — no blind sends
 *   3. total value is hard-capped at MAX_MINT_ETH, checked here and un-overridable
 *   4. the wallet must actually hold enough ETH
 * If any check fails we return an error result; we never throw a half-signed tx.
 */
export interface MintQuote {
  contract: Address;
  wallet: string;
  walletAddress: Address;
  qty: number;
  pricePerNftWei: bigint;
  priceKnown: boolean;
  totalValueWei: bigint;
  maxPerWallet: bigint | null;
  alreadyMinted: bigint;
  remainingAllowance: bigint | null;
  mintFnSig: string | null;
  simulated: boolean;
  blocked?: string;      // why this can't proceed (guardrail / allowance / balance)
}

/** Build a fully-checked quote for minting `qty` from `walletLabel`. Does NOT broadcast. */
export async function quoteMint(contract: Address, walletLabel: string, qty: number): Promise<MintQuote> {
  const w = getUnlocked(walletLabel);
  const base: MintQuote = {
    contract, wallet: walletLabel,
    walletAddress: (w?.address ?? '0x0000000000000000000000000000000000000000') as Address,
    qty, pricePerNftWei: 0n, priceKnown: false, totalValueWei: 0n,
    maxPerWallet: null, alreadyMinted: 0n, remainingAllowance: null,
    mintFnSig: null, simulated: false,
  };
  if (!w) return { ...base, blocked: `wallet "${walletLabel}" not unlocked` };

  const info = await readMintInfo(contract);
  const pricePerNft = info.mintPriceWei ?? 0n;
  const already = await walletMinted(contract, w.address);
  const remaining = info.maxPerWallet != null ? info.maxPerWallet - already : null;

  const q: MintQuote = {
    ...base,
    pricePerNftWei: pricePerNft,
    priceKnown: info.priceKnown,
    totalValueWei: pricePerNft * BigInt(qty),
    maxPerWallet: info.maxPerWallet,
    alreadyMinted: already,
    remainingAllowance: remaining,
  };

  if (remaining != null && BigInt(qty) > remaining) {
    return { ...q, blocked: `exceeds per-wallet cap: ${already}/${info.maxPerWallet} minted, ${remaining} left` };
  }

  // Discover + simulate the mint (this is the pre-flight revert check).
  const disc = await discoverMintFn(contract, w.address, BigInt(qty), pricePerNft);
  if (!disc) {
    return { ...q, blocked: 'no mint function simulated cleanly — mint would revert or interface is unknown' };
  }
  q.mintFnSig = disc.fn.sig;
  q.totalValueWei = disc.value;
  q.simulated = true;

  // Guardrail: hard ETH cap, un-overridable.
  const cap = parseEther(String(maxMintEth()));
  if (disc.value > cap) {
    return { ...q, blocked: `total ${formatEther(disc.value)} ETH exceeds cap ${maxMintEth()} ETH` };
  }

  // Wallet must be able to pay (value + gas headroom).
  const bal = await client.getBalance({ address: w.address });
  if (bal < disc.value) {
    return { ...q, blocked: `insufficient balance: has ${formatEther(bal)} ETH, needs ${formatEther(disc.value)}+gas` };
  }

  return q;
}

export interface MintReceipt {
  ok: boolean;
  txHash?: Hex;
  wallet: string;
  qty: number;
  error?: string;
}

/** Execute a previously-quoted mint. Re-validates the guardrail before signing. */
export async function executeMint(quote: MintQuote): Promise<MintReceipt> {
  const w = getUnlocked(quote.wallet);
  if (!w) return { ok: false, wallet: quote.wallet, qty: quote.qty, error: 'wallet not unlocked' };
  if (quote.blocked) return { ok: false, wallet: quote.wallet, qty: quote.qty, error: quote.blocked };
  if (!quote.simulated || !quote.mintFnSig) return { ok: false, wallet: quote.wallet, qty: quote.qty, error: 'not simulated' };

  // Re-check the cap at execution time — defence in depth.
  const cap = parseEther(String(maxMintEth()));
  if (quote.totalValueWei > cap) return { ok: false, wallet: quote.wallet, qty: quote.qty, error: 'over MAX_MINT_ETH' };

  // Re-derive the exact working calldata (don't trust a stale encoded blob).
  const disc = await discoverMintFn(quote.contract, w.address, BigInt(quote.qty), quote.pricePerNftWei);
  if (!disc) return { ok: false, wallet: quote.wallet, qty: quote.qty, error: 'mint no longer simulates (state changed)' };
  if (disc.value > cap) return { ok: false, wallet: quote.wallet, qty: quote.qty, error: 'over MAX_MINT_ETH' };

  try {
    const data = disc.fn.encode(w.address, BigInt(quote.qty));
    const txHash = await w.client.sendTransaction({
      account: w.account,
      chain: w.client.chain,
      to: disc.fn.target,     // SeaDrop for OpenSea drops; the NFT contract for direct mints
      data,
      value: disc.value,
    });
    // sendTransaction only confirms BROADCAST, not on-chain success — a mined tx can still
    // revert (supply just sold out, allowance changed, etc.) and this never throws for that.
    // Reporting "ok" on a reverted mint is exactly how a phantom mint slips through: the UI
    // says success, nothing actually reaches the wallet, and everything downstream (accept-offer,
    // "you hold N of this collection") breaks confusingly later with no link back to the cause.
    const receipt = await client.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') return { ok: false, wallet: quote.wallet, qty: quote.qty, error: 'mint transaction reverted on-chain', txHash };
    return { ok: true, txHash, wallet: quote.wallet, qty: quote.qty };
  } catch (e) {
    return { ok: false, wallet: quote.wallet, qty: quote.qty, error: (e as Error).message.slice(0, 160) };
  }
}
