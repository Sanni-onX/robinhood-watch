import { formatEther, parseAbi, encodeFunctionData, type Address, type Hex } from 'viem';
import { client } from '../chain/client.js';
import { nftApiFetch, getTokenBalances } from '../chain/alchemy.js';
import { getUnlocked, type UnlockedWallet } from './unlocked.js';

/**
 * Wallet operations: read balances/holdings, and (the money-moving part) sign ETH transfers
 * for distribute/withdraw. Transfers use the wallet's already-unlocked client; every caller
 * gates them behind a two-tap confirm in the UI. Sweeps leave a gas reserve so the tx can pay
 * for itself.
 */

export async function ethBalance(address: Address): Promise<bigint> {
  return client.getBalance({ address }).catch(() => 0n);
}

export interface NftHolding { contract: Address; name: string; count: number; }

/** NFTs held by an address, grouped by collection (via Alchemy NFT API). */
export async function nftHoldings(address: Address): Promise<NftHolding[]> {
  try {
    const tokens = await nftTokenList(address);
    const byContract = new Map<string, NftHolding>();
    for (const nft of tokens) {
      const c = nft.contract.toLowerCase();
      // We don't have the contract name directly in NftToken, but we can just use the short address.
      // Alternatively, the UI will fall back to the short address if name is missing.
      const name = c.slice(0, 10);
      const bal = nft.balance;
      const cur = byContract.get(c);
      if (cur) cur.count += bal;
      else byContract.set(c, { contract: nft.contract, name, count: bal });
    }
    return [...byContract.values()];
  } catch {
    return [];
  }
}

/** Gas to reserve for a plain ETH send, with a safety buffer. */
async function gasReserve(): Promise<bigint> {
  const price = await client.getGasPrice().catch(() => 100_000_000n); // 0.1 gwei fallback
  return 21_000n * price * 3n; // 3x buffer — Orbit gas is cheap, better safe
}

export interface TransferResult { ok: boolean; txHash?: Hex; amountWei?: bigint; error?: string; }

/** Send `amountWei` ETH from an unlocked wallet to `to`. */
export async function transferEth(fromLabel: string, to: Address, amountWei: bigint): Promise<TransferResult> {
  const w = getUnlocked(fromLabel);
  if (!w) return { ok: false, error: `wallet "${fromLabel}" not unlocked` };
  if (amountWei <= 0n) return { ok: false, error: 'amount must be > 0' };
  const bal = await ethBalance(w.address);
  const reserve = await gasReserve();
  if (amountWei + reserve > bal) return { ok: false, error: `insufficient balance (have ${(+formatEther(bal)).toFixed(5)} ETH, need ${(+formatEther(amountWei + reserve)).toFixed(5)} incl. gas)` };
  try {
    const txHash = await w.client.sendTransaction({ account: w.account, chain: w.client.chain, to, value: amountWei });
    return { ok: true, txHash, amountWei };
  } catch (e) {
    return { ok: false, error: (e as Error).message.slice(0, 140) };
  }
}

/** Send the entire balance minus gas reserve from an unlocked wallet to `to`. */
export async function sweepEth(fromLabel: string, to: Address): Promise<TransferResult> {
  const w = getUnlocked(fromLabel);
  if (!w) return { ok: false, error: `wallet "${fromLabel}" not unlocked` };
  const bal = await ethBalance(w.address);
  const reserve = await gasReserve();
  if (bal <= reserve) return { ok: false, error: 'balance too low to cover gas' };
  return transferEth(fromLabel, to, bal - reserve);
}

// ---- NFT transfers (gather / consolidate) ---------------------------------
const ERC721_ABI = parseAbi(['function safeTransferFrom(address from, address to, uint256 tokenId)']);
const ERC1155_ABI = parseAbi(['function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)']);

interface NftToken { contract: Address; tokenId: bigint; tokenType: string; balance: number; }

/** Every individual NFT (token id) an address holds, via the Alchemy NFT API. */
export async function nftTokenList(address: Address, contractFilter?: Address, cap = 2000): Promise<NftToken[]> {
  const out: NftToken[] = [];
  let pageKey: string | undefined;
  try {
    do {
      // withMetadata=true so we get tokenType (ERC721/1155) for correct transfer encoding.
      const filter = contractFilter ? `&contractAddresses[]=${contractFilter}` : '';
      const j = await nftApiFetch(`/getNFTsForOwner?owner=${address}&withMetadata=true&pageSize=100${filter}${pageKey ? `&pageKey=${pageKey}` : ''}`);
      if (!j) break;
      for (const n of j.ownedNfts ?? []) {
        const contract = n.contract?.address ?? n.contractAddress;   // metadata vs flat shape
        const id = n.tokenId ?? n.id?.tokenId;
        if (!contract || id == null) continue;
        out.push({
          contract: contract as Address,
          tokenId: BigInt(id),
          tokenType: (n.tokenType ?? n.contract?.tokenType ?? 'ERC721').toUpperCase(),
          balance: Number(n.balance ?? 1) || 1,
        });
      }
      pageKey = j.pageKey;
    } while (pageKey && out.length < cap);
  } catch { /* return what we have */ }
  return out.slice(0, cap);
}

export interface WalletCollectionHolding { label: string; address: Address; tokenIds: bigint[]; }

/** Which of the given wallets hold `contract`, and the exact token ids each holds. */
export async function collectionHoldings(
  contract: Address,
  wallets: { label: string; address: Address }[],
): Promise<WalletCollectionHolding[]> {
  const out: WalletCollectionHolding[] = [];
  for (const w of wallets) {
    const toks = await nftTokenList(w.address, contract).catch(() => []);
    if (toks.length) out.push({ label: w.label, address: w.address, tokenIds: toks.map((t) => t.tokenId) });
  }
  return out;
}

export interface NftSweepResult { sent: number; total: number; txs: Hex[]; errors: string[] }

/** Send a specific list of NFTs from an unlocked wallet to `to`. One tx per token, manual nonce. */
async function sendNftList(w: UnlockedWallet, to: Address, tokens: NftToken[]): Promise<NftSweepResult> {
  const res: NftSweepResult = { sent: 0, total: tokens.length, txs: [], errors: [] };
  if (!tokens.length) return res;

  const bal = await ethBalance(w.address);
  const reserve = await gasReserve();
  if (bal < reserve) { res.errors.push(`${w.label}: no gas`); return res; }

  // Manual nonce so rapid sequential sends don't collide.
  let nonce = await client.getTransactionCount({ address: w.address, blockTag: 'pending' });
  for (const t of tokens) {
    try {
      const data = t.tokenType.includes('1155')
        ? encodeFunctionData({ abi: ERC1155_ABI, functionName: 'safeTransferFrom', args: [w.address, to, t.tokenId, BigInt(t.balance), '0x'] })
        : encodeFunctionData({ abi: ERC721_ABI, functionName: 'safeTransferFrom', args: [w.address, to, t.tokenId] });
      const hash = await w.client.sendTransaction({ account: w.account, chain: w.client.chain, to: t.contract, data, nonce });
      res.txs.push(hash); res.sent++; nonce++;
    } catch (e) {
      res.errors.push(`#${t.tokenId}: ${(e as Error).message.slice(0, 50)}`);
    }
  }
  return res;
}

/** Send ALL NFTs held by `fromLabel` to `to`. */
export async function transferAllNfts(fromLabel: string, to: Address): Promise<NftSweepResult> {
  const w = getUnlocked(fromLabel);
  if (!w) return { sent: 0, total: 0, txs: [], errors: [`${fromLabel} not unlocked`] };
  return sendNftList(w, to, await nftTokenList(w.address));
}

/** Send only the NFTs of ONE collection held by `fromLabel` to `to`. */
export async function transferCollectionNfts(fromLabel: string, to: Address, contract: Address): Promise<NftSweepResult> {
  const w = getUnlocked(fromLabel);
  if (!w) return { sent: 0, total: 0, txs: [], errors: [`${fromLabel} not unlocked`] };
  const tokens = await nftTokenList(w.address, contract);
  return sendNftList(w, to, tokens);
}

/** Distinct collections held across `wallets`, with total count + display name — for the picker. */
export async function collectionsAcross(wallets: { label: string; address: Address }[]): Promise<{ contract: Address; name: string; count: number }[]> {
  const map = new Map<string, { contract: Address; name: string; count: number }>();
  for (const w of wallets) {
    for (const h of await nftHoldings(w.address).catch(() => [])) {
      const k = h.contract.toLowerCase();
      const cur = map.get(k);
      if (cur) cur.count += h.count;
      else map.set(k, { contract: h.contract, name: h.name, count: h.count });
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

/**
 * Gather NFTs into `to` from every unlocked NFT wallet (except the target). When `contract` is
 * given, only that collection is gathered; otherwise everything.
 */
export async function gatherNfts(toLabel: string, toAddress: Address, walletLabels: string[], contract?: Address): Promise<{ perWallet: { label: string; r: NftSweepResult }[]; totalSent: number }> {
  const perWallet: { label: string; r: NftSweepResult }[] = [];
  let totalSent = 0;
  for (const label of walletLabels) {
    if (label === toLabel) continue; // don't send to itself
    const r = contract ? await transferCollectionNfts(label, toAddress, contract) : await transferAllNfts(label, toAddress);
    perWallet.push({ label, r });
    totalSent += r.sent;
  }
  return { perWallet, totalSent };
}

// ---- ERC20 batch transfer + full wallet migration (rotation) --------------
const ERC20_ABI = parseAbi(['function transfer(address,uint256) returns (bool)']);

export interface Erc20Holding { contract: Address; balance: bigint; }

/** Every ERC20 with a nonzero balance held by `address` (via Alchemy token balances). */
export async function erc20Holdings(address: Address): Promise<Erc20Holding[]> {
  try {
    const bals = await getTokenBalances(address);
    return bals
      .map((b) => ({ contract: b.contractAddress as Address, balance: BigInt(b.tokenBalance) }))
      .filter((h) => h.balance > 0n);
  } catch {
    return [];
  }
}

export interface TokenSweepResult { sent: number; total: number; txs: Hex[]; errors: string[] }

/** Send the FULL balance of every ERC20 held by `fromLabel` to `to`. One tx per token. */
export async function transferAllTokens(fromLabel: string, to: Address): Promise<TokenSweepResult> {
  const w = getUnlocked(fromLabel);
  if (!w) return { sent: 0, total: 0, txs: [], errors: [`${fromLabel} not unlocked`] };
  const holdings = await erc20Holdings(w.address);
  const res: TokenSweepResult = { sent: 0, total: holdings.length, txs: [], errors: [] };
  if (!holdings.length) return res;

  const bal = await ethBalance(w.address);
  const reserve = await gasReserve();
  if (bal < reserve) { res.errors.push(`${fromLabel}: no gas`); return res; }

  // Manual nonce so rapid sequential sends don't collide (mirrors the NFT sweep).
  let nonce = await client.getTransactionCount({ address: w.address, blockTag: 'pending' });
  for (const h of holdings) {
    try {
      const data = encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [to, h.balance] });
      const hash = await w.client.sendTransaction({ account: w.account, chain: w.client.chain, to: h.contract, data, nonce });
      res.txs.push(hash); res.sent++; nonce++;
    } catch (e) {
      // Honeypots / transfer-locked tokens simply won't move — skip and keep going.
      res.errors.push(`${h.contract.slice(0, 8)}: ${(e as Error).message.slice(0, 40)}`);
    }
  }
  return res;
}

export interface MigrateResult { tokens: TokenSweepResult; nfts: NftSweepResult; eth: TransferResult; }

/**
 * Move EVERYTHING out of `fromLabel` into `to` for a clean wallet rotation: ERC20s first, then
 * NFTs, then the remaining ETH last (so the token/NFT transfers can pay their own gas, and the
 * ETH sweep leaves a final gas reserve). Each layer is best-effort and reported independently.
 */
export async function migrateWallet(fromLabel: string, to: Address): Promise<MigrateResult> {
  const tokens = await transferAllTokens(fromLabel, to);
  const nfts = await transferAllNfts(fromLabel, to);
  const eth = await sweepEth(fromLabel, to);
  return { tokens, nfts, eth };
}
