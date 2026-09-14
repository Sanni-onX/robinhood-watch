import {
  encodeFunctionData,
  encodeAbiParameters,
  decodeFunctionResult,
  keccak256,
  parseAbi,
  pad,
  toHex,
  isAddressEqual,
  maxUint256,
  type Address,
  type Hex,
} from 'viem';
import { client } from '../chain/client.js';
import { DRAINER_ROUTERS } from '../chain/constants.js';

/**
 * Anti-drainer detection.
 *
 * The honeypot sim (simulate.ts) proves you can BUY and SELL a token round-trip. It does NOT
 * prove the token is safe to *hold*: a whole class of scams passes the round trip and then,
 * minutes later, moves the tokens straight out of your wallet in a transaction YOU never
 * signed. We confirmed this on-chain — ROBINSCAN and NINJAS were drained via the Universal
 * Router after the token emitted a bogus `Approval(victim -> router)` that the holder never
 * authorised. The defining property of every one of these is the same, and it is testable:
 *
 *   a third party can reduce a holder's balance WITHOUT that holder's approval.
 *
 * We test it by fabricating a holder. Using an eth_call state override we write a large
 * balance for a synthetic address into the token's balances slot, then — impersonating a set
 * of plausible attackers (the pool, the router, the deployer, an arbitrary EOA) — we attempt
 * `transferFrom(holder, attacker, amount)` with ZERO allowance. On a compliant ERC-20 every
 * one of these reverts. If ANY of them succeeds, the token lets someone empty your wallet and
 * we reject it outright. We also probe for a fake EIP-2612 `permit()` that skips signature
 * verification (another drainer family).
 *
 * Nothing is broadcast. Pure simulation, free-tier safe.
 */

const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function transferFrom(address,address,uint256) returns (bool)',
  'function allowance(address,address) view returns (uint256)',
  'function permit(address,address,uint256,uint256,uint8,bytes32,bytes32)',
]);

// A distinctive synthetic holder, unlikely to be special-cased by a token's allow/deny lists.
const HOLDER: Address = '0x00000000000000000000000000000000c0ffee01';
const RANDOM_ATTACKER: Address = '0x000000000000000000000000000000000000beef';
const BIG = 10n ** 24n;             // balance we fabricate for the holder
const MOVE = 10n ** 18n;            // amount an attacker tries to pull

export interface DrainReport {
  checked: boolean;                 // could we evaluate it (balance slot found)?
  drainable: boolean;               // a third party can move a holder's tokens with no approval
  vector?: string;                  // human-readable description of the hole
}

/**
 * A token's code fingerprint: keccak of the runtime bytecode with Solidity's trailing CBOR
 * metadata stripped. Tokens minted from the same source share this even though their full
 * codehash differs (the metadata carries a per-compile IPFS hash). This is how we recognise an
 * entire drainer FAMILY from a single sample.
 */
export function codeFingerprint(code: Hex): Hex {
  if (code.length <= 6) return keccak256(code);
  const metaLen = parseInt(code.slice(-4), 16);        // last 2 bytes = CBOR length
  const keepHexChars = code.length - (metaLen + 2) * 2;
  const prefix = keepHexChars > 2 ? code.slice(0, keepHexChars) : code;
  return keccak256(prefix as Hex);
}

/** Fetch a token's code fingerprint, or null if it has no bytecode. */
export async function tokenFingerprint(token: Address): Promise<Hex | null> {
  const code = (await client.getCode({ address: token }).catch(() => undefined)) ?? '0x';
  if (code.length <= 2) return null;
  return codeFingerprint(code as Hex);
}

/** Solidity mapping slot: keccak256(abi.encode(key, slotIndex)). */
function mappingSlot(holder: Address, slotIndex: number): Hex {
  return keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [holder, BigInt(slotIndex)]),
  );
}

/**
 * Locate the storage slot backing balanceOf by overriding candidate slots and checking which
 * one balanceOf actually reads. Returns the 32-byte storage key for HOLDER, or null.
 */
async function findBalanceSlotKey(token: Address): Promise<Hex | null> {
  const value = pad(toHex(BIG)) as Hex;
  const balOfData = encodeFunctionData({ abi: ERC20, functionName: 'balanceOf', args: [HOLDER] });
  for (let i = 0; i < 25; i++) {
    const slot = mappingSlot(HOLDER, i);
    try {
      const res = await client.call({
        to: token,
        data: balOfData,
        stateOverride: [{ address: token, stateDiff: [{ slot, value }] }],
      });
      const got = decodeFunctionResult({ abi: ERC20, functionName: 'balanceOf', data: (res.data ?? '0x') as Hex }) as bigint;
      if (got === BIG) return slot;
    } catch { /* try next slot */ }
  }
  return null;
}

/** transferFrom(HOLDER -> attacker, MOVE) with zero allowance, impersonating `attacker`. */
async function canPull(token: Address, slotKey: Hex, attacker: Address): Promise<boolean> {
  if (isAddressEqual(attacker, HOLDER)) return false; // self-transfer isn't a drain
  const value = pad(toHex(BIG)) as Hex;
  const data = encodeFunctionData({ abi: ERC20, functionName: 'transferFrom', args: [HOLDER, attacker, MOVE] });
  try {
    const res = await client.call({
      account: attacker,
      to: token,
      data,
      stateOverride: [{ address: token, stateDiff: [{ slot: slotKey, value }] }],
    });
    // Reverts throw. A non-reverting call that returns `false` didn't move anything.
    const ret = (res.data ?? '0x') as Hex;
    if (ret === '0x') return true; // no return value but did not revert => moved
    return decodeFunctionResult({ abi: ERC20, functionName: 'transferFrom', data: ret }) as boolean;
  } catch {
    return false; // reverted => compliant, cannot pull
  }
}

/** A permit() that accepts a garbage signature is a signatureless approval = drainer. */
async function hasFakePermit(token: Address): Promise<boolean> {
  const junk = ('0x' + '11'.repeat(32)) as Hex;
  const data = encodeFunctionData({
    abi: ERC20,
    functionName: 'permit',
    args: [HOLDER, RANDOM_ATTACKER, maxUint256, maxUint256, 27, junk, junk],
  });
  try {
    await client.call({ account: RANDOM_ATTACKER, to: token, data });
    return true; // did not revert on a junk signature => no real verification
  } catch {
    return false;
  }
}

/**
 * @param token   the token being screened
 * @param pool    its pool (a plausible whitelisted mover)
 * @param deployer the originator EOA (from deployer forensics), if known
 */
export async function checkDrainable(
  token: Address,
  pool: Address,
  deployer?: Address,
): Promise<DrainReport> {
  if (await hasFakePermit(token)) {
    return { checked: true, drainable: true, vector: 'fake permit() — accepts any signature, wallet can be approved & drained' };
  }

  const slotKey = await findBalanceSlotKey(token);
  if (!slotKey) return { checked: false, drainable: false };

  // Impersonate every address that could plausibly be whitelisted to move tokens.
  const suspects: [Address, string][] = [
    [pool, 'pool'],
    ...DRAINER_ROUTERS.map((r) => [r, 'a known drainer router'] as [Address, string]),
    [RANDOM_ATTACKER, 'an arbitrary address'],
  ];
  if (deployer) suspects.push([deployer, 'the deployer']);

  for (const [attacker, label] of suspects) {
    if (await canPull(token, slotKey, attacker)) {
      return {
        checked: true,
        drainable: true,
        vector: `${label} can transferFrom your balance with no approval — third-party drain backdoor`,
      };
    }
  }
  return { checked: true, drainable: false };
}
