import {
  encodeFunctionData, toFunctionSelector, parseAbiItem,
  type Address, type Hex, type AbiFunction,
} from 'viem';
import { client } from '../chain/client.js';
import { readSeaDrop, buildSeaDropMint, SEADROP } from './seadrop.js';

/**
 * Everything needed to make a mint decision, read directly from the contract:
 *   - mint price (per NFT)
 *   - max mintable per wallet, and how many the chosen wallet has already
 *   - the actual mint function — DISCOVERED BY SIMULATION, not guessed
 *
 * Mint interfaces vary wildly across contracts, so rather than hardcode one selector we try
 * the common signatures via eth_call (funding the caller with a state override) and keep the
 * first that doesn't revert. That non-revert IS the pre-flight check: if we can't simulate a
 * successful mint, we refuse to broadcast one. Same philosophy as the honeypot round-trip —
 * verify by execution, never trust the source.
 */

// Candidate mint signatures, most common first. buildArgs maps (to, qty) -> args.
interface MintCandidate {
  sig: string;
  fn: AbiFunction;
  buildArgs: (to: Address, qty: bigint) => readonly unknown[];
}
function cand(sig: string, buildArgs: MintCandidate['buildArgs']): MintCandidate {
  return { sig, fn: parseAbiItem(sig) as AbiFunction, buildArgs };
}
const CANDIDATES: MintCandidate[] = [
  cand('function mint(uint256 qty) payable', (_to, q) => [q]),
  cand('function publicMint(uint256 qty) payable', (_to, q) => [q]),
  cand('function mint(address to, uint256 qty) payable', (to, q) => [to, q]),
  cand('function mintTo(address to, uint256 qty) payable', (to, q) => [to, q]),
  cand('function purchase(uint256 qty) payable', (_to, q) => [q]),
  cand('function mint() payable', () => []), // qty fixed at 1
];

// View functions that expose a per-wallet cap, tried in order.
const MAX_PER_WALLET_SIGS = [
  'function maxPerWallet() view returns (uint256)',
  'function maxMintsPerWallet() view returns (uint256)',
  'function maxMintAmount() view returns (uint256)',
  'function maxPerTx() view returns (uint256)',
  'function walletLimit() view returns (uint256)',
  'function maxMintPerWallet() view returns (uint256)',
];
const PRICE_SIGS = [
  'function mintPrice() view returns (uint256)',
  'function price() view returns (uint256)',
  'function cost() view returns (uint256)',
  'function publicPrice() view returns (uint256)',
  'function PRICE() view returns (uint256)',
];

async function readUint(contract: Address, sig: string): Promise<bigint | null> {
  try {
    const sel = toFunctionSelector(sig);
    const r = await client.call({ to: contract, data: sel });
    if (!r.data || r.data === '0x') return null;
    return BigInt(r.data.slice(0, 66));
  } catch {
    return null;
  }
}

async function firstUint(contract: Address, sigs: string[], reject?: (v: bigint) => boolean): Promise<bigint | null> {
  for (const s of sigs) {
    const v = await readUint(contract, s);
    if (v != null && !(reject?.(v) ?? false)) return v;
  }
  return null;
}

/** ERC721 balanceOf(owner) — how many the wallet currently holds (mint proxy). */
async function balanceOf(contract: Address, owner: Address): Promise<bigint> {
  try {
    const data = encodeFunctionData({ abi: [parseAbiItem('function balanceOf(address) view returns (uint256)')], functionName: 'balanceOf', args: [owner] });
    const r = await client.call({ to: contract, data });
    return r.data && r.data !== '0x' ? BigInt(r.data.slice(0, 66)) : 0n;
  } catch {
    return 0n;
  }
}

export interface MintFn {
  sig: string;
  target: Address;                              // contract to send the tx TO (SeaDrop or the NFT itself)
  encode: (to: Address, qty: bigint) => Hex;
  fixedQtyOne: boolean;
}

/**
 * Discover which mint path works by simulating it. Tries SeaDrop first (the common case on
 * this chain — collections mint via OpenSea's shared contract, not their own), then falls
 * back to direct mint candidates on the NFT contract. `to` is the minter, `qty` the amount,
 * `valuePerNft` a price hint (overridden by SeaDrop's on-chain price when applicable).
 * A clean simulation IS the go/no-go — if nothing simulates, we refuse to broadcast.
 */
export async function discoverMintFn(
  contract: Address,
  to: Address,
  qty: bigint,
  valuePerNft: bigint,
): Promise<{ fn: MintFn; value: bigint } | null> {
  const bigBal = 10n ** 24n;

  // 1) SeaDrop path.
  const sd = await readSeaDrop(contract);
  if (sd.isSeaDrop && sd.feeRecipient) {
    const value = sd.mintPriceWei * qty;
    const data = buildSeaDropMint(contract, sd.feeRecipient, qty);
    try {
      await client.call({ account: to, to: SEADROP, data, value, stateOverride: [{ address: to, balance: bigBal }] });
      return {
        fn: {
          sig: 'SeaDrop.mintPublic(nft,feeRecipient,0,qty)',
          target: SEADROP,
          fixedQtyOne: false,
          encode: (_t, n) => buildSeaDropMint(contract, sd.feeRecipient!, n),
        },
        value,
      };
    } catch { /* fall through to direct candidates */ }
  }

  // 2) Direct mint on the NFT contract.
  for (const c of CANDIDATES) {
    let data: Hex;
    try {
      data = encodeFunctionData({ abi: [c.fn], functionName: c.fn.name, args: c.buildArgs(to, qty) });
    } catch { continue; }
    const value = valuePerNft * (c.sig.includes('mint()') ? 1n : qty);
    try {
      await client.call({ account: to, to: contract, data, value, stateOverride: [{ address: to, balance: bigBal }] });
      return {
        fn: {
          sig: c.sig,
          target: contract,
          fixedQtyOne: c.sig.includes('mint()'),
          encode: (t, n) => encodeFunctionData({ abi: [c.fn], functionName: c.fn.name, args: c.buildArgs(t, n) }) as Hex,
        },
        value,
      };
    } catch {
      // try next candidate
    }
  }
  return null;
}

export interface MintInfo {
  mintPriceWei: bigint | null;
  priceKnown: boolean;
  maxPerWallet: bigint | null;
  totalSupply: bigint | null;
  maxSupply: bigint | null;
}

export async function readMintInfo(contract: Address): Promise<MintInfo> {
  const [sd, price, maxPerWallet, totalSupply, maxSupply] = await Promise.all([
    readSeaDrop(contract),
    firstUint(contract, PRICE_SIGS, (v) => v > 10n ** 21n), // sanity: < 1000 ETH
    firstUint(contract, MAX_PER_WALLET_SIGS, (v) => v === 0n || v > 100000n),
    readUint(contract, 'function totalSupply() view returns (uint256)'),
    firstUint(contract, ['function maxSupply() view returns (uint256)', 'function MAX_SUPPLY() view returns (uint256)', 'function maxTotalSupply() view returns (uint256)'], (v) => v === 0n || v > 10_000_000n),
  ]);
  // SeaDrop is authoritative for price + per-wallet cap when the collection uses it.
  const seaDropActive = sd.isSeaDrop;
  return {
    mintPriceWei: seaDropActive ? sd.mintPriceWei : price,
    priceKnown: seaDropActive ? true : price != null,
    maxPerWallet: seaDropActive && sd.maxPerWallet > 0n ? sd.maxPerWallet : maxPerWallet,
    totalSupply,
    maxSupply,
  };
}

export { balanceOf as walletMinted };
