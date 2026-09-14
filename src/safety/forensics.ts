import { getAddress, isAddressEqual, zeroAddress, type Address } from 'viem';
import { client } from '../chain/client.js';
import { BURN_ADDRESSES } from '../chain/constants.js';

/**
 * Static contract forensics — everything we can learn from the deployed bytecode and a
 * few storage reads, without simulating a trade. This is the cheap first pass; the
 * expensive round-trip sim (simulate.ts) is what confirms the actual on-exit behaviour.
 *
 * Bytecode selector scanning is a heuristic: Solidity's function dispatcher embeds each
 * selector as a PUSH4, so the presence of `63<selector>` in the runtime hex is strong
 * evidence the function exists. It can't tell us the function's *access control*, so we
 * treat a live mint/blacklist as a RISK to weigh, not an automatic reject — a renounced
 * owner neuters most of them, which is why we also read ownership.
 */

// Selectors we care about, grouped by what they let a malicious deployer do post-launch.
const DANGER = {
  mint: ['0x40c10f19', '0xa0712d68', '0x449a52f8'],              // mint(address,uint), mint(uint), mint(address,uint)
  blacklist: ['0xf9f92be4', '0x0ecb93c0', '0x1a8d4fb8', '0xe47d6060'], // blacklist / _blacklist / isBlackListed style
  pause: ['0x8456cb59', '0x02329a29'],                            // pause(), setPause
  setFee: ['0x8c0b5e22', '0x69fe0e2d', '0x437823ec', '0xc0246668', '0x8b4cee08'], // setFee/setTax/exclude style
  maxTx: ['0xa9059cbb00', '0xec28438a', '0x7d1db4a5', '0xf429389f'], // setMaxTx style (loose)
} as const;

const OWNER_SELECTORS = ['0x8da5cb5b', '0x893d20e8']; // owner(), getOwner()

// EIP-1967 implementation slot: keccak256("eip1967.proxy.implementation") - 1
const EIP1967_IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
// EIP-1967 admin slot
const EIP1967_ADMIN = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';

export interface Forensics {
  isContract: boolean;
  hasMint: boolean;
  hasBlacklist: boolean;
  hasPause: boolean;
  hasFeeSetter: boolean;
  isProxy: boolean;          // upgradeable => logic can be swapped out from under a holder
  implementation?: Address;
  ownerRenounced: boolean;
  owner?: Address;
  codeSize: number;
  flags: string[];           // human-readable risk notes
}

function has(code: string, selectors: readonly string[]): boolean {
  return selectors.some((s) => code.includes(s.slice(2).toLowerCase()));
}

export async function analyzeContract(token: Address): Promise<Forensics> {
  const code = (await client.getCode({ address: token })) ?? '0x';
  const isContract = code.length > 2;
  const f: Forensics = {
    isContract,
    hasMint: false, hasBlacklist: false, hasPause: false, hasFeeSetter: false,
    isProxy: false, ownerRenounced: false,
    codeSize: (code.length - 2) / 2,
    flags: [],
  };
  if (!isContract) {
    f.flags.push('token address has no bytecode');
    return f;
  }

  const lc = code.toLowerCase();
  f.hasMint = has(lc, DANGER.mint);
  f.hasBlacklist = has(lc, DANGER.blacklist);
  f.hasPause = has(lc, DANGER.pause);
  f.hasFeeSetter = has(lc, DANGER.setFee);

  // Proxy detection: EIP-1967 impl slot populated, OR delegatecall (0xf4) in a tiny contract.
  const impl = await readAddressSlot(token, EIP1967_IMPL);
  if (impl && !isAddressEqual(impl, zeroAddress)) {
    f.isProxy = true;
    f.implementation = impl;
  } else if (lc.includes('f4') && f.codeSize < 2000 && lc.includes('5c60')) {
    // very small + delegatecall: likely a minimal proxy (EIP-1167) or custom proxy
    f.isProxy = true;
  }

  // Ownership. renounced == owner is zero or dead.
  const owner = await tryOwner(token);
  if (owner) {
    f.owner = owner;
    f.ownerRenounced =
      isAddressEqual(owner, zeroAddress) ||
      BURN_ADDRESSES.some((b) => isAddressEqual(owner, b));
  } else {
    // No owner() at all is usually GOOD for a memecoin (immutable), but note it.
    f.ownerRenounced = true;
    f.flags.push('no owner() function (immutable or non-Ownable)');
  }

  if (f.isProxy) f.flags.push('UPGRADEABLE PROXY — logic can be replaced after you buy');
  if (f.hasMint && !f.ownerRenounced) f.flags.push('mint() present and owner NOT renounced — supply can be inflated');
  if (f.hasBlacklist && !f.ownerRenounced) f.flags.push('blacklist function present and owner active — you can be frozen out');
  if (f.hasPause && !f.ownerRenounced) f.flags.push('pause function present and owner active — trading can be halted');
  if (f.hasFeeSetter && !f.ownerRenounced) f.flags.push('fee setter present and owner active — sell tax can be raised post-buy');

  return f;
}

async function readAddressSlot(addr: Address, slot: string): Promise<Address | null> {
  try {
    const v = await client.getStorageAt({ address: addr, slot: slot as `0x${string}` });
    if (!v || v === '0x' + '0'.repeat(64)) return null;
    return getAddress('0x' + v.slice(-40));
  } catch {
    return null;
  }
}

async function tryOwner(addr: Address): Promise<Address | null> {
  for (const sel of OWNER_SELECTORS) {
    try {
      const r = await client.call({ to: addr, data: sel as `0x${string}` });
      if (r.data && r.data.length >= 42) return getAddress('0x' + r.data.slice(-40));
    } catch { /* try next */ }
  }
  return null;
}
