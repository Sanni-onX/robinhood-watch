import { parseAbi, encodeFunctionData, zeroAddress, type Address, type Hex } from 'viem';
import { client } from '../chain/client.js';
import { config } from '../config.js';
import { getUnlocked } from '../wallet/unlocked.js';
import { nftTokenList } from '../wallet/manage.js';
import { CHAIN_ID } from '../chain/constants.js';

/**
 * List NFTs on OpenSea directly from Telegram.
 *
 * A listing is a Seaport 1.6 order: OFFER the NFT, CONSIDERATION = proceeds to the seller +
 * OpenSea's required fee. We sign it EIP-712 and POST it to OpenSea's API so it shows on the
 * marketplace. No matching engine or gas is needed to LIST (the order is off-chain until a
 * buyer fills it) — the only on-chain step is a one-time setApprovalForAll(Seaport) per
 * collection so Seaport can move the NFT when it sells.
 *
 * The OpenSea conduit isn't deployed on this chain, so approvals + orders use Seaport directly
 * (zero conduit key). Fees are fetched per-collection so the consideration always matches
 * OpenSea's requirements (or the order is rejected).
 */
export const SEAPORT: Address = '0x0000000000000068F116a894984e2DB1123eB395';
const ZERO_HASH = ('0x' + '00'.repeat(32)) as Hex;
const OS_CHAIN = 'robinhood';
const OS_API = 'https://api.opensea.io/api/v2';

const SEAPORT_ABI = parseAbi(['function getCounter(address) view returns (uint256)']);
const ERC721_ABI = parseAbi([
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
  'function setApprovalForAll(address operator, bool approved)',
]);

const EIP712_TYPES = {
  OrderComponents: [
    { name: 'offerer', type: 'address' }, { name: 'zone', type: 'address' },
    { name: 'offer', type: 'OfferItem[]' }, { name: 'consideration', type: 'ConsiderationItem[]' },
    { name: 'orderType', type: 'uint8' }, { name: 'startTime', type: 'uint256' },
    { name: 'endTime', type: 'uint256' }, { name: 'zoneHash', type: 'bytes32' },
    { name: 'salt', type: 'uint256' }, { name: 'conduitKey', type: 'bytes32' },
    { name: 'counter', type: 'uint256' },
  ],
  OfferItem: [
    { name: 'itemType', type: 'uint8' }, { name: 'token', type: 'address' },
    { name: 'identifierOrCriteria', type: 'uint256' }, { name: 'startAmount', type: 'uint256' }, { name: 'endAmount', type: 'uint256' },
  ],
  ConsiderationItem: [
    { name: 'itemType', type: 'uint8' }, { name: 'token', type: 'address' },
    { name: 'identifierOrCriteria', type: 'uint256' }, { name: 'startAmount', type: 'uint256' }, { name: 'endAmount', type: 'uint256' },
    { name: 'recipient', type: 'address' },
  ],
} as const;

const osHeaders = () => ({ 'X-API-KEY': config.openseaKey, 'Content-Type': 'application/json', Accept: 'application/json' });

async function contractSlug(contract: Address): Promise<string | null> {
  try {
    const r = await fetch(`${OS_API}/chain/${OS_CHAIN}/contract/${contract}`, { headers: osHeaders() });
    const j = (await r.json()) as any;
    return j?.collection ?? null;
  } catch { return null; }
}

/** Required marketplace/creator fees (basis points) that MUST be in the consideration. */
async function requiredFees(slug: string): Promise<{ recipient: Address; bps: number }[]> {
  try {
    const r = await fetch(`${OS_API}/collections/${slug}`, { headers: osHeaders() });
    const j = (await r.json()) as any;
    return (j?.fees ?? [])
      .filter((f: any) => f.required)
      .map((f: any) => ({ recipient: f.recipient as Address, bps: Math.round(Number(f.fee) * 100) }));
  } catch { return []; }
}

/** Ensure the wallet has approved Seaport to transfer this collection (one-time, on-chain). */
async function ensureApproval(walletLabel: string, nft: Address): Promise<{ ok: boolean; txHash?: Hex; error?: string }> {
  const w = getUnlocked(walletLabel);
  if (!w) return { ok: false, error: 'wallet not unlocked' };
  try {
    const approved = await client.readContract({ address: nft, abi: ERC721_ABI, functionName: 'isApprovedForAll', args: [w.address, SEAPORT] });
    if (approved) return { ok: true };
    const data = encodeFunctionData({ abi: ERC721_ABI, functionName: 'setApprovalForAll', args: [SEAPORT, true] });
    const txHash = await w.client.sendTransaction({ account: w.account, chain: w.client.chain, to: nft, data });
    // Wait for AND check the receipt here — the single source of truth for "is this approved
    // now," so no caller can proceed on a swallowed/unverified approval that actually reverted.
    const receipt = await client.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') return { ok: false, txHash, error: 'approval transaction reverted on-chain' };
    return { ok: true, txHash };
  } catch (e) {
    return { ok: false, error: (e as Error).message.slice(0, 100) };
  }
}

export interface ListResult { ok: boolean; tokenId: bigint; error?: string; orderHash?: string }

/** Build, sign, and post an OpenSea listing for one ERC721 token at `priceWei` (native ETH). */
export async function listOne(walletLabel: string, nft: Address, tokenId: bigint, priceWei: bigint, slug: string, fees: { recipient: Address; bps: number }[], durationDays: number): Promise<ListResult> {
  const w = getUnlocked(walletLabel);
  if (!w) return { ok: false, tokenId, error: 'wallet not unlocked' };

  const counter = await client.readContract({ address: SEAPORT, abi: SEAPORT_ABI, functionName: 'getCounter', args: [w.address] }) as bigint;
  const now = Math.floor(Date.now() / 1000);
  const startTime = BigInt(now - 60);
  const endTime = BigInt(now + durationDays * 86400);
  const salt = BigInt('0x' + [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join(''));

  // consideration: fees first (OpenSea convention), then the remainder to the seller.
  const feeItems = fees.map((f) => {
    const amt = (priceWei * BigInt(f.bps)) / 10000n;
    return { itemType: 0, token: zeroAddress, identifierOrCriteria: 0n, startAmount: amt, endAmount: amt, recipient: f.recipient };
  });
  const feeTotal = feeItems.reduce((s, i) => s + i.startAmount, 0n);
  const sellerItem = { itemType: 0, token: zeroAddress, identifierOrCriteria: 0n, startAmount: priceWei - feeTotal, endAmount: priceWei - feeTotal, recipient: w.address };
  const consideration = [sellerItem, ...feeItems];

  const offer = [{ itemType: 2, token: nft, identifierOrCriteria: tokenId, startAmount: 1n, endAmount: 1n }];

  const components = {
    offerer: w.address, zone: zeroAddress, offer, consideration,
    orderType: 0, startTime, endTime, zoneHash: ZERO_HASH, salt, conduitKey: ZERO_HASH, counter,
  };

  let signature: Hex;
  try {
    signature = await w.client.signTypedData({
      account: w.account,
      domain: { name: 'Seaport', version: '1.6', chainId: CHAIN_ID, verifyingContract: SEAPORT },
      types: EIP712_TYPES as any,
      primaryType: 'OrderComponents',
      message: components as any,
    });
  } catch (e) {
    return { ok: false, tokenId, error: 'sign failed: ' + (e as Error).message.slice(0, 80) };
  }

  // OpenSea POST body — numbers as strings.
  const s = (v: bigint | number) => v.toString();
  const body = {
    parameters: {
      offerer: w.address, zone: zeroAddress,
      offer: offer.map((o) => ({ itemType: o.itemType, token: o.token, identifierOrCriteria: s(o.identifierOrCriteria), startAmount: s(o.startAmount), endAmount: s(o.endAmount) })),
      consideration: consideration.map((c) => ({ itemType: c.itemType, token: c.token, identifierOrCriteria: s(c.identifierOrCriteria), startAmount: s(c.startAmount), endAmount: s(c.endAmount), recipient: c.recipient })),
      orderType: 0, startTime: s(startTime), endTime: s(endTime), zoneHash: ZERO_HASH, salt: s(salt),
      conduitKey: ZERO_HASH, totalOriginalConsiderationItems: consideration.length, counter: s(counter),
    },
    signature,
    protocol_address: SEAPORT,
  };

  try {
    const r = await fetch(`${OS_API}/orders/${OS_CHAIN}/seaport/listings`, { method: 'POST', headers: osHeaders(), body: JSON.stringify(body) });
    const j = (await r.json()) as any;
    if (!r.ok) return { ok: false, tokenId, error: `OpenSea ${r.status}: ${JSON.stringify(j).slice(0, 120)}` };
    return { ok: true, tokenId, orderHash: j?.order?.order_hash ?? j?.order_hash };
  } catch (e) {
    return { ok: false, tokenId, error: 'post failed: ' + (e as Error).message.slice(0, 80) };
  }
}

export interface ListCollectionResult { slug: string | null; approvalTx?: Hex; listed: number; total: number; results: ListResult[]; error?: string }

// ---- accepting offers (sell an NFT into the best bid) ---------------------
// Seaport fulfillment ABI with NAMED struct components, so viem maps OpenSea's JSON objects.
const SEAPORT_FULFILL_ABI = parseAbi([
  'struct OfferItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; }',
  'struct ConsiderationItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; address recipient; }',
  'struct OrderParameters { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 totalOriginalConsiderationItems; }',
  'struct AdvancedOrder { OrderParameters parameters; uint120 numerator; uint120 denominator; bytes signature; bytes extraData; }',
  'struct CriteriaResolver { uint256 orderIndex; uint8 side; uint256 index; uint256 identifier; bytes32[] criteriaProof; }',
  'struct FulfillmentComponent { uint256 orderIndex; uint256 itemIndex; }',
  'struct Fulfillment { FulfillmentComponent[] offerComponents; FulfillmentComponent[] considerationComponents; }',
  'function matchAdvancedOrders(AdvancedOrder[] orders, CriteriaResolver[] criteriaResolvers, Fulfillment[] fulfillments, address recipient)',
  'function fulfillAdvancedOrder(AdvancedOrder advancedOrder, CriteriaResolver[] criteriaResolvers, bytes32 fulfillerConduitKey, address recipient) payable returns (bool)',
]);
// Top-level arg order per fulfillment function (input_data is an unordered JSON object).
const FULFILL_ARG_KEYS: Record<string, string[]> = {
  matchAdvancedOrders: ['orders', 'criteriaResolvers', 'fulfillments', 'recipient'],
  fulfillAdvancedOrder: ['advancedOrder', 'criteriaResolvers', 'fulfillerConduitKey', 'recipient'],
};

/** Recursively turn OpenSea's decimal-string uints into bigint; leave 0x-hex (addresses/bytes). */
function coerceNums(v: any): any {
  if (Array.isArray(v)) return v.map(coerceNums);
  if (v && typeof v === 'object') { const o: any = {}; for (const k in v) o[k] = coerceNums(v[k]); return o; }
  if (typeof v === 'string' && /^[0-9]+$/.test(v)) return BigInt(v);
  return v;
}

export interface AcceptResult { ok: boolean; txHash?: Hex; error?: string; offerEth?: number; tokenId?: bigint }

/**
 * Accept the best collection offer by selling ONE NFT `walletLabel` holds into it. We ask
 * OpenSea's fulfillment endpoint for the exact Seaport transaction (it handles criteria offers,
 * fees, and the mirror order), encode it, and send it. Approves Seaport for the collection first.
 * One NFT per call — tap again to sell more into the same offer.
 */
export async function acceptBestOffer(walletLabel: string, nft: Address): Promise<AcceptResult> {
  if (!config.openseaKey) return { ok: false, error: 'no OPENSEA_API_KEY set' };
  const w = getUnlocked(walletLabel);
  if (!w) return { ok: false, error: 'wallet not unlocked' };

  const held = await nftTokenList(w.address, nft);
  if (!held.length) return { ok: false, error: `${walletLabel} holds none of this collection` };
  const tokenId = held[0]!.tokenId;

  const slug = await contractSlug(nft);
  if (!slug) return { ok: false, error: 'collection not on OpenSea' };

  // Best offer = highest WETH-per-item across active collection offers.
  let best: any = null; let bestPerWei = -1;
  try {
    const r = await fetch(`${OS_API}/offers/collection/${slug}`, { headers: osHeaders() });
    const j = (await r.json()) as any;
    for (const o of j?.offers ?? []) {
      const p = o?.protocol_data?.parameters;
      const weth = Number(p?.offer?.[0]?.startAmount ?? NaN);
      const qty = Number(p?.consideration?.[0]?.startAmount ?? 1) || 1;
      const per = weth / qty;
      if (!Number.isNaN(per) && per > bestPerWei) { bestPerWei = per; best = o; }
    }
  } catch (e) { return { ok: false, error: 'offer fetch failed: ' + (e as Error).message.slice(0, 60) }; }
  if (!best) return { ok: false, error: 'no active offers on this collection' };

  // Approve Seaport for the NFT (one-time) — ensureApproval itself now waits for and verifies
  // the receipt, so ok:true here is a real guarantee, not just a broadcast.
  const appr = await ensureApproval(walletLabel, nft);
  if (!appr.ok) return { ok: false, error: `approval failed: ${appr.error}` };

  // Ask OpenSea for the exact fulfillment transaction, then encode it.
  let tx: any;
  try {
    const body = {
      offer: { hash: best.order_hash, chain: OS_CHAIN, protocol_address: best.protocol_address ?? SEAPORT },
      fulfiller: { address: w.address },
      consideration: { asset_contract_address: nft, token_id: tokenId.toString() },
    };
    const r = await fetch(`${OS_API}/offers/fulfillment_data`, { method: 'POST', headers: osHeaders(), body: JSON.stringify(body) });
    const j = (await r.json()) as any;
    tx = j?.fulfillment_data?.transaction;
    if (!tx?.function || !tx?.input_data || !tx?.to) return { ok: false, error: `OpenSea fulfillment ${r.status}: ${JSON.stringify(j).slice(0, 100)}` };
  } catch (e) { return { ok: false, error: 'fulfillment fetch failed: ' + (e as Error).message.slice(0, 60) }; }

  const fnName = String(tx.function).split('(')[0]!;
  const keys = FULFILL_ARG_KEYS[fnName];
  if (!keys) return { ok: false, error: `unsupported fulfillment function: ${fnName}` };

  let data: Hex;
  try {
    const args = keys.map((k) => coerceNums(tx.input_data[k]));
    data = encodeFunctionData({ abi: SEAPORT_FULFILL_ABI, functionName: fnName as any, args: args as any });
  } catch (e) {
    return { ok: false, error: 'calldata encode failed: ' + (e as Error).message.slice(0, 100) };
  }

  // SIMULATE before spending real gas. A stale offer (already filled, cancelled, offerer no
  // longer has the WETH/allowance to pay) or a bad encode all surface here as a clean revert
  // reason instead of a wasted on-chain transaction and a confusing silent "success".
  try {
    await client.call({ account: w.address, to: tx.to as Address, data, value: BigInt(tx.value ?? 0) });
  } catch (e) {
    return { ok: false, error: `would revert: ${((e as Error).message ?? '').slice(0, 120)}` };
  }

  try {
    const txHash = await w.client.sendTransaction({ account: w.account, chain: w.client.chain, to: tx.to as Address, data, value: BigInt(tx.value ?? 0) });
    // Broadcast succeeding is not the same as the trade succeeding — verify the receipt.
    const receipt = await client.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') return { ok: false, txHash, error: 'fulfillment transaction reverted on-chain' };
    return { ok: true, txHash, offerEth: bestPerWei / 1e18, tokenId };
  } catch (e) {
    return { ok: false, error: 'fulfill send failed: ' + (e as Error).message.slice(0, 100) };
  }
}

/** List every token of `nft` held by `walletLabel` on OpenSea at `priceEth` each. */
export async function listCollection(walletLabel: string, nft: Address, priceEth: number, durationDays = 30): Promise<ListCollectionResult> {
  if (!config.openseaKey) return { slug: null, listed: 0, total: 0, results: [], error: 'no OPENSEA_API_KEY set' };
  const w = getUnlocked(walletLabel);
  if (!w) return { slug: null, listed: 0, total: 0, results: [], error: 'wallet not unlocked' };

  const slug = await contractSlug(nft);
  if (!slug) return { slug: null, listed: 0, total: 0, results: [], error: 'collection not on OpenSea' };
  const fees = await requiredFees(slug);

  const tokens = await nftTokenList(w.address, nft);
  if (!tokens.length) return { slug, listed: 0, total: 0, results: [], error: 'wallet holds none of this collection' };

  const appr = await ensureApproval(walletLabel, nft);
  if (!appr.ok) return { slug, listed: 0, total: tokens.length, results: [], error: `approval failed: ${appr.error}` };

  const priceWei = BigInt(Math.round(priceEth * 1e18));
  const results: ListResult[] = [];
  for (const t of tokens) results.push(await listOne(walletLabel, nft, t.tokenId, priceWei, slug, fees, durationDays));
  return { slug, approvalTx: appr.txHash, listed: results.filter((r) => r.ok).length, total: tokens.length, results };
}
