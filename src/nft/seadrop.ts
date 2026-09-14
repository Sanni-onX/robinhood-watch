import { parseAbi, encodeFunctionData, zeroAddress, type Address, type Hex } from 'viem';
import { client } from '../chain/client.js';

/**
 * OpenSea SeaDrop support.
 *
 * Most Robinhood Chain NFT collections are OpenSea-launched and mint through SeaDrop, a
 * shared minting contract at the canonical cross-chain address below — NOT by calling the
 * NFT contract's own mint (which is access-restricted to SeaDrop). Confirmed by inspecting
 * live mint txs: the entrypoint is SeaDrop's mintPublic.
 *
 * getPublicDrop exposes exactly what a minter needs to decide: price, per-wallet cap, the
 * active window, and the fee. We read those, and mint via mintPublic. The actual send is
 * still simulated first (in mintinfo.discoverMintFn), so a misconfigured or ended drop fails
 * for free rather than on-chain.
 */
export const SEADROP: Address = '0x00005ea00ac477b1030ce78506496e8c2de24bf5';

const ABI = parseAbi([
  'function getPublicDrop(address) view returns (uint80 mintPrice, uint48 startTime, uint48 endTime, uint16 maxTotalMintableByWallet, uint16 feeBps, bool restrictFeeRecipients)',
  'function getAllowedFeeRecipients(address) view returns (address[])',
  'function mintPublic(address nftContract, address feeRecipient, address minterIfNotPayer, uint256 quantity) payable',
]);

export interface SeaDropInfo {
  isSeaDrop: boolean;
  mintPriceWei: bigint;
  maxPerWallet: bigint;
  startTime: number;      // unix sec
  endTime: number;
  active: boolean;
  feeRecipient: Address | null;
}

/** Read a collection's SeaDrop public drop. Returns isSeaDrop=false if there is none. */
export async function readSeaDrop(nft: Address): Promise<SeaDropInfo> {
  const none: SeaDropInfo = { isSeaDrop: false, mintPriceWei: 0n, maxPerWallet: 0n, startTime: 0, endTime: 0, active: false, feeRecipient: null };
  try {
    const pd = await client.readContract({ address: SEADROP, abi: ABI, functionName: 'getPublicDrop', args: [nft] });
    const [mintPrice, startTime, endTime, maxPerWallet] = pd as unknown as [bigint, number, number, number, number, boolean];
    // endTime==0 => no drop configured here (not a SeaDrop collection).
    if (Number(endTime) === 0) return none;

    let feeRecipient: Address | null = null;
    try {
      const fr = await client.readContract({ address: SEADROP, abi: ABI, functionName: 'getAllowedFeeRecipients', args: [nft] }) as readonly Address[];
      feeRecipient = fr[0] ?? null;
    } catch { /* fall through */ }

    const now = Math.floor(Date.now() / 1000);
    return {
      isSeaDrop: true,
      mintPriceWei: BigInt(mintPrice),
      maxPerWallet: BigInt(maxPerWallet),
      startTime: Number(startTime),
      endTime: Number(endTime),
      active: now >= Number(startTime) && now <= Number(endTime),
      feeRecipient,
    };
  } catch {
    return none;
  }
}

/** Build the SeaDrop mintPublic calldata. minterIfNotPayer=0 means the payer is the minter. */
export function buildSeaDropMint(nft: Address, feeRecipient: Address, quantity: bigint): Hex {
  return encodeFunctionData({
    abi: ABI,
    functionName: 'mintPublic',
    args: [nft, feeRecipient, zeroAddress, quantity],
  });
}
