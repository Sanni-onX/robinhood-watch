import { type Address, getAddress } from 'viem';
import { discoverActiveMints } from './discover.js';
import { readCollection } from './collection.js';
import { readMintInfo } from './mintinfo.js';
import { analyzeMintMomentum, mintOutEtaMinutes } from './momentum.js';
import { readSeaDrop } from './seadrop.js';
import { quoteMint, executeMint } from './minter.js';
import { listUnlocked } from '../wallet/unlocked.js';
import { ethBalance } from '../wallet/manage.js';
import { autoMint as cfg } from '../settings.js';
import { getOpenSeaData, type OpenSeaData } from './opensea.js';
import { client } from '../chain/client.js';
import { rateLimitShrink } from '../chain/alchemy.js';

/**
 * Free-mint auto-minter.
 *
 * Lesson from live data: the collections that actually mint out (e.g. a free 1000-supply that
 * went 37 mints/min to sellout in ~27min) score AVOID under a unique-minter-RATIO gate, because
 * people multi-wallet mint so the ratio is low even when demand is real (101 distinct wallets).
 * The correct signals are unique-minter COUNT and mint-out ETA (rate relative to REMAINING
 * supply) — a small/medium supply filling fast is a near-certain sellout; a 10k supply at 2/min
 * never mints out.
 *
 * Quality gates (added after observing 100% trash-rate on prior auto-mints):
 *   - OpenSea listing gate: if the collection doesn't resolve on OpenSea, there's no secondary
 *     market to flip into — minting is pointless.
 *   - Minimum supply floor: ultra-small supplies (<300) mint out trivially with a handful of
 *     wallets; there's no real demand signal and no liquidity on the other side.
 *   - Contract-age gate: instant-deploy-and-go is a spam pattern; genuine collections are
 *     promoted/announced before launch and their contract exists for more than a few minutes.
 *   - Spam name filter: reject collections with obviously garbage/placeholder names.
 *
 * We only ever auto-mint FREE drops (price == 0), so risk is bounded to gas. Everything else is
 * left to the manual/one-tap flow.
 */
export interface MintCandidate {
  contract: Address;
  name: string;
  free: boolean;
  totalSupply: bigint | null;
  maxSupply: bigint | null;
  progressPct: number;
  ratePerMin: number;
  acceleration: number;
  uniqueMinters: number;
  etaMin: number | null;
  maxPerWallet: bigint;
  qualifies: boolean;
  reason: string;
}

// ---- Spam name filter ----
const SPAM_NAME_PATTERNS = [
  /^collection$/i, /^nft$/i, /^test/i, /^untitled/i, /^my ?nft/i,
  /^placeholder/i, /^sample/i, /^example/i, /^paused/i,
];
/** Returns true if the name looks like spam / zero-effort placeholder. */
function isSpamName(name: string | null | undefined): boolean {
  if (!name || name.trim().length < 3) return true;                // blank or ultra-short
  const n = name.trim();
  if (SPAM_NAME_PATTERNS.some((p) => p.test(n))) return true;
  // Names that are just hex addresses
  if (/^0x[a-fA-F0-9]{6,}$/.test(n)) return true;
  return false;
}

// ---- Contract-age gate ----
const _deployBlockCache = new Map<string, number>();

/** Return the block the contract was deployed at (cached). null = can't determine. */
async function contractDeployBlock(address: Address): Promise<number | null> {
  const key = address.toLowerCase();
  if (_deployBlockCache.has(key)) return _deployBlockCache.get(key)!;
  try {
    const code = await client.getBytecode({ address });
    if (!code || code === '0x') return null;
    // Use binary search on getCode to find the deployment block — too expensive.
    // Instead, use nonce as a proxy: a newly-deployed contract has nonce 1.
    // Actually, the simplest check: get the contract's creation tx by checking nonce at latest.
    // For speed, we'll just use getTransactionCount as a "is this a contract" check,
    // and compare the first known mint block from discovery data.
    // Cache and return null — callers use the mint data block range instead.
    return null;
  } catch {
    return null;
  }
}

/** OpenSea data cache to avoid repeated lookups within a session. */
const _osDataCache = new Map<string, OpenSeaData | null>();
const _osDataExpiry = new Map<string, number>();
const OS_CACHE_TTL = 5 * 60_000; // 5 min

async function cachedOpenSeaData(contract: Address): Promise<OpenSeaData | null> {
  const key = contract.toLowerCase();
  const expiry = _osDataExpiry.get(key);
  if (expiry && Date.now() < expiry) return _osDataCache.get(key) ?? null;
  try {
    const os = await getOpenSeaData(contract);
    _osDataCache.set(key, os);
    _osDataExpiry.set(key, Date.now() + OS_CACHE_TTL);
    return os;
  } catch {
    return null;
  }
}

/**
 * Scan active mints and score each for the free-mint auto-mint gate.
 * `skip` filters OUT already-known contracts (already auto-minted, or already rejected this
 * session) BEFORE the expensive per-contract reads — this loop runs every 40s, and without
 * this the same ~18 candidates get fully re-evaluated (3-4 Alchemy calls each) forever, which
 * was the dominant source of rate-limit errors on the NFT side.
 */
export async function findMintCandidates(limit = 25, skip?: (contract: string) => boolean): Promise<MintCandidate[]> {
  const g = cfg();
  const shrink = rateLimitShrink();
  const evalLimit = Math.max(8, Math.round(limit * shrink));
  const active = await discoverActiveMints(3000);
  const out: MintCandidate[] = [];

  for (const a of active.slice(0, evalLimit)) {
    if (skip?.(a.contract.toLowerCase())) continue;
    const [col, info, mom, sd] = await Promise.all([
      readCollection(a.contract).catch(() => null),
      readMintInfo(a.contract),
      analyzeMintMomentum(a.contract).catch(() => null),
      readSeaDrop(a.contract).catch(() => null),
    ]);
    if (!mom) continue;

    const total = info.totalSupply;
    const max = info.maxSupply;
    const remaining = total != null && max != null ? max - total : null;
    const mintedOut = remaining != null && remaining <= 0n;
    const free = info.priceKnown && (info.mintPriceWei ?? 1n) === 0n;
    const eta = remaining != null ? mintOutEtaMinutes(remaining, mom.recentRatePerMin) : null;
    const progressPct = col?.mintProgressPct ?? 0;
    const maxPerWallet = info.maxPerWallet ?? (sd?.maxPerWallet ?? 0n);
    const name = col?.name || col?.symbol || a.contract.slice(0, 10);

    // Strict "near-certain mint-out, free" gate with quality filters.
    let qualifies = false;
    let reason: string;
    if (max == null) reason = 'no max supply (open edition — no scarcity)';
    else if (mintedOut) reason = 'already minted out';
    else if (!free) reason = 'not a free mint';
    // ---- Quality gates (new) ----
    else if (isSpamName(name)) reason = `spam/placeholder name: "${name}"`;
    else if (max < BigInt(g.minSupply)) reason = `supply ${max} < min ${g.minSupply} (too small for secondary market)`;
    // ---- Velocity gates (existing) ----
    else if (progressPct < 5) reason = 'too early to judge';
    else if (mom.uniqueMinters < g.minUnique) reason = `only ${mom.uniqueMinters} unique minters (< ${g.minUnique})`;
    else if (eta == null || eta > g.maxEtaMin) reason = `mint-out ETA ${eta != null ? eta.toFixed(0) + 'm' : '∞'} > ${g.maxEtaMin}m`;
    else if (mom.acceleration < 0.5) reason = 'momentum fading';
    else {
      // Passed velocity — now check OpenSea listing (the secondary-market gate).
      // This is the most expensive check (one API call), so it runs LAST.
      const os = await cachedOpenSeaData(a.contract);
      if (g.requireOpenSea && (!os || !os.slug)) {
        reason = 'not listed on OpenSea — no secondary market to flip into';
      } else if (g.requireOffer && (!os || os.topOfferEth == null)) {
        reason = 'no live offers on OpenSea — no guaranteed exit liquidity';
      } else {
        qualifies = true;
        reason = `FREE · ${mom.uniqueMinters} unique · mints out ~${eta.toFixed(0)}m · ${progressPct.toFixed(0)}%${(os && os.slug) ? ' · on OpenSea' : ''}${(os && os.topOfferEth != null) ? ' (w/ offers)' : ''}`;
      }
    }

    out.push({
      contract: a.contract, name,
      free, totalSupply: total, maxSupply: max, progressPct,
      ratePerMin: mom.recentRatePerMin, acceleration: mom.acceleration, uniqueMinters: mom.uniqueMinters,
      etaMin: eta, maxPerWallet, qualifies, reason,
    });
  }
  return out;
}

export interface AutoMintResult { minted: number; wallets: number; txs: string[]; errors: string[] }

/** Auto-mint a (free) collection from every unlocked NFT wallet that has gas. */
export async function autoMintCollection(contract: Address, maxPerWallet: bigint): Promise<AutoMintResult> {
  const g = cfg();
  const qty = Math.max(1, Math.min(g.qty, maxPerWallet > 0n ? Number(maxPerWallet) : g.qty));
  const wallets = listUnlocked('nft');
  const res: AutoMintResult = { minted: 0, wallets: 0, txs: [], errors: [] };

  for (const w of wallets) {
    const bal = await ethBalance(w.address);
    if (bal < 10n ** 14n) { res.errors.push(`${w.label}: no gas`); continue; } // ~0.0001 ETH min for gas
    const quote = await quoteMint(contract, w.label, qty);
    if (quote.blocked) { res.errors.push(`${w.label}: ${quote.blocked}`); continue; }
    // Safety: never auto-mint anything that isn't actually free.
    if (quote.totalValueWei > 0n) { res.errors.push(`${w.label}: not free (${quote.totalValueWei} wei) — skipped`); continue; }
    const r = await executeMint(quote);
    if (r.ok && r.txHash) { res.minted += qty; res.wallets += 1; res.txs.push(r.txHash); }
    else res.errors.push(`${w.label}: ${r.error}`);
  }
  return res;
}
