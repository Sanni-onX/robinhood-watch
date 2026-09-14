import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Local SQLite. Three jobs:
 *  - remember which pools we've already evaluated (so we don't re-alert or re-spend RPC)
 *  - log every alert we fire
 *  - record paper trades: a timestamped hypothetical entry + later mark-to-market, so we
 *    can prove which tier actually makes money BEFORE any real capital is at risk.
 */
const DB_PATH = 'data/watch.db';
mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS pools (
  pool TEXT PRIMARY KEY,
  token TEXT,
  name TEXT,
  is_v3 INTEGER,
  first_seen INTEGER,
  last_eval INTEGER,
  best_score INTEGER,
  status TEXT            -- 'new' | 'passed' | 'rejected' | 'skipped'
);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER,
  tier TEXT,
  pool TEXT,
  token TEXT,
  name TEXT,
  score INTEGER,
  reason TEXT
);

CREATE TABLE IF NOT EXISTS paper_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER,
  tier TEXT,
  pool TEXT,
  token TEXT,
  name TEXT,
  entry_price REAL,      -- USD price at alert
  size_usd REAL,
  exit_price REAL,       -- filled on mark-to-market
  exit_ts INTEGER,
  pnl_pct REAL,
  status TEXT            -- 'open' | 'closed'
);

-- Persistent alert de-dup. Survives restarts (the in-memory version re-spammed on every
-- pm2 relaunch). One row per subject; we only re-alert if it reaches a HIGHER tier rank.
CREATE TABLE IF NOT EXISTS alerted (
  subject TEXT PRIMARY KEY,   -- pool address (tokens) or 'nft:'+contract (NFTs)
  tier_rank INTEGER,          -- highest rank alerted so far
  tier TEXT,
  score INTEGER,
  ts INTEGER
);

-- Runtime-tunable settings, editable from Telegram (/set). Overrides .env defaults so you
-- never edit a file to change buy size, slippage, thresholds, or mode.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Alert-time feature snapshot. Captures WHAT WAS TRUE when we alerted, so joining with
-- tracked_runs (outcome) gives a clean labeled dataset for data-driven entry tuning — the
-- rug analysis kept hitting a wall because these weren't stored point-in-time.
CREATE TABLE IF NOT EXISTS alert_features (
  pool TEXT PRIMARY KEY,
  token TEXT, name TEXT, tier TEXT, ts INTEGER,
  safety_score INTEGER, is_v3 INTEGER,
  liq_usd REAL, mcap_usd REAL, age_min REAL,
  holders INTEGER, top10 REAL, bundle REAL,
  buys5m INTEGER, sells5m INTEGER, change5m REAL,
  lp_secured REAL, deployer_prior INTEGER, is_launchpad INTEGER, smart_count INTEGER
);

-- Auto-minted collections (permanent dedup + daily-cap accounting for the free-mint auto-minter).
CREATE TABLE IF NOT EXISTS auto_minted (
  contract TEXT PRIMARY KEY,
  ts INTEGER, name TEXT, qty INTEGER, wallets INTEGER, txs TEXT
);

-- Smart-money wallets: addresses that were early buyers of multiple tokens that ran.
-- Rebuilt periodically from the current set of winner tokens. wins = how many winners this
-- wallet got into early; score weights that.
CREATE TABLE IF NOT EXISTS smart_wallets (
  address TEXT PRIMARY KEY,
  wins INTEGER,
  score REAL,
  sample TEXT,       -- comma-sep sample winner names
  updated_ts INTEGER
);

-- Peak-tracker (Max Favorable Excursion). Every alerted token is tracked from its alert
-- price for ~48h regardless of paper trades, so we can measure whether the ENTRY signal
-- actually finds runners — independent of how we exit.
CREATE TABLE IF NOT EXISTS tracked_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pool TEXT,
  token TEXT,
  name TEXT,
  tier TEXT,
  source TEXT,
  safety_score INTEGER,
  alert_ts INTEGER,
  alert_price REAL,
  peak_price REAL,
  peak_ts INTEGER,
  trough_price REAL,   -- lowest since alert (max adverse excursion)
  last_price REAL,
  last_ts INTEGER,
  status TEXT          -- 'tracking' | 'done'
);

CREATE TABLE IF NOT EXISTS drainer_deployers (
  deployer TEXT PRIMARY KEY,   -- originator EOA whose token drained a real position
  first_token TEXT,            -- the token that burned us
  first_name TEXT,
  ts INTEGER,
  hits INTEGER DEFAULT 1       -- how many of their tokens have drained on us
);

CREATE TABLE IF NOT EXISTS drainer_fingerprints (
  fingerprint TEXT PRIMARY KEY, -- keccak of a token's runtime code MINUS trailing metadata
  sample_token TEXT,            -- an example token with this code
  sample_name TEXT,
  ts INTEGER
);
`);

// Seed the known drainer TEMPLATE. ROBINSCAN + NINJAS share this exact code (only the trailing
// compiler-metadata bytes differ); it whitelists a router that can transferFrom any holder with
// no approval. Any token matching this fingerprint is a wallet-drainer and is rejected pre-buy.
try {
  db.prepare('INSERT OR IGNORE INTO drainer_fingerprints (fingerprint, sample_token, sample_name, ts) VALUES (?,?,?,?)')
    .run('0xeda0f3d79066f25b04e0d71c481f8f54499c8c48cf489932ec89e19b289cbffc', '0x230ed4ca95b9aebb6561d8946e1005f18ddb9c40', 'ROBINSCAN', Date.now());
} catch { /* ignore */ }

/** Begin tracking a token's trajectory from its alert price. One active track per pool. */
export function startTrackingRun(r: { pool: string; token: string; name: string; tier: string; source: string; safetyScore: number; alertPrice: number }): void {
  const existing = db.prepare("SELECT 1 FROM tracked_runs WHERE pool = ? AND status = 'tracking'").get(r.pool);
  if (existing || !(r.alertPrice > 0)) return;
  db.prepare(`
    INSERT INTO tracked_runs (pool, token, name, tier, source, safety_score, alert_ts, alert_price, peak_price, peak_ts, trough_price, last_price, last_ts, status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'tracking')
  `).run(r.pool, r.token, r.name, r.tier, r.source, r.safetyScore, Date.now(), r.alertPrice, r.alertPrice, Date.now(), r.alertPrice, r.alertPrice, Date.now());
}

export function trackingRuns(): any[] {
  return db.prepare("SELECT * FROM tracked_runs WHERE status = 'tracking'").all();
}

// ---- drainer deployer blacklist ----
// These are serial scammers: the same hands relaunch drainer tokens. Once one of their tokens
// has emptied a real position, we never buy anything they originate again — a certain backstop
// even if a novel drainer variant slips past the pre-buy sim.
export function isBlacklistedDeployer(deployer?: string | null): boolean {
  if (!deployer) return false;
  return !!db.prepare('SELECT 1 FROM drainer_deployers WHERE deployer = ?').get(deployer.toLowerCase());
}
export function blacklistDeployer(deployer: string, token: string, name: string): void {
  const d = deployer.toLowerCase();
  const existing = db.prepare('SELECT hits FROM drainer_deployers WHERE deployer = ?').get(d) as { hits: number } | undefined;
  if (existing) {
    db.prepare('UPDATE drainer_deployers SET hits = hits + 1 WHERE deployer = ?').run(d);
  } else {
    db.prepare('INSERT INTO drainer_deployers (deployer, first_token, first_name, ts, hits) VALUES (?,?,?,?,1)')
      .run(d, token.toLowerCase(), name, Date.now());
  }
}
export function blacklistedDeployers(): any[] {
  return db.prepare('SELECT * FROM drainer_deployers ORDER BY ts DESC').all();
}

// ---- drainer code-template blacklist ----
// Catches the whole scam FAMILY before it ever drains: every token minted from a known drainer
// template shares a code fingerprint, regardless of which router it whitelists.
export function isBlacklistedFingerprint(fp?: string | null): boolean {
  if (!fp) return false;
  return !!db.prepare('SELECT 1 FROM drainer_fingerprints WHERE fingerprint = ?').get(fp.toLowerCase());
}
export function blacklistFingerprint(fp: string, token: string, name: string): void {
  db.prepare('INSERT OR IGNORE INTO drainer_fingerprints (fingerprint, sample_token, sample_name, ts) VALUES (?,?,?,?)')
    .run(fp.toLowerCase(), token.toLowerCase(), name, Date.now());
}
export function blacklistedFingerprints(): any[] {
  return db.prepare('SELECT * FROM drainer_fingerprints ORDER BY ts DESC').all();
}

// One-time cleanup: drop auto-mint rows that never actually minted (the old 0×0w entries).
try { db.exec('DELETE FROM auto_minted WHERE qty IS NULL OR qty <= 0 OR wallets <= 0'); } catch { /* ignore */ }
try { db.exec('ALTER TABLE auto_minted ADD COLUMN hidden INTEGER DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE auto_minted ADD COLUMN deleted INTEGER DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE auto_minted ADD COLUMN deleted_ts INTEGER'); } catch { /* exists */ }
try { db.exec('ALTER TABLE auto_minted ADD COLUMN stale_checked INTEGER DEFAULT 0'); } catch { /* exists */ }

// ---- auto-mint ----
export function wasAutominted(contract: string): boolean {
  return !!db.prepare('SELECT 1 FROM auto_minted WHERE contract = ?').get(contract.toLowerCase());
}
export function markAutominted(contract: string, name: string, qty: number, wallets: number, txs: string): void {
  db.prepare('INSERT OR REPLACE INTO auto_minted (contract, ts, name, qty, wallets, txs) VALUES (?,?,?,?,?,?)')
    .run(contract.toLowerCase(), Date.now(), name, qty, wallets, txs);
}
export function automintedSince(sinceMs: number): number {
  return (db.prepare('SELECT COUNT(*) n FROM auto_minted WHERE ts > ?').get(sinceMs) as { n: number }).n;
}
/** Dashboard listing. Excludes hidden/deleted by default (lookups pass true to find them). */
export function recentAutominted(limit = 10, includeHidden = false, includeDeleted = false): any[] {
  const conds: string[] = [];
  if (!includeHidden) conds.push('(hidden IS NULL OR hidden = 0)');
  if (!includeDeleted) conds.push('(deleted IS NULL OR deleted = 0)');
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM auto_minted ${where} ORDER BY ts DESC LIMIT ?`).all(limit) as any[];
}
export function hiddenAutominted(limit = 200): any[] {
  return db.prepare("SELECT * FROM auto_minted WHERE hidden = 1 AND (deleted IS NULL OR deleted = 0) ORDER BY ts DESC LIMIT ?").all(limit) as any[];
}
export function hideAutominted(contract: string): void {
  db.prepare('UPDATE auto_minted SET hidden = 1 WHERE contract = ?').run(contract.toLowerCase());
}
export function unhideAutominted(contract: string): void {
  db.prepare('UPDATE auto_minted SET hidden = 0 WHERE contract = ?').run(contract.toLowerCase());
}
/** Soft-delete: moves the record to Trash. Recoverable via restoreAutominted — nothing is erased. */
export function softDeleteAutominted(contract: string): void {
  db.prepare('UPDATE auto_minted SET deleted = 1, deleted_ts = ? WHERE contract = ?').run(Date.now(), contract.toLowerCase());
}
/** Restore a trashed record back to the active dashboard (also un-hides it). */
export function restoreAutominted(contract: string): void {
  db.prepare('UPDATE auto_minted SET deleted = 0, deleted_ts = NULL, hidden = 0 WHERE contract = ?').run(contract.toLowerCase());
}
export function deletedAutominted(limit = 200): any[] {
  return db.prepare('SELECT * FROM auto_minted WHERE deleted = 1 ORDER BY deleted_ts DESC LIMIT ?').all(limit) as any[];
}
/** Records old enough (past `cutoffTs`) never yet evaluated for the "no offer after 8h" auto-trash rule. */
export function automintsDueForStaleCheck(cutoffTs: number): any[] {
  return db.prepare('SELECT * FROM auto_minted WHERE (deleted IS NULL OR deleted = 0) AND (stale_checked IS NULL OR stale_checked = 0) AND ts <= ?').all(cutoffTs) as any[];
}
export function markStaleChecked(contract: string): void {
  db.prepare('UPDATE auto_minted SET stale_checked = 1 WHERE contract = ?').run(contract.toLowerCase());
}

/** Snapshot the features that were true at alert time (one row per pool). */
export function snapshotAlertFeatures(f: Record<string, number | string | null>): void {
  db.prepare(`
    INSERT INTO alert_features (pool, token, name, tier, ts, safety_score, is_v3, liq_usd, mcap_usd, age_min,
      holders, top10, bundle, buys5m, sells5m, change5m, lp_secured, deployer_prior, is_launchpad, smart_count)
    VALUES (@pool,@token,@name,@tier,@ts,@safety_score,@is_v3,@liq_usd,@mcap_usd,@age_min,
      @holders,@top10,@bundle,@buys5m,@sells5m,@change5m,@lp_secured,@deployer_prior,@is_launchpad,@smart_count)
    ON CONFLICT(pool) DO NOTHING
  `).run(f);
}

// ---- smart wallets ----
export function replaceSmartWallets(rows: { address: string; wins: number; score: number; sample: string }[]): void {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM smart_wallets').run();
    const ins = db.prepare('INSERT INTO smart_wallets (address, wins, score, sample, updated_ts) VALUES (?,?,?,?,?)');
    for (const r of rows) ins.run(r.address.toLowerCase(), r.wins, r.score, r.sample, Date.now());
  });
  tx();
}
export function smartWalletScores(addresses: string[]): Map<string, { wins: number; score: number }> {
  const map = new Map<string, { wins: number; score: number }>();
  if (!addresses.length) return map;
  const q = db.prepare('SELECT address, wins, score FROM smart_wallets WHERE address = ?');
  for (const a of addresses) {
    const r = q.get(a.toLowerCase()) as { address: string; wins: number; score: number } | undefined;
    if (r) map.set(a.toLowerCase(), { wins: r.wins, score: r.score });
  }
  return map;
}
export function smartWalletCount(): number {
  return (db.prepare('SELECT COUNT(*) n FROM smart_wallets').get() as { n: number }).n;
}
export function topSmartWallets(limit = 12): { address: string; wins: number; sample: string }[] {
  return db.prepare('SELECT address, wins, sample FROM smart_wallets ORDER BY wins DESC, score DESC LIMIT ?').all(limit) as any[];
}

/** Update a tracked run with a fresh price; advance peak/trough. */
export function updateRun(id: number, price: number): void {
  if (!(price > 0)) return;
  db.prepare(`
    UPDATE tracked_runs SET
      last_price = ?, last_ts = ?,
      peak_price = CASE WHEN ? > peak_price THEN ? ELSE peak_price END,
      peak_ts    = CASE WHEN ? > peak_price THEN ? ELSE peak_ts END,
      trough_price = CASE WHEN ? < trough_price THEN ? ELSE trough_price END
    WHERE id = ?
  `).run(price, Date.now(), price, price, price, Date.now(), price, price, id);
}

export function finishRun(id: number): void {
  db.prepare("UPDATE tracked_runs SET status = 'done' WHERE id = ?").run(id);
}

/** Report rows with computed multiples, most recent alerts first (or best peak). */
export function runsReport(limit = 30, order: 'recent' | 'peak' = 'peak'): any[] {
  const ob = order === 'peak' ? 'peak_price / alert_price DESC' : 'alert_ts DESC';
  return db.prepare(`SELECT * FROM tracked_runs ORDER BY ${ob} LIMIT ?`).all(limit);
}

/** Aggregate entry-quality stats across all tracked runs. */
export function runsStats(): { n: number; avgPeakX: number; medPeakX: number; hit2x: number; hit3x: number; hit5x: number } {
  const rows = db.prepare('SELECT alert_price, peak_price FROM tracked_runs WHERE alert_price > 0').all() as { alert_price: number; peak_price: number }[];
  if (!rows.length) return { n: 0, avgPeakX: 0, medPeakX: 0, hit2x: 0, hit3x: 0, hit5x: 0 };
  const xs = rows.map((r) => r.peak_price / r.alert_price).sort((a, b) => a - b);
  const pct = (t: number) => (xs.filter((x) => x >= t).length / xs.length) * 100;
  return {
    n: xs.length,
    avgPeakX: xs.reduce((s, x) => s + x, 0) / xs.length,
    medPeakX: xs[Math.floor(xs.length / 2)]!,
    hit2x: pct(2), hit3x: pct(3), hit5x: pct(5),
  };
}

export function getSetting(key: string): string | undefined {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return r?.value;
}
export function setSetting(key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
export function allSettings(): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

// One-time migration: seed the dedup table from historical alerts, so upgrading to this
// version doesn't re-spam every token already sent. Only runs when `alerted` is empty.
(() => {
  const n = (db.prepare('SELECT COUNT(*) n FROM alerted').get() as { n: number }).n;
  if (n > 0) return;
  const rows = db.prepare('SELECT pool, tier FROM alerts').all() as { pool: string; tier: string }[];
  if (!rows.length) return;
  const rankOf = (t: string) => (t.includes('T2') ? 3 : t.includes('T1') ? 2 : t.includes('T0') ? 1 : 3);
  const seed = db.prepare(`
    INSERT INTO alerted (subject, tier_rank, tier, score, ts) VALUES (?,?,?,0,?)
    ON CONFLICT(subject) DO UPDATE SET tier_rank = MAX(alerted.tier_rank, excluded.tier_rank)
  `);
  const now = Date.now();
  const tx = db.transaction(() => { for (const r of rows) seed.run(r.pool.toLowerCase(), rankOf(r.tier), r.tier, now); });
  tx();
})();

/** Highest tier-rank we've already alerted for a subject (0 = never alerted). */
export function alertedRank(subject: string): number {
  const r = db.prepare('SELECT tier_rank FROM alerted WHERE subject = ?').get(subject) as { tier_rank: number } | undefined;
  return r?.tier_rank ?? 0;
}

/** Rank + last-alert timestamp for a subject (for cooldown-based re-alerts on new momentum). */
export function alertedInfo(subject: string): { rank: number; ts: number } {
  const r = db.prepare('SELECT tier_rank, ts FROM alerted WHERE subject = ?').get(subject) as { tier_rank: number; ts: number } | undefined;
  return r ? { rank: r.tier_rank, ts: r.ts } : { rank: 0, ts: 0 };
}

/** Record that we alerted a subject at a given rank (keeps the max rank seen). */
export function recordAlerted(subject: string, tierRank: number, tier: string, score: number): void {
  db.prepare(`
    INSERT INTO alerted (subject, tier_rank, tier, score, ts) VALUES (?,?,?,?,?)
    ON CONFLICT(subject) DO UPDATE SET
      tier_rank = MAX(alerted.tier_rank, excluded.tier_rank),
      tier = excluded.tier, score = excluded.score, ts = excluded.ts
  `).run(subject, tierRank, tier, score, Date.now());
}

export interface PoolRow {
  pool: string; token: string | null; name: string | null;
  is_v3: number; first_seen: number; last_eval: number | null;
  best_score: number | null; status: string;
}

export function seenPool(pool: string): PoolRow | undefined {
  return db.prepare('SELECT * FROM pools WHERE pool = ?').get(pool) as PoolRow | undefined;
}

export function upsertPool(row: Partial<PoolRow> & { pool: string }): void {
  db.prepare(`
    INSERT INTO pools (pool, token, name, is_v3, first_seen, last_eval, best_score, status)
    VALUES (@pool, @token, @name, @is_v3, @first_seen, @last_eval, @best_score, @status)
    ON CONFLICT(pool) DO UPDATE SET
      token=COALESCE(excluded.token, pools.token),
      name=COALESCE(excluded.name, pools.name),
      is_v3=COALESCE(excluded.is_v3, pools.is_v3),
      last_eval=excluded.last_eval,
      best_score=MAX(COALESCE(excluded.best_score,0), COALESCE(pools.best_score,0)),
      status=excluded.status
  `).run({
    token: null, name: null, is_v3: 0, first_seen: Date.now(),
    last_eval: Date.now(), best_score: 0, status: 'new', ...row,
  });
}

export function logAlert(a: { tier: string; pool: string; token: string; name: string; score: number; reason: string }): void {
  db.prepare('INSERT INTO alerts (ts, tier, pool, token, name, score, reason) VALUES (?,?,?,?,?,?,?)')
    .run(Date.now(), a.tier, a.pool, a.token, a.name, a.score, a.reason);
}

export function openPaperTrade(t: { tier: string; pool: string; token: string; name: string; entryPrice: number; sizeUsd: number }): number {
  const r = db.prepare(`
    INSERT INTO paper_trades (ts, tier, pool, token, name, entry_price, size_usd, orig_size_usd, status)
    VALUES (?,?,?,?,?,?,?,?, 'open')
  `).run(Date.now(), t.tier, t.pool, t.token, t.name, t.entryPrice, t.sizeUsd, t.sizeUsd);
  return Number(r.lastInsertRowid);
}

/** ALL open trades, hidden or not — the exit engine must keep managing hidden ones too. */
export function openPaperTrades(): any[] {
  return db.prepare("SELECT * FROM paper_trades WHERE status = 'open'").all();
}
/** Dashboard listing only — excludes trades the user hid from view. */
export function visibleOpenPaperTrades(): any[] {
  return db.prepare("SELECT * FROM paper_trades WHERE status = 'open' AND (hidden IS NULL OR hidden = 0)").all();
}
export function hiddenOpenPaperTrades(): any[] {
  return db.prepare("SELECT * FROM paper_trades WHERE status = 'open' AND hidden = 1").all();
}
export function paperTradeById(id: number): any | undefined {
  return db.prepare('SELECT * FROM paper_trades WHERE id = ?').get(id);
}
export function hidePaperTrade(id: number): void {
  db.prepare('UPDATE paper_trades SET hidden = 1 WHERE id = ?').run(id);
}
export function unhidePaperTrade(id: number): void {
  db.prepare('UPDATE paper_trades SET hidden = 0 WHERE id = ?').run(id);
}
/** Permanently forget this position. Does NOT touch the wallet — if it's live and still holds
 * real tokens, those are untouched; the bot just stops tracking/managing this row. */
export function deletePaperTrade(id: number): void {
  db.prepare('DELETE FROM paper_trades WHERE id = ?').run(id);
}

export function closePaperTrade(id: number, exitPrice: number): void {
  const t = db.prepare('SELECT entry_price FROM paper_trades WHERE id = ?').get(id) as { entry_price: number } | undefined;
  if (!t) return;
  const pnl = t.entry_price > 0 ? ((exitPrice - t.entry_price) / t.entry_price) * 100 : 0;
  db.prepare("UPDATE paper_trades SET exit_price=?, exit_ts=?, pnl_pct=?, status='closed' WHERE id=?")
    .run(exitPrice, Date.now(), pnl, id);
}

// Track cumulative realized $ from partial sells + a "managed" flag (user took manual control,
// so the auto strategy should stop touching it). Migrations are no-ops if columns exist.
try { db.exec('ALTER TABLE paper_trades ADD COLUMN realized_usd REAL DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE paper_trades ADD COLUMN managed INTEGER DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE paper_trades ADD COLUMN peak_price REAL DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE paper_trades ADD COLUMN peak_liq REAL DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE paper_trades ADD COLUMN stage INTEGER DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE paper_trades ADD COLUMN orig_size_usd REAL DEFAULT 0'); } catch { /* exists */ }
// Live-trade fields: real positions carry the on-chain token amount + which wallet holds them.
try { db.exec('ALTER TABLE paper_trades ADD COLUMN is_live INTEGER DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE paper_trades ADD COLUMN token_amount TEXT'); } catch { /* exists */ }
try { db.exec('ALTER TABLE paper_trades ADD COLUMN wallet TEXT'); } catch { /* exists */ }
try { db.exec('ALTER TABLE paper_trades ADD COLUMN is_v3 INTEGER DEFAULT 0'); } catch { /* exists */ }
try { db.exec('ALTER TABLE paper_trades ADD COLUMN hidden INTEGER DEFAULT 0'); } catch { /* exists */ }

/** Open a REAL (live) position after an on-chain buy. token_amount is the wei bought. */
export function openLivePosition(t: { tier: string; pool: string; token: string; name: string; entryPrice: number; sizeUsd: number; tokenAmount: bigint; wallet: string; isV3: boolean }): number {
  const r = db.prepare(`
    INSERT INTO paper_trades (ts, tier, pool, token, name, entry_price, size_usd, orig_size_usd, is_live, token_amount, wallet, is_v3, status)
    VALUES (?,?,?,?,?,?,?,?, 1, ?, ?, ?, 'open')
  `).run(Date.now(), t.tier, t.pool, t.token, t.name, t.entryPrice, t.sizeUsd, t.sizeUsd, t.tokenAmount.toString(), t.wallet, t.isV3 ? 1 : 0);
  return Number(r.lastInsertRowid);
}

/** Update the remaining on-chain token amount for a live position (after a partial sell). */
export function setTokenAmount(id: number, amount: bigint): void {
  db.prepare('UPDATE paper_trades SET token_amount=? WHERE id=?').run(amount.toString(), id);
}

/** Update a position's peak price/liquidity and scale-out stage (used by the exit engine). */
export function updatePaperExit(id: number, peakPrice: number, peakLiq: number, stage: number): void {
  db.prepare('UPDATE paper_trades SET peak_price=?, peak_liq=?, stage=? WHERE id=?').run(peakPrice, peakLiq, stage, id);
}

/**
 * Has ANY live position (open or closed) ever been opened for a token with this exact base
 * symbol — under ANY contract? Copycat launches reuse a name across dozens of separate
 * deployments; once we've already bought a name for real, auto-buy must never touch another
 * instance of it again (a manual pick from the sibling comparison can still override this).
 */
export function symbolEverBoughtLive(symbol: string): boolean {
  const wanted = symbol.trim().toUpperCase();
  if (!wanted) return false;
  const rows = db.prepare('SELECT name FROM paper_trades WHERE is_live = 1').all() as { name: string | null }[];
  return rows.some((r) => (r.name ?? '').split('/')[0]!.trim().toUpperCase() === wanted);
}

/** Mark a position as user-managed so the paper loop won't auto-close it. */
export function markManaged(id: number): void {
  db.prepare('UPDATE paper_trades SET managed=1 WHERE id=?').run(id);
}
/** Resume automatic exit management (ladder/trailing-stop/kill-switch) on a held position. */
export function unmarkManaged(id: number): void {
  db.prepare('UPDATE paper_trades SET managed=0 WHERE id=?').run(id);
}

/**
 * Sell a fraction (0–1) of a position at `price`. Realizes PnL on the sold cost-basis and
 * shrinks the remaining size; a full sell closes the trade. Returns what happened for the reply.
 */
export function reducePaperTrade(id: number, fraction: number, price: number, byUser = true):
  { ok: boolean; realizedUsd: number; soldUsd: number; remainingUsd: number; closed: boolean; name?: string } {
  const t = paperTradeById(id);
  if (!t || t.status !== 'open') return { ok: false, realizedUsd: 0, soldUsd: 0, remainingUsd: 0, closed: false };
  const f = Math.max(0, Math.min(1, fraction));
  const soldBasis = t.size_usd * f;                                  // cost basis being sold
  const realized = t.entry_price > 0 ? soldBasis * (price - t.entry_price) / t.entry_price : 0;
  const remaining = t.size_usd - soldBasis;
  const newRealized = (t.realized_usd ?? 0) + realized;

  if (f >= 0.999 || remaining < 0.01) {
    db.prepare("UPDATE paper_trades SET realized_usd=?, exit_price=?, exit_ts=?, pnl_pct=?, status='closed' WHERE id=?")
      .run(newRealized, price, Date.now(), t.entry_price > 0 ? (price - t.entry_price) / t.entry_price * 100 : 0, id);
    return { ok: true, realizedUsd: realized, soldUsd: soldBasis, remainingUsd: 0, closed: true, name: t.name };
  }
  // byUser marks the position user-managed so the auto exit engine stops touching it; auto
  // scale-outs (byUser=false) leave it under engine control.
  const managedClause = byUser ? ', managed=1' : '';
  db.prepare(`UPDATE paper_trades SET size_usd=?, realized_usd=?${managedClause} WHERE id=?`).run(remaining, newRealized, id);
  return { ok: true, realizedUsd: realized, soldUsd: soldBasis, remainingUsd: remaining, closed: false, name: t.name };
}

/** Add `addUsd` to a position at `price`, updating size and weighted-average entry. */
export function addToPaperTrade(id: number, addUsd: number, price: number):
  { ok: boolean; newSizeUsd: number; avgEntry: number; name?: string } {
  const t = paperTradeById(id);
  if (!t || t.status !== 'open' || price <= 0) return { ok: false, newSizeUsd: 0, avgEntry: 0 };
  const tokens1 = t.entry_price > 0 ? t.size_usd / t.entry_price : 0;
  const tokens2 = addUsd / price;
  const newSize = t.size_usd + addUsd;
  const avgEntry = (tokens1 + tokens2) > 0 ? newSize / (tokens1 + tokens2) : price;
  db.prepare('UPDATE paper_trades SET size_usd=?, entry_price=?, managed=1 WHERE id=?').run(newSize, avgEntry, id);
  return { ok: true, newSizeUsd: newSize, avgEntry, name: t.name };
}

/** Quick counts for the /status command. */
export function poolStats(): { tracked: number; passed: number; rejected: number; openTrades: number } {
  const g = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    tracked: g('SELECT COUNT(*) n FROM pools'),
    passed: g("SELECT COUNT(*) n FROM pools WHERE status='passed'"),
    rejected: g("SELECT COUNT(*) n FROM pools WHERE status='rejected'"),
    openTrades: g("SELECT COUNT(*) n FROM paper_trades WHERE status='open'"),
  };
}

/** Per-tier paper-trading scoreboard — the number that decides if a tier is worth trusting. */
export function tierPerformance(): Array<{ tier: string; trades: number; wins: number; avg_pnl: number; median_pnl: number }> {
  const tiers = db.prepare("SELECT DISTINCT tier FROM paper_trades WHERE status='closed'").all() as { tier: string }[];
  return tiers.map(({ tier }) => {
    const rows = db.prepare("SELECT pnl_pct FROM paper_trades WHERE status='closed' AND tier=? ORDER BY pnl_pct").all(tier) as { pnl_pct: number }[];
    const pnls = rows.map((r) => r.pnl_pct);
    const wins = pnls.filter((p) => p > 0).length;
    const avg = pnls.reduce((s, p) => s + p, 0) / (pnls.length || 1);
    const median = pnls.length ? pnls[Math.floor(pnls.length / 2)]! : 0;
    return { tier, trades: pnls.length, wins, avg_pnl: avg, median_pnl: median };
  });
}
