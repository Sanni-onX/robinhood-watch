import { isAddressEqual, zeroAddress, type Address } from 'viem';
import { getAssetTransfers, getAllTokenTransfers } from '../chain/alchemy.js';
import { client } from '../chain/client.js';

/**
 * Deployer / originator forensics. On the free tier we can't trace the contract-creation
 * tx directly, so we identify the "originator" as the recipient of the token's first mint
 * (the earliest Transfer from the zero address). For a memecoin this is almost always the
 * deployer EOA or a deploy helper it controls.
 *
 * The signal we're after: a serial launcher. A wallet that has originated or seeded many
 * different tokens in a short window is the classic rug factory. One rug per launch, new
 * chain, ten days old — the same hands recur fast. This is one of the cheapest and highest
 * value checks available, so we weight it heavily.
 */
export interface DeployerReport {
  originator?: Address;
  isLaunchpad: boolean;       // originator is a contract (factory/launchpad), not a human EOA
  priorTokenCount: number;    // distinct erc20 contracts this originator has moved
  sampleTokens: Address[];
  flags: string[];
}

export async function analyzeDeployer(token: Address): Promise<DeployerReport> {
  const flags: string[] = [];

  // First mint => originator.
  const first = await getAllTokenTransfers(token, 50);
  const mint = first.find((t) => t.from && isAddressEqual(t.from as Address, zeroAddress) && t.to);
  const originator = (mint?.to ?? undefined) as Address | undefined;

  if (!originator) {
    flags.push('could not determine originator (no zero-address mint found)');
    return { originator: undefined, isLaunchpad: false, priorTokenCount: 0, sampleTokens: [], flags };
  }

  // On a launchpad-based chain (Noxa/pump.fun-style), the first mint often goes to a
  // deploy factory, not the human deployer. A *contract* originator that has touched many
  // tokens is infrastructure, not a serial rugger — treating it as a red flag would
  // penalise every legit token equally. So: contract originator => launchpad, neutral.
  // The human deployer's rug history isn't reachable this way; we say so rather than fake it.
  const code = (await client.getCode({ address: originator })) ?? '0x';
  const isLaunchpad = code.length > 2;

  // What other erc20s has this originator sent? Distinct contracts ~= tokens they've handled.
  const out = await getAssetTransfers({
    fromAddress: originator,
    category: ['erc20'],
    order: 'desc',
    maxCount: 1000,
  });

  const distinct = new Map<string, Address>();
  for (const t of out.transfers) {
    const addr = t.contractAddress;
    if (!addr) continue;
    const key = addr.toLowerCase();
    if (key !== token.toLowerCase()) distinct.set(key, addr);
  }

  const priorTokenCount = distinct.size;
  const sampleTokens = [...distinct.values()].slice(0, 5);

  if (isLaunchpad) {
    flags.push('deployed via launchpad/factory contract — deployer rug-history not attributable');
  } else if (priorTokenCount >= 8) {
    flags.push(`EOA originator has handled ${priorTokenCount}+ distinct tokens — likely serial launcher`);
  } else if (priorTokenCount >= 3) {
    flags.push(`EOA originator has handled ${priorTokenCount} prior tokens — watch`);
  }

  return { originator, isLaunchpad, priorTokenCount, sampleTokens, flags };
}
