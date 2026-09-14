import { formatEther, isAddress, parseAbi, type Address } from 'viem';
import { config } from './config.js';
import {
  initSettings, buySizeUsd, minLiquidityUsd, mode as getMode, maxMintEth as maxMintEthCfg,
  renderConfig, setValue, SETTING_DEFS, nftFlipMinRoiPct, quickTpParams,
} from './settings.js';
import { evaluate } from './safety/engine.js';
import { findHealthiestSiblings } from './safety/siblings.js';
import { watchNewPools, type NewPool } from './watch/poolWatcher.js';
import { trendingPools, newPools, onePool, poolsByAddress, tokenTopPool, type PoolMarket } from './market/dexscreener.js';
import { classify } from './score/tiers.js';
import { formatTokenAlert, tokenKeyboard, formatSiblingAlert, siblingKeyboard, type SiblingRankItem, CHART_URL, TOKEN_BOT_COMMANDS, NFT_BOT_COMMANDS, type InlineKeyboard, type InlineButton } from './alerts/telegram.js';
import { Bot, type CallbackEvent, type CommandEvent, type MessageEvent } from './alerts/bot.js';
import { discoverActiveMints } from './nft/discover.js';
import { rateLimitShrink } from './chain/alchemy.js';
import { evaluateMint } from './nft/engine.js';
import { formatNftAlert, nftAlertKeyboard, formatFlipAlert } from './nft/alert.js';
import { getOpenSeaData, offerFlipMath } from './nft/opensea.js';
import { readMintInfo } from './nft/mintinfo.js';
import { listWallets } from './wallet/keystore.js';
import { initUnlockedWallets, listUnlocked } from './wallet/unlocked.js';
import { handleMintCallback, setMintBot, startMintFromCa } from './nft/mintflow.js';
import { renderWalletList, handleWalletCallback, handleWalletMessage, startExport, cancelExport, handleExportMessage } from './wallet/walletui.js';
import { smartMoneyForToken, seedSmartWallets } from './intel/smartmoney.js';
import {
  smartWalletCount, topSmartWallets, wasAutominted, markAutominted, automintedSince, recentAutominted,
  hiddenAutominted, hideAutominted, unhideAutominted,
  softDeleteAutominted, restoreAutominted, deletedAutominted, automintsDueForStaleCheck, markStaleChecked,
  visibleOpenPaperTrades, hiddenOpenPaperTrades, hidePaperTrade, unhidePaperTrade, deletePaperTrade,
} from './store/db.js';
import { findMintCandidates, autoMintCollection } from './nft/automint.js';
import { listCollection, acceptBestOffer, SEAPORT } from './nft/listing.js';
import { nftTokenList, collectionHoldings } from './wallet/manage.js';
import { autoMint as autoMintCfg } from './settings.js';
import { client } from './chain/client.js';
import { WETH } from './chain/constants.js';
import {
  upsertPool, seenPool, logAlert, alertedRank, alertedInfo, recordAlerted,
  openPaperTrade, openPaperTrades, closePaperTrade, tierPerformance, poolStats,
  paperTradeById, reducePaperTrade, addToPaperTrade, markManaged, unmarkManaged, updatePaperExit, symbolEverBoughtLive,
  startTrackingRun, trackingRuns, updateRun, finishRun, runsReport, runsStats, snapshotAlertFeatures,
} from './store/db.js';
import { decideExit, DEFAULT_EXIT } from './exit.js';
import { execBuy, execSell, executorReady } from './execute/swap.js';
import { openLivePosition, setTokenAmount, blacklistDeployer, isBlacklistedDeployer, blacklistFingerprint } from './store/db.js';
import { analyzeDeployer } from './safety/deployer.js';
import { tokenFingerprint } from './safety/drainer.js';
import { buySizeEth } from './settings.js';
import { parseEther } from 'viem';

/** Tier maturity rank. We only re-alert a token if it graduates to a higher rank. */
const TIER_RANK: Record<string, number> = { 'T0-snipe': 1, 'T1-momentum': 2, 'T2-runner': 3 };
const NFT_RANK: Record<string, number> = { watch: 1, strong: 2 };

// Two bots: token signals/control on one, NFT alerts/minting on the other. If no NFT bot
// token is configured, nftBot falls back to the token bot so nothing breaks.
const tokenBot = new Bot(config.telegram.token, config.telegram.chatId, 'token-bot');
const nftBot = config.nftTelegram.enabled
  ? new Bot(config.nftTelegram.token, config.nftTelegram.chatId, 'nft-bot')
  : tokenBot;

/**
 * Orchestrator. Three concurrent activities:
 *   1. WS watcher   — catches launches the instant the factory emits (T0 candidates)
 *   2. scanner loop — polls GeckoTerminal for trending/new pools (T1/T2 candidates)
 *   3. paper loop   — marks open hypothetical trades to market and prints the scoreboard
 *
 * MODE=paper means we NEVER touch a wallet; we log what we *would* have done and track it.
 * The executor is deliberately absent until the paper record justifies turning it on.
 */

const SCAN_MS = 45_000;
const PAPER_MS = 45_000;
const REALERT_COOLDOWN_MS = 6 * 3600_000; // an already-called token can re-alert on a new move after this
const NFT_SCAN_MS = 60_000;     // free mints on a 100ms-block chain can sell out in ~25min; 3min gaps lose too many
const NEW_POOL_RECHECK_MS = 90_000; // fresh launches: wait for GT to have momentum data

const muted = new Map<string, number>();     // pool/contract -> muteUntil (ms)
const startedAt = Date.now();

const isMuted = (key: string) => (muted.get(key.toLowerCase()) ?? 0) > Date.now();

async function handleCandidate(pool: Address, market: PoolMarket | null, source: string) {
  const key = pool.toLowerCase();
  if (isMuted(key)) return;
  const prev = alertedInfo(key);
  const cooledDown = Date.now() - prev.ts > REALERT_COOLDOWN_MS;
  // Skip re-work only if already at the top tier AND still within cooldown — nothing new to
  // say yet. After the cooldown we re-evaluate so a renewed move can generate a fresh call.
  if (source === 'scan' && prev.rank >= 3 && !cooledDown) return;

  const m = market ?? (await onePool(pool));
  const safety = await evaluate(pool, {
    liquidityUsd: m?.liqUsd,
    volume24Usd: m?.vol24Usd,
  });

  upsertPool({
    pool, token: safety.token, name: m?.name ?? null,
    is_v3: safety.info?.isV3 ? 1 : 0,
    best_score: safety.score,
    status: safety.skipped ? 'skipped' : safety.passed ? 'passed' : 'rejected',
  });

  if (safety.skipped) return;
  if (!safety.passed) {
    console.log(`  ⛔ ${m?.name ?? pool.slice(0, 10)} REJECT: ${safety.hardFail}`);
    return;
  }
  if (!m) {
    // Passed safety but no market data yet (brand-new). Worth a heads-up on the snipe tier.
    console.log(`  🟢 ${pool.slice(0, 10)} passed safety ${safety.score} but no market data yet — will recheck`);
    return;
  }

  // Smart money: are proven winner-picking wallets among this token's early buyers? This can
  // unlock an earlier T0 entry (it forms before holder breadth does) and boosts the score.
  const smart = smartWalletCount() > 0 ? await smartMoneyForToken(safety.token, pool).catch(() => undefined) : undefined;
  const tier = classify(safety, m, smart);
  if (!tier) { console.log(`  · ${m.name} safe (${safety.score}) but no tier qualifies`); return; }

  // De-dup with renewal: alert on first sighting, on a tier upgrade, OR when a token makes a
  // genuinely NEW move after the cooldown (a fresh 1h leg up) — so ongoing runners keep
  // producing calls without returning to spam. Repeats within cooldown stay silent.
  const rank = TIER_RANK[tier.tier] ?? 1;
  const renewed = cooledDown && m.change1h > 20;
  if (!(prev.rank === 0 || rank > prev.rank || renewed)) return;
  recordAlerted(key, rank, tier.tier, safety.score);
  const tag = prev.rank === 0 ? '' : renewed ? ' 🔁 renewed' : ' ⬆️ upgrade';

  // Copycat/name-squat defense: check for other active pools sharing this exact symbol before
  // sending. If any survive the full safety pipeline, send ONE bundled comparison instead of
  // the plain single-token alert — this is a display/decision-support change only, on its own
  // cooldown; it does NOT change which pool this candidate is or redirect the live-buy below.
  const symbol = (m.name.split('/')[0] ?? '').trim().toUpperCase();
  // Have we ALREADY bought a (different) contract with this exact name, live, before? Copycats
  // keep launching under the same name after the real/first one gets bought — auto-buy must
  // never touch a second instance of a name it's already spent real money on. A manual pick
  // (Live Buy button) can still override this; it just never happens automatically again.
  const alreadyBoughtLive = symbol ? symbolEverBoughtLive(symbol) : false;
  const siblingSubject = `siblings:${symbol}`;
  const siblingInfo = symbol ? alertedInfo(siblingSubject) : { rank: 0, ts: 0 };
  const siblingCooledDown = Date.now() - siblingInfo.ts > REALERT_COOLDOWN_MS;
  let sentBundled = false;
  if (symbol && (siblingInfo.rank === 0 || siblingCooledDown)) {
    const siblings = await findHealthiestSiblings(symbol, pool).catch(() => []);
    if (siblings.length) {
      recordAlerted(siblingSubject, 1, 'siblings', siblings.length);
      const medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣'];
      const primary: SiblingRankItem = { pool, token: safety.token, score: safety.score, liqUsd: m.liqUsd, medal: medals[0]! };
      const others: SiblingRankItem[] = siblings.map((s, i) => ({
        pool: s.market.pool, token: s.safety.token, score: s.safety.score, liqUsd: s.market.liqUsd, medal: medals[i + 1] ?? `${i + 2}.`,
      }));
      const ranked = [primary, ...others].sort((a, b) => b.score - a.score);
      ranked.forEach((r, i) => { r.medal = medals[i] ?? `${i + 1}.`; });
      await tokenBot.send(formatSiblingAlert(symbol, ranked[0]!, ranked.slice(1), alreadyBoughtLive), siblingKeyboard(ranked));
      console.log(`  🎯 SIBLING CHECK ${symbol}: ${ranked.length} versions passed safety, best score ${ranked[0]!.score}`);
      sentBundled = true;
    }
  }
  if (!sentBundled) {
    const text = formatTokenAlert(safety, {
      tier: tier.tier + tag, name: m.name,
      liqUsd: m.liqUsd, vol24Usd: m.vol24Usd, priceChange: m.change24h,
      momentumNote: tier.reasons.join(' · '),
      alreadyBoughtLive,
    });
    await tokenBot.send(text, tokenKeyboard(pool, { showLiveBuy: alreadyBoughtLive }));
  }
  logAlert({ tier: tier.tier, pool, token: safety.token, name: m.name, score: safety.score, reason: tier.reasons.join(' · ') });

  if (m.priceUsd > 0) {
    // LIVE: on a T0 snipe in live mode with the executor deployed, buy for real from `main`.
    // Otherwise (or on failure) fall back to a paper position so tracking still happens.
    // NEVER auto-buy when a sibling/name-collision alert was sent instead of the plain one, OR
    // when this exact name was already bought live before under a different contract — either
    // way an automatic buy here would silently commit to a possible copycat. Manual Live Buy
    // buttons on both alert types still let the trader override this on purpose.
    const liveSnipe = !sentBundled && !alreadyBoughtLive && getMode() === 'live' && executorReady() && rank === 1 && !!safety.info;
    let wentLive = false;
    let liveBuyFailed = false;
    if (liveSnipe) {
      const ethWei = parseEther(String(buySizeEth()));
      const r = await execBuy('main', pool, safety.token, safety.info!.isV3, ethWei);
      if (r.ok && r.tokensOut) {
        const ethPrice = m.priceNative > 0 ? m.priceUsd / m.priceNative : 0;
        const sizeUsd = ethPrice > 0 ? buySizeEth() * ethPrice : buySizeEth();
        openLivePosition({ tier: tier.tier, pool, token: safety.token, name: m.name, entryPrice: m.priceUsd, sizeUsd, tokenAmount: r.tokensOut, wallet: 'main', isV3: safety.info!.isV3 });
        await tokenBot.send(`🟢 <b>LIVE BUY</b> ${m.name} · ${buySizeEth()} ETH\n<code>${r.txHash}</code>`, tokenKeyboard(pool));
        console.log(`  🟢 LIVE BUY ${m.name} ${buySizeEth()} ETH · tx ${r.txHash}`);
        wentLive = true;
      } else {
        // A real buy was ATTEMPTED and failed (often a revert — price moved past minOut, etc.)
        // — we hold NOTHING. Falling through to a paper-tracking fallback here was the bug:
        // it silently created a position for a purchase that never happened, which then sat
        // in /positions looking real until a sell attempt exposed there was nothing to sell.
        await tokenBot.send(`⚠️ live buy failed for ${m.name}: ${r.error}`);
        liveBuyFailed = true;
      }
    }
    // In live mode, a candidate that didn't go live (wrong rank, executor not ready, sibling/
    // already-bought guard, etc.) should NOT fall back to an automatic paper position either —
    // that's still a background buy cluttering /positions with something never actually held,
    // just via a different code path than the revert bug. Paper mode keeps tracking everything,
    // since that's the whole point of paper mode. Manual "📝 Paper Buy" on the alert still works
    // either way — this only stops the automatic background fallback.
    if (!wentLive && !liveBuyFailed && getMode() !== 'live') {
      openPaperTrade({ tier: tier.tier, pool, token: safety.token, name: m.name, entryPrice: m.priceUsd, sizeUsd: buySizeUsd() });
    }
    // Track this token's trajectory from alert price, independent of the position, so we can
    // measure whether the entry signal actually catches runners (peak multiple).
    startTrackingRun({ pool, token: safety.token, name: m.name, tier: tier.tier, source, safetyScore: safety.score, alertPrice: m.priceUsd });
    // Snapshot at-alert features (outcome joins later via tracked_runs) for entry tuning.
    snapshotAlertFeatures({
      pool, token: safety.token, name: m.name, tier: tier.tier, ts: Date.now(),
      safety_score: safety.score, is_v3: safety.info?.isV3 ? 1 : 0,
      liq_usd: m.liqUsd, mcap_usd: m.mcapUsd, age_min: m.createdAt ? (Date.now() - m.createdAt) / 60000 : -1,
      holders: safety.holders?.holderCount ?? -1, top10: safety.holders?.top10Pct ?? -1, bundle: safety.holders?.earlyBundlePct ?? -1,
      buys5m: m.buys5m, sells5m: m.sells5m, change5m: m.change5m,
      lp_secured: safety.liquidity?.verifiable ? safety.liquidity.lpSecuredPct : -1,
      deployer_prior: safety.deployer?.priorTokenCount ?? -1, is_launchpad: safety.deployer?.isLaunchpad ? 1 : 0,
      smart_count: smart?.count ?? 0,
    });
  }
  console.log(`  🎯 ALERT [${tier.tier} ${tier.score}] ${m.name} safety=${safety.score} (${source})`);
}

async function scanLoop() {
  try {
    const [trend, fresh] = await Promise.all([trendingPools(), newPools()]);
    const seen = new Set<string>();
    for (const m of [...fresh, ...trend]) {
      if (seen.has(m.pool.toLowerCase())) continue;
      seen.add(m.pool.toLowerCase());
      if (m.liqUsd < minLiquidityUsd()) continue;      // can't exit it → don't bother
      if (m.pool.length !== 42) continue;               // v4 id, unsupported
      await handleCandidate(m.pool, m, 'scan');
    }
  } catch (e) {
    console.error('[scan] error:', (e as Error).message);
  } finally {
    setTimeout(scanLoop, SCAN_MS);
  }
}

/**
 * A live position lost its tokens with no sell from us — it was drained. Blacklist the token's
 * originator so we never buy from these hands again (serial scammers relaunch relentlessly).
 */
async function onPositionDrained(token: string, name: string): Promise<void> {
  // 1) Fingerprint the code and blacklist the whole template — the strongest signal: every future
  //    token minted from the same drainer factory is now rejected on sight, pre-buy.
  try {
    const fp = await tokenFingerprint(token as Address);
    if (fp) {
      blacklistFingerprint(fp, token, name);
      console.log(`  🚫 blacklisted drainer code template ${fp.slice(0, 12)}… (via ${name})`);
    }
  } catch (e) {
    console.error(`  ⚠️ could not fingerprint ${name}: ${(e as Error).message}`);
  }
  // 2) Blacklist the originator EOA too (serial scammers reuse a wallet across templates).
  try {
    const d = await analyzeDeployer(token as Address);
    if (d.originator && !d.isLaunchpad) {
      const already = isBlacklistedDeployer(d.originator);
      blacklistDeployer(d.originator, token, name);
      if (!already) {
        await tokenBot.send(`🚫 Blacklisted deployer <code>${d.originator}</code> after ${name} was drained — its future launches will be auto-rejected.`);
        console.log(`  🚫 blacklisted drainer deployer ${d.originator} (via ${name})`);
      }
    }
  } catch (e) {
    console.error(`  ⚠️ could not blacklist deployer for ${name}: ${(e as Error).message}`);
  }
}

// Position ids currently in a fast sell-retry loop (see fastRetrySell) — the main paperLoop
// cycle skips these so it never double-fires a sell while a retry is already in flight.
const retryingSell = new Set<number>();

const SELL_RETRY_DELAY_MS = 4_000;   // this chain has ~100ms blocks — a few seconds is plenty
const SELL_RETRY_MAX_ATTEMPTS = 10;
const SELL_RETRY_MAX_MS = 90_000;

/**
 * A live sell reverted on-chain. Rather than wait up to 2 minutes for the next normal cycle
 * (by which point a fast-moving pump can have already round-tripped past the exit point — this
 * is what happened to TRUMP), retry quickly. Each attempt re-runs decideExit against FRESH
 * market data: as long as it keeps returning the same kind of exit (still >= the ladder rung,
 * still past the trail-stop, still liq-killed, etc.) we keep trying; the moment the condition
 * genuinely breaks (decideExit returns null), we stop and hand back to the normal cycle.
 */
async function fastRetrySell(t: any): Promise<void> {
  const startedAt = Date.now();
  let attempt = 0;
  try {
    while (attempt < SELL_RETRY_MAX_ATTEMPTS && Date.now() - startedAt < SELL_RETRY_MAX_MS) {
      attempt++;
      await new Promise((r) => setTimeout(r, SELL_RETRY_DELAY_MS));

      const fresh = paperTradeById(t.id);
      if (!fresh || fresh.status !== 'open' || fresh.managed) return; // closed/handed off elsewhere

      const m = await onePool(fresh.pool as Address).catch(() => null);
      if (!m || m.priceUsd <= 0) continue; // no fresh data this tick — just try again

      const peakPrice = Math.max(fresh.peak_price ?? 0, fresh.entry_price, m.priceUsd);
      const peakLiq = Math.max(fresh.peak_liq ?? 0, m.liqUsd);
      const ageMin = (Date.now() - fresh.ts) / 60000;
      const orig = fresh.orig_size_usd > 0 ? fresh.orig_size_usd : fresh.size_usd;
      const soldFraction = orig > 0 ? Math.max(0, 1 - fresh.size_usd / orig) : 0;
      const action = decideExit(
        { price: m.priceUsd, liq: m.liqUsd },
        { entryPrice: fresh.entry_price, peakPrice, peakLiq, stage: fresh.stage ?? 0, soldFraction, ageMin },
        { ...DEFAULT_EXIT, quickTp: quickTpParams() },
      );
      if (!action) {
        console.log(`  ⏹️ ${fresh.name}: exit condition no longer holds after ${attempt} retr${attempt === 1 ? 'y' : 'ies'} — back to normal cycle`);
        updatePaperExit(fresh.id, peakPrice, peakLiq, fresh.stage ?? 0);
        return;
      }

      const held = BigInt(fresh.token_amount ?? '0');
      const toSell = (action.final || action.sellFraction >= 0.999) ? held : (held * BigInt(Math.round(action.sellFraction * 10000))) / 10000n;
      if (toSell <= 0n) return;

      const sr = await execSell(fresh.wallet, fresh.pool as Address, fresh.token as Address, !!fresh.is_v3, toSell);
      if (sr.ok) {
        setTokenAmount(fresh.id, held - toSell);
        const r = reducePaperTrade(fresh.id, action.sellFraction, m.priceUsd, /* byUser */ false);
        await tokenBot.send(`🔴 <b>LIVE SELL</b> ${fresh.name} · ${action.reason} (retry #${attempt})\n<code>${sr.txHash}</code>`);
        console.log(`  🔴 LIVE SELL ${fresh.name} ${action.reason} · retry #${attempt} · tx ${sr.txHash}`);
        if (!action.final && !r.closed) updatePaperExit(fresh.id, peakPrice, peakLiq, action.stageAfter);
        return;
      }
      if (/holds 0/.test(sr.error ?? '')) {
        closePaperTrade(fresh.id, m.priceUsd); setTokenAmount(fresh.id, 0n);
        await tokenBot.send(`⚠️ ${fresh.name}: tokens no longer in wallet — closing position (moved/drained).`);
        await onPositionDrained(fresh.token, fresh.name);
        return;
      }
      if (/no liquidity|strand|would revert/.test(sr.error ?? '')) {
        markManaged(fresh.id);
        await tokenBot.send(`⚠️ ${fresh.name}: pool has no liquidity — can't sell (likely rugged). Your tokens stay safe in the wallet; I've stopped auto-retrying this one.`);
        console.log(`  ⚠️ ${fresh.name}: no liquidity — marked managed, tokens kept in wallet`);
        return;
      }
      console.log(`  ⏳ ${fresh.name}: retry #${attempt} failed (${sr.error}) — still ${action.reason}, trying again`);
    }
    console.log(`  ⏹️ ${t.name}: retry budget exhausted (${attempt} attempts) — back to normal cycle`);
  } finally {
    retryingSell.delete(t.id);
  }
}

async function paperLoop() {
  try {
    const open = openPaperTrades();
    if (open.length) {
      // One batch request prices every open position and warms the cache for /positions.
      const priceMap = await poolsByAddress(open.map((t: any) => t.pool as Address));
      for (const t of open) {
        const m = priceMap.get(t.pool.toLowerCase()) ?? null;
        if (!m || m.priceUsd <= 0) continue;
        if (t.managed) continue; // user took manual control — engine hands off
        if (retryingSell.has(t.id)) continue; // a fast retry loop already owns this position right now

        // Advance peak price/liquidity, then ask the exit engine what to do.
        const peakPrice = Math.max(t.peak_price ?? 0, t.entry_price, m.priceUsd);
        const peakLiq = Math.max(t.peak_liq ?? 0, m.liqUsd);
        const ageMin = (Date.now() - t.ts) / 60000;
        const orig = t.orig_size_usd > 0 ? t.orig_size_usd : t.size_usd;
        const soldFraction = orig > 0 ? Math.max(0, 1 - t.size_usd / orig) : 0;
        const action = decideExit(
          { price: m.priceUsd, liq: m.liqUsd },
          { entryPrice: t.entry_price, peakPrice, peakLiq, stage: t.stage ?? 0, soldFraction, ageMin },
          { ...DEFAULT_EXIT, quickTp: quickTpParams() },
        );
        if (!action) { updatePaperExit(t.id, peakPrice, peakLiq, t.stage ?? 0); continue; }

        // LIVE positions execute a real sell of the corresponding token amount before the
        // book-keeping; if the on-chain sell fails we leave the position open to retry.
        if (t.is_live) {
          const held = BigInt(t.token_amount ?? '0');
          const toSell = (action.final || action.sellFraction >= 0.999) ? held : (held * BigInt(Math.round(action.sellFraction * 10000))) / 10000n;
          if (toSell <= 0n) { updatePaperExit(t.id, peakPrice, peakLiq, action.stageAfter); continue; }
          const sr = await execSell(t.wallet, t.pool as Address, t.token as Address, !!t.is_v3, toSell);
          if (!sr.ok) {
            // Tokens no longer in the wallet (moved/drained) → close the phantom position so we
            // stop retrying a sell that can never succeed. Other errors are left to retry.
            if (/holds 0/.test(sr.error ?? '')) {
              closePaperTrade(t.id, m.priceUsd); setTokenAmount(t.id, 0n);
              await tokenBot.send(`⚠️ ${t.name}: tokens no longer in wallet — closing position (moved/drained).`);
              console.log(`  ⚠️ ${t.name}: 0 tokens in wallet — closed phantom position`);
              await onPositionDrained(t.token, t.name);
            } else if (/no liquidity|strand|would revert/.test(sr.error ?? '')) {
              // Pool is dead — selling would strand the tokens in the executor. Keep them in the
              // wallet, stop the auto-retry (hand to manual control), and say so once.
              markManaged(t.id);
              await tokenBot.send(`⚠️ ${t.name}: pool has no liquidity — can't sell (likely rugged). Your tokens stay safe in the wallet; I've stopped auto-retrying this one.`);
              console.log(`  ⚠️ ${t.name}: no liquidity — marked managed, tokens kept in wallet`);
            } else {
              // A genuine on-chain revert (or transient RPC hiccup) — the exit condition may
              // still hold seconds from now, and waiting a full 2min cycle can miss the window
              // entirely on a fast-moving token. Retry quickly instead of waiting.
              console.error(`  ⚠️ live sell failed ${t.name}: ${sr.error} — starting fast retry`);
              if (!retryingSell.has(t.id)) {
                retryingSell.add(t.id);
                fastRetrySell(t).catch((e) => { retryingSell.delete(t.id); console.error(`  ⚠️ retry loop error for ${t.name}: ${(e as Error).message}`); });
              }
            }
            continue;
          }
          setTokenAmount(t.id, held - toSell);
          await tokenBot.send(`🔴 <b>LIVE SELL</b> ${t.name} · ${action.reason}\n<code>${sr.txHash}</code>`);
          console.log(`  🔴 LIVE SELL ${t.name} ${action.reason} · tx ${sr.txHash}`);
        }

        const r = reducePaperTrade(t.id, action.sellFraction, m.priceUsd, /* byUser */ false);
        if (!action.final && !r.closed) updatePaperExit(t.id, peakPrice, peakLiq, action.stageAfter);
        if (!t.is_live) console.log(`  ⚙️ ${t.name} [${t.tier}] ${action.reason} · realized ${r.realizedUsd >= 0 ? '+' : ''}$${r.realizedUsd.toFixed(2)}${r.closed ? ' · CLOSED' : ` · $${r.remainingUsd.toFixed(2)} left`}`);
      }
    }
    const perf = tierPerformance();
    if (perf.length) {
      console.log('  📊 paper scoreboard:');
      for (const p of perf) console.log(`     ${p.tier}: ${p.trades} trades, ${p.wins} wins (${((p.wins / p.trades) * 100).toFixed(0)}%), avg ${p.avg_pnl.toFixed(1)}%, median ${p.median_pnl.toFixed(1)}%`);
    }
  } catch (e) {
    console.error('[paper] error:', (e as Error).message);
  } finally {
    setTimeout(paperLoop, PAPER_MS);
  }
}

const SMART_SEED_MS = 3 * 3600_000; // rebuild the smart-money set every 3h

/** Rebuild the smart-money wallet set from current winners. */
async function smartSeedLoop() {
  try {
    const r = await seedSmartWallets({ topWinners: 25, earlyN: 40, minWins: 2 });
    console.log(`[smart] seeded ${r.smart} smart wallets from ${r.scanned} winners`);
  } catch (e) {
    console.error('[smart] seed error:', (e as Error).message);
  } finally {
    setTimeout(smartSeedLoop, SMART_SEED_MS);
  }
}

const TRACK_MS = 60_000;
const TRACK_MAX_AGE_MS = 48 * 3600_000;

/** Keep pricing every tracked run, advancing its peak, so /runs shows entry quality. */
async function trackLoop() {
  try {
    const runs = trackingRuns();
    if (runs.length) {
      const priceMap = await poolsByAddress(runs.map((r: any) => r.pool as Address));
      for (const r of runs) {
        const m = priceMap.get(r.pool.toLowerCase());
        if (m && m.priceUsd > 0) updateRun(r.id, m.priceUsd);
        if (Date.now() - r.alert_ts > TRACK_MAX_AGE_MS) finishRun(r.id); // stop after 48h
      }
    }
  } catch (e) {
    console.error('[track] error:', (e as Error).message);
  } finally {
    setTimeout(trackLoop, TRACK_MS);
  }
}

const AUTOMINT_MS = 40_000; // fast — free mint-outs can finish in ~25min
const flaggedAutomint = new Set<string>(); // dry-run dedup (per process)

/** Fast loop: find FREE mints on a near-certain mint-out trajectory; auto-mint or dry-run alert. */
async function autoMintLoop() {
  try {
    if (config.mint.enabled) {
      const g = autoMintCfg();
      const cands = (await findMintCandidates(25, (key) => wasAutominted(key) || flaggedAutomint.has(key))).filter((c) => c.qualifies);
      for (const c of cands) {
        const key = c.contract.toLowerCase();
        if (g.enabled) {
          // Daily cap only applies when > 0 (free mints → default unlimited).
          if (g.dailyMax > 0 && automintedSince(Date.now() - 24 * 3600_000) >= g.dailyMax) break;
          const r = await autoMintCollection(c.contract, c.maxPerWallet);
          flaggedAutomint.add(key); // don't retry this session regardless of outcome
          if (r.minted > 0) {
            // Only RECORD (and show in /automint) mints that actually went through.
            markAutominted(key, c.name, r.minted, r.wallets, r.txs.join(','));
            const totalWallets = listUnlocked('nft').length;
            // Partial (some wallets didn't mint) is common and often not a problem — e.g. the
            // collection sold out mid-batch, which is exactly what this hunts for. Say why
            // instead of silently dropping the reasons, so "only 3 wallets" is self-explanatory.
            const partial = r.wallets < totalWallets && r.errors.length
              ? `\n\n${totalWallets - r.wallets} wallet(s) didn't: ${r.errors.slice(0, 3).join(' · ')}${r.errors.length > 3 ? ` · +${r.errors.length - 3} more` : ''}`
              : '';
            await nftBot.send(
              `🤖 <b>AUTO-MINTED</b> ${c.name} (free)\n${c.reason}\nminted <b>${r.minted}</b> across ${r.wallets}/${totalWallets} wallet(s)${partial}`,
              nftAlertKeyboard(c.contract),
            );
            console.log(`  🤖 auto-minted ${c.name}: ${r.minted} across ${r.wallets}/${totalWallets} wallet(s)${partial ? ' (partial: ' + r.errors.slice(0, 2).join(' · ') + ')' : ''}`);
          } else {
            // Failed (no gas / blocked / window closed) — don't pollute the list; note it once.
            await nftBot.send(`⚠️ auto-mint <b>${c.name}</b> didn't go through: ${r.errors.slice(0, 2).join(' · ') || 'no wallets minted'}`);
            console.log(`  ⚠️ auto-mint ${c.name} produced 0 (${r.errors.slice(0, 2).join(' · ')})`);
          }
        } else if (!flaggedAutomint.has(key)) {
          flaggedAutomint.add(key);
          await nftBot.send(
            `⛏️ <b>would auto-mint</b> ${c.name}\n${c.reason}\n<i>auto-mint is OFF — /set automint_enabled on to enable (free mints, gas only)</i>`,
            nftAlertKeyboard(c.contract),
          );
        }
      }
    }
  } catch (e) {
    console.error('[automint] error:', (e as Error).message);
  } finally {
    setTimeout(autoMintLoop, AUTOMINT_MS);
  }
}

const STALE_CHECK_MS = 30 * 60_000; // sweep every 30 min
const STALE_AGE_MS = 8 * 3600_000;  // the "8 hours" rule
const STALE_BATCH_CAP = 25;         // bound OpenSea calls per sweep; remainder picked up next pass

/**
 * Auto-trash: a collection that STILL has no offer 8h after minting is effectively dead weight
 * on the dashboard. This is a ONE-TIME check per collection (stale_checked flips regardless of
 * outcome) — not a recurring poll. If it has an offer at the 8h mark we leave it alone forever
 * after; if not, it moves to Trash (never erased — ♻️ Restore brings it straight back).
 */
async function staleAutomintLoop() {
  try {
    const due = automintsDueForStaleCheck(Date.now() - STALE_AGE_MS).slice(0, STALE_BATCH_CAP);
    for (const r of due) {
      const d = await getOpenSeaData(r.contract as Address).catch(() => null);
      if (d?.topOfferEth == null) {
        softDeleteAutominted(r.contract);
        console.log(`  🗑 auto-trashed ${r.name} — no offer 8h after mint (♻️ restorable from Trash)`);
      }
      markStaleChecked(r.contract);
    }
  } catch (e) {
    console.error('[stale-automint] error:', (e as Error).message);
  } finally {
    setTimeout(staleAutomintLoop, STALE_CHECK_MS);
  }
}

async function nftLoop() {
  try {
    const shrink = rateLimitShrink();
    const active = await discoverActiveMints(3000);
    const evalLimit = Math.max(5, Math.round(25 * shrink)); // degrade gracefully under rate pressure
    for (const a of active.slice(0, evalLimit)) {
      const key = a.contract.toLowerCase();
      const subject = `nft:${key}`;
      if (isMuted(key)) continue;
      if (alertedRank(subject) >= 2) continue; // already alerted at 'strong' — nothing higher
      const s = await evaluateMint(a.contract).catch(() => null);
      if (!s) continue;
      // Only surface mints worth acting on, and only if this beats what we last alerted.
      const rank = NFT_RANK[s.verdict] ?? 0;
      if (rank > 0 && rank > alertedRank(subject)) {
        recordAlerted(subject, rank, s.verdict, s.score);
        await nftBot.send(formatNftAlert(s), nftAlertKeyboard(a.contract));
        console.log(`  🖼️ NFT ALERT [${s.verdict} ${s.score}] ${s.collection.name ?? key.slice(0, 10)}`);
      }
      if (!s.mintedOut) await checkFlipOpportunity(a.contract, key, s.collection.name ?? key.slice(0, 10));
    }
  } catch (e) {
    console.error('[nft] error:', (e as Error).message);
  } finally {
    setTimeout(nftLoop, NFT_SCAN_MS);
  }
}

const WETH_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
]);

/** Can `offerer` actually pay this WETH offer right now — real balance AND Seaport allowance? */
async function offerIsBacked(offerer: Address, wethWei: bigint): Promise<boolean> {
  const [bal, allowance] = await Promise.all([
    client.readContract({ address: WETH, abi: WETH_ABI, functionName: 'balanceOf', args: [offerer] }),
    client.readContract({ address: WETH, abi: WETH_ABI, functionName: 'allowance', args: [offerer, SEAPORT] }),
  ]);
  return bal >= wethWei && allowance >= wethWei;
}

/**
 * Mint-now-instant-flip check: an ongoing mint whose live OpenSea offer already clears the
 * mint cost by the configured ROI floor. Independent of momentum verdict — a "weak" mint can
 * still be a guaranteed-profit flip, and is arguably less contested. Alerts once per contract
 * (via its own `nft-flip:` subject, separate from the momentum alert's dedup).
 */
async function checkFlipOpportunity(contract: Address, key: string, fallbackName: string): Promise<void> {
  const subject = `nft-flip:${key}`;
  if (alertedRank(subject) >= 1) return; // already told them once
  const info = await readMintInfo(contract).catch(() => null);
  if (!info || !info.priceKnown || info.mintPriceWei == null) return;
  if (info.totalSupply != null && info.maxSupply != null && info.totalSupply >= info.maxSupply) return; // sold out

  const os = await getOpenSeaData(contract).catch(() => null);
  if (!os || os.topOfferEth == null) return;

  const mintPriceEth = Number(formatEther(info.mintPriceWei));
  const flip = offerFlipMath({ mintPriceEth, topOfferEth: os.topOfferEth });
  if (!flip.computable || flip.roiPct == null || flip.roiPct < nftFlipMinRoiPct()) return;

  // A listed offer is only worth recommending a real mint against if the offerer can actually
  // pay it — verify their WETH balance + Seaport allowance cover it BEFORE telling anyone to
  // spend real ETH minting toward it. A stale/underfunded offer would otherwise look identical
  // to a real one right up until someone tries to accept it.
  if (os.topOfferer && os.topOfferWethWei != null) {
    const backed = await offerIsBacked(os.topOfferer, os.topOfferWethWei).catch(() => false);
    if (!backed) return;
  }

  recordAlerted(subject, 1, 'flip', Math.round(flip.roiPct));
  const remaining = info.totalSupply != null && info.maxSupply != null ? Number(info.maxSupply - info.totalSupply) : null;
  await nftBot.send(formatFlipAlert({ name: fallbackName, address: contract, mintPriceEth, remaining, flip }), nftAlertKeyboard(contract));
  console.log(`  💰 FLIP ALERT ${fallbackName}: mint ${mintPriceEth.toFixed(4)} ETH → offer ${os.topOfferEth.toFixed(4)} ETH (${flip.roiPct.toFixed(0)}% ROI)`);
}

function onNewPool(np: NewPool) {
  if (seenPool(np.pool)) return;
  upsertPool({ pool: np.pool, is_v3: np.isV3 ? 1 : 0, status: 'new' });
  console.log(`[launch] ${np.isV3 ? 'v3' : 'v2'} pool ${np.pool.slice(0, 12)}… @ block ${np.blockNumber}`);
  // Immediate safety pass (catches honeypots at birth), then a delayed recheck once GT has momentum.
  handleCandidate(np.pool, null, 'launch').catch((e) => console.error(e.message));
  setTimeout(() => handleCandidate(np.pool, null, 'launch-recheck').catch(() => {}), NEW_POOL_RECHECK_MS);
}

// ---- interactive Telegram: button presses -------------------------------

const MUTE_MS = 6 * 60 * 60_000;

// Token bot buttons: rc / mt / pb / pc / pcl + wallet manager (token group).
async function onTokenCallback(e: CallbackEvent) {
  if (await handleWalletCallback(tokenBot, 'token', e)) return;
  const [action, arg] = e.data.split('|');

  // ---- positions: paginated list + per-token detail, all editing ONE message ----
  const parts = e.data.split('|');
  const editTo = async (v: { text: string; keyboard: InlineKeyboard }) => { if (e.messageId) await tokenBot.editText(e.messageId, v.text, v.keyboard); };
  const showPage = async (pg: number) => editTo(await renderPositionsPage(pg));
  const showDetail = async (id: number, pg: number) => {
    const d = await renderPositionDetail(id, pg);
    if (d) await editTo(d); else await showPage(pg); // closed → back to the page
  };
  if (action === 'posp') { await tokenBot.answer(e.id); await showPage(Number(parts[1] ?? 0)); return; }
  if (action === 'pos') { await tokenBot.answer(e.id); await showDetail(Number(parts[1]), Number(parts[2] ?? 0)); return; }

  // ---- hide / unhide / delete (dashboard dismissal, not a real close) ----
  if (action === 'ph') {
    const id = Number(parts[1]); const pg = Number(parts[2] ?? 0);
    hidePaperTrade(id);
    await tokenBot.answer(e.id, 'hidden — still tracked if live');
    await showPage(pg);
    return;
  }
  if (action === 'phold') {
    const id = Number(parts[1]); const pg = Number(parts[2] ?? 0);
    markManaged(id);
    await tokenBot.answer(e.id, '🔒 held — auto-exit disabled, manual close only');
    await showDetail(id, pg);
    return;
  }
  if (action === 'punhold') {
    const id = Number(parts[1]); const pg = Number(parts[2] ?? 0);
    unmarkManaged(id);
    await tokenBot.answer(e.id, '🔓 auto-exit resumed');
    await showDetail(id, pg);
    return;
  }
  if (action === 'posh') { await tokenBot.answer(e.id); await editTo(await renderHiddenPositionsPage(Number(parts[1] ?? 0))); return; }
  if (action === 'puh') {
    const id = Number(parts[1]); const pg = Number(parts[2] ?? 0);
    unhidePaperTrade(id);
    await tokenBot.answer(e.id, 'unhidden');
    await editTo(await renderHiddenPositionsPage(pg));
    return;
  }
  if (action === 'pdel') {
    const id = Number(parts[1]); const pg = Number(parts[2] ?? 0); const from = parts[3] ?? 'p';
    const t = paperTradeById(id);
    await tokenBot.answer(e.id);
    if (!t) { await (from === 'h' ? editTo(await renderHiddenPositionsPage(pg)) : showPage(pg)); return; }
    const stillLive = t.is_live && BigInt(t.token_amount ?? '0') > 0n;
    const warn = stillLive
      ? `\n\n⚠️ this LIVE position may still hold real tokens in the wallet. Deleting only removes it from the dashboard/tracking — it will <b>not</b> sell or move anything, and the bot stops managing/exiting it.`
      : '';
    await editTo({
      text: `🗑 Delete <b>${sym(t.name)}</b> permanently?${warn}`,
      keyboard: [[
        { text: '✅ Confirm delete', callback_data: `pdelc|${id}|${pg}|${from}` },
        { text: '✖️ Cancel', callback_data: from === 'h' ? `posh|${pg}` : `pos|${id}|${pg}` },
      ]],
    });
    return;
  }
  if (action === 'pdelc') {
    const id = Number(parts[1]); const pg = Number(parts[2] ?? 0); const from = parts[3] ?? 'p';
    deletePaperTrade(id);
    await tokenBot.answer(e.id, 'deleted');
    await (from === 'h' ? editTo(await renderHiddenPositionsPage(pg)) : showPage(pg));
    return;
  }

  if (action === 'psl') {
    const id = Number(parts[1]); const pct = Number(parts[2] ?? 100); const pg = Number(parts[3] ?? 0);
    const t = paperTradeById(id);
    if (!t || t.status !== 'open') { await tokenBot.answer(e.id, 'already closed'); await showPage(pg); return; }
    const m = await onePool(t.pool as Address);
    if (!m || m.priceUsd <= 0) { await tokenBot.answer(e.id, 'no price data'); return; }
    // LIVE position → sell the real tokens on-chain FIRST; only book it once that succeeds.
    if (t.is_live) {
      const held = BigInt(t.token_amount ?? '0');
      const toSell = pct >= 100 ? held : (held * BigInt(pct)) / 100n;
      if (toSell <= 0n) { await tokenBot.answer(e.id, 'nothing to sell'); return; }
      await tokenBot.answer(e.id, 'selling on-chain…');
      const sr = await execSell(t.wallet, t.pool as Address, t.token as Address, !!t.is_v3, toSell);
      if (!sr.ok) {
        if (/holds 0/.test(sr.error ?? '')) { closePaperTrade(id, m.priceUsd); setTokenAmount(id, 0n); await tokenBot.send(`⚠️ ${t.name}: no tokens in wallet — position closed.`); await onPositionDrained(t.token, t.name); await showPage(pg); }
        else await tokenBot.send(`❌ sell failed for ${t.name}: ${sr.error}`);
        return;
      }
      setTokenAmount(id, held - toSell);
      const r = reducePaperTrade(id, pct / 100, m.priceUsd, /* byUser */ true);
      await tokenBot.send(`🔴 <b>LIVE SELL</b> ${t.name} · ${pct}%\n<code>${sr.txHash}</code>`);
      if (r.closed) await showPage(pg); else await showDetail(id, pg);
      return;
    }
    const r = reducePaperTrade(id, pct / 100, m.priceUsd);
    const sign = r.realizedUsd >= 0 ? '+' : '';
    await tokenBot.answer(e.id, r.closed ? `sold all · ${sign}$${r.realizedUsd.toFixed(2)}` : `sold ${pct}% · ${sign}$${r.realizedUsd.toFixed(2)}`);
    if (r.closed) await showPage(pg); else await showDetail(id, pg);
    return;
  }
  if (action === 'pbm') {
    const id = Number(parts[1]); const pg = Number(parts[2] ?? 0);
    const t = paperTradeById(id);
    if (!t || t.status !== 'open') { await tokenBot.answer(e.id, 'not open'); await showPage(pg); return; }
    const m = await onePool(t.pool as Address);
    if (!m || m.priceUsd <= 0) { await tokenBot.answer(e.id, 'no price data'); return; }
    // LIVE → buy more on-chain and add the real tokens to the position.
    if (t.is_live) {
      await tokenBot.answer(e.id, 'buying on-chain…');
      const br = await execBuy(t.wallet, t.pool as Address, t.token as Address, !!t.is_v3, parseEther(String(buySizeEth())));
      if (!br.ok || !br.tokensOut) { await tokenBot.send(`❌ buy failed for ${t.name}: ${br.error}`); return; }
      setTokenAmount(id, BigInt(t.token_amount ?? '0') + br.tokensOut);
      const ethPrice = m.priceNative > 0 ? m.priceUsd / m.priceNative : 0;
      addToPaperTrade(id, ethPrice > 0 ? buySizeEth() * ethPrice : buySizeEth(), m.priceUsd);
      await tokenBot.send(`🟢 <b>LIVE BUY +${buySizeEth()} ETH</b> ${t.name}\n<code>${br.txHash}</code>`);
      await showDetail(id, pg);
      return;
    }
    const r = addToPaperTrade(id, buySizeUsd(), m.priceUsd);
    await tokenBot.answer(e.id, r.ok ? `bought +$${buySizeUsd()} · avg $${r.avgEntry.toPrecision(4)}` : 'buy failed');
    await showDetail(id, pg);
    return;
  }

  const addr = (arg ?? '') as Address;
  if (!action || !isAddress(addr)) { await tokenBot.answer(e.id, 'bad action'); return; }
  const key = addr.toLowerCase();

  switch (action) {
    case 'mt': {
      muted.set(key, Date.now() + MUTE_MS);
      await tokenBot.answer(e.id, '🔕 muted 6h');
      break;
    }
    case 'rc': {
      await tokenBot.answer(e.id, 're-checking…');
      const m = await onePool(addr);
      const r = await evaluate(addr, { liquidityUsd: m?.liqUsd, volume24Usd: m?.vol24Usd });
      const verdict = r.skipped ? `skipped: ${r.skipped}` : r.passed ? `✅ safety ${r.score}/100` : `⛔ ${r.hardFail}`;
      await tokenBot.send(`🔄 <b>Re-check</b> ${m?.name ?? key.slice(0, 10)}\n${verdict}\nsim recovery ${r.sim.recoveryPct.toFixed(1)}%`, tokenKeyboard(addr));
      break;
    }
    case 'pb': {
      await tokenBot.answer(e.id, 'opening paper buy…');
      const m = await onePool(addr);
      if (!m || m.priceUsd <= 0) { await tokenBot.send('📝 paper buy failed: no price data'); break; }
      const r = await evaluate(addr, { liquidityUsd: m.liqUsd, volume24Usd: m.vol24Usd });
      const tid = openPaperTrade({ tier: 'manual-tg', pool: addr, token: r.token, name: m.name, entryPrice: m.priceUsd, sizeUsd: buySizeUsd() });
      markManaged(tid);
      await tokenBot.send(`📝 <b>Paper buy</b> ${m.name} @ $${m.priceUsd.toPrecision(4)} · size $${buySizeUsd()}`, tokenKeyboard(addr));
      break;
    }
    case 'lbv': { // live buy — user picked this specific version from a sibling comparison
      await tokenBot.answer(e.id, 'buying live…');
      if (getMode() !== 'live') { await tokenBot.send('⚠️ mode is paper — /set mode live first, or use Paper Buy.'); break; }
      if (!executorReady()) { await tokenBot.send('⚠️ live executor not configured.'); break; }
      const m = await onePool(addr);
      if (!m || m.priceUsd <= 0) { await tokenBot.send('🟢 live buy failed: no price data'); break; }
      const safety = await evaluate(addr, { liquidityUsd: m.liqUsd, volume24Usd: m.vol24Usd });
      if (!safety.passed || !safety.info) { await tokenBot.send(`🟢 live buy failed: ${safety.hardFail ?? 'no longer passes safety'}`); break; }
      const ethWei = parseEther(String(buySizeEth()));
      const br = await execBuy('main', addr, safety.token, safety.info.isV3, ethWei);
      if (!br.ok || !br.tokensOut) { await tokenBot.send(`🟢 live buy failed: ${br.error}`); break; }
      const ethPrice = m.priceNative > 0 ? m.priceUsd / m.priceNative : 0;
      const sizeUsd = ethPrice > 0 ? buySizeEth() * ethPrice : buySizeEth();
      openLivePosition({ tier: 'manual-tg', pool: addr, token: safety.token, name: m.name, entryPrice: m.priceUsd, sizeUsd, tokenAmount: br.tokensOut, wallet: 'main', isV3: safety.info.isV3 });
      startTrackingRun({ pool: addr, token: safety.token, name: m.name, tier: 'manual-tg', source: 'sibling-pick', safetyScore: safety.score, alertPrice: m.priceUsd });
      await tokenBot.send(`🟢 <b>LIVE BUY</b> ${m.name} · ${buySizeEth()} ETH\n<code>${br.txHash}</code>`, tokenKeyboard(addr));
      console.log(`  🟢 LIVE BUY (manual pick) ${m.name} ${buySizeEth()} ETH · tx ${br.txHash}`);
      break;
    }
    case 'pc': {
      await tokenBot.answer(e.id, 'closing…');
      const open = openPaperTrades().filter((t: any) => t.pool.toLowerCase() === key);
      if (!open.length) { await tokenBot.send('📕 no open paper trade for that pool'); break; }
      const m = await onePool(addr);
      if (!m || m.priceUsd <= 0) { await tokenBot.send('📕 close failed: no price data'); break; }
      // LIVE positions must actually be sold on-chain FIRST — this button was previously just
      // marking the DB closed without ever sending a real sell, so "Closed" showed up even
      // though the tokens never left the wallet. Mirror psl's live-aware logic exactly.
      let closedCount = 0;
      for (const t of open) {
        if (t.is_live) {
          const held = BigInt(t.token_amount ?? '0');
          if (held <= 0n) { closePaperTrade(t.id, m.priceUsd); closedCount++; continue; }
          const sr = await execSell(t.wallet, t.pool as Address, t.token as Address, !!t.is_v3, held);
          if (!sr.ok) {
            if (/holds 0/.test(sr.error ?? '')) {
              closePaperTrade(t.id, m.priceUsd); setTokenAmount(t.id, 0n);
              await tokenBot.send(`⚠️ ${t.name}: no tokens in wallet — position closed.`);
              await onPositionDrained(t.token, t.name);
            } else {
              await tokenBot.send(`❌ close failed for ${t.name}: ${sr.error}`);
            }
            continue; // do NOT close the DB record — nothing was actually sold
          }
          setTokenAmount(t.id, 0n);
          closePaperTrade(t.id, m.priceUsd);
          closedCount++;
          await tokenBot.send(`🔴 <b>LIVE SELL</b> ${t.name} · manual close\n<code>${sr.txHash}</code>`);
        } else {
          closePaperTrade(t.id, m.priceUsd);
          closedCount++;
        }
      }
      if (closedCount > 0) {
        const pnl = ((m.priceUsd - open[0].entry_price) / open[0].entry_price) * 100;
        await tokenBot.send(`📕 <b>Closed</b> ${closedCount}/${open.length} paper trade(s) in ${m.name} · pnl ${pnl >= 0 ? '+' : ''}${pnl.toFixed(1)}%`);
      }
      break;
    }
    default:
      await tokenBot.answer(e.id);
  }
}

const NFT_ACTIONS = new Set(['m0', 'm1', 'm2', 'm3', 'mx', 'nrc', 'nmt']);

/** Single-bot mode: route each callback to the token or NFT handler by its action prefix. */
async function routeCallback(e: CallbackEvent) {
  const action = e.data.split('|')[0] ?? '';
  return NFT_ACTIONS.has(action) ? onNftCallback(e) : onTokenCallback(e);
}

const AUTOMINT_PER_PAGE = 4;

/** One page of auto-minted collections (CA + floor + top offer), paginated like /positions. */
async function renderAutomintPage(page: number): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const g = autoMintCfg();
  const all = recentAutominted(100);
  const hiddenCount = hiddenAutominted(500).length;
  const trashCount = deletedAutominted(500).length;
  const manageRow: InlineButton[] = [];
  if (hiddenCount > 0) manageRow.push({ text: `🙈 Hidden (${hiddenCount})`, callback_data: 'amph|0' });
  if (trashCount > 0) manageRow.push({ text: `🗑 Trash (${trashCount})`, callback_data: 'amdt|0' });
  const bulkRow: InlineKeyboard = all.length
    ? [[{ text: '☑️ Select to hide', callback_data: 'amsel|hide|0' }, { text: '☑️ Select to delete', callback_data: 'amsel|del|0' }]]
    : [];
  const capTxt = g.dailyMax > 0 ? `/${g.dailyMax}` : ' (no cap)';
  const statusLine = `🤖 <b>Auto-mint</b> ${g.enabled ? '🟢 ON' : '⚪ OFF'} · today ${automintedSince(Date.now() - 24 * 3600_000)}${capTxt}`;
  if (!all.length) {
    return { text: `${statusLine}\n\n<b>auto-minted:</b> (none yet)\ntoggle: <code>/set automint_enabled on</code>`, keyboard: [[{ text: '↻ Refresh', callback_data: 'amp|0' }], ...(manageRow.length ? [manageRow] : [])] };
  }
  const totalPages = Math.ceil(all.length / AUTOMINT_PER_PAGE);
  const p = Math.max(0, Math.min(page, totalPages - 1));
  const slice = all.slice(p * AUTOMINT_PER_PAGE, p * AUTOMINT_PER_PAGE + AUTOMINT_PER_PAGE);
  const os = await Promise.all(slice.map((r: any) => getOpenSeaData(r.contract as Address).catch(() => null)));

  const blocks: string[] = [];
  const linkBtns: InlineButton[] = [];
  for (let i = 0; i < slice.length; i++) {
    const r = slice[i]; const d = os[i];
    const floor = d?.floorEth != null ? `${d.floorEth} ETH` : 'n/a';
    const offer = d?.topOfferEth != null ? `${d.topOfferEth.toFixed(5)} ETH` : 'n/a';
    blocks.push(`🖼️ <b>${r.name}</b> · ${r.qty}×${r.wallets}w\n<code>${r.contract}</code>\nfloor <b>${floor}</b> · top offer <b>${offer}</b>`);
    // Tap = manage this NFT on the wallets that hold it (holdings, accept offer, list) — not OpenSea.
    linkBtns.push({ text: `📂 ${String(r.name).slice(0, 12)}`, callback_data: `nftmg|${r.contract}` });
  }
  const text = [`${statusLine} · ${all.length} collections · pg ${p + 1}/${totalPages}`, '', blocks.join('\n\n')].join('\n');

  const kb: InlineKeyboard = [];
  for (let i = 0; i < linkBtns.length; i += 2) kb.push(linkBtns.slice(i, i + 2));
  const nav: InlineButton[] = [];
  if (p > 0) nav.push({ text: '← Prev', callback_data: `amp|${p - 1}` });
  nav.push({ text: `↻ ${p + 1}/${totalPages}`, callback_data: `amp|${p}` });
  if (p < totalPages - 1) nav.push({ text: 'Next →', callback_data: `amp|${p + 1}` });
  kb.push(nav);
  if (listWallets('nft').length > 1) kb.push([{ text: '📦 Gather NFTs → 1 wallet', callback_data: 'wgn' }]);
  kb.push(...bulkRow);
  if (manageRow.length) kb.push(manageRow);
  return { text, keyboard: kb };
}

/** Hidden collections — dismissed from the auto-mint dashboard. */
async function renderHiddenAutomintPage(page: number): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const hidden = hiddenAutominted(200);
  if (!hidden.length) return { text: '🙈 <b>Hidden collections</b>\n\nnone.', keyboard: [[{ text: '⬅ Back', callback_data: 'amp|0' }]] };
  const totalPages = Math.ceil(hidden.length / AUTOMINT_PER_PAGE);
  const p = Math.max(0, Math.min(page, totalPages - 1));
  const slice = hidden.slice(p * AUTOMINT_PER_PAGE, p * AUTOMINT_PER_PAGE + AUTOMINT_PER_PAGE);

  const blocks = slice.map((r: any) => `🖼️ <b>${r.name}</b>\n<code>${r.contract}</code>`);
  const rows: InlineKeyboard = slice.map((r: any) => [{ text: `👁 Unhide ${String(r.name).slice(0, 14)}`, callback_data: `amuh|${r.contract}|${p}` }]);
  const text = [`🙈 <b>Hidden collections</b> · ${hidden.length} · pg ${p + 1}/${totalPages}`, '', blocks.join('\n\n')].join('\n');

  const nav: InlineButton[] = [];
  if (p > 0) nav.push({ text: '← Prev', callback_data: `amph|${p - 1}` });
  nav.push({ text: `↻ ${p + 1}/${totalPages}`, callback_data: `amph|${p}` });
  if (p < totalPages - 1) nav.push({ text: 'Next →', callback_data: `amph|${p + 1}` });
  rows.push(nav);
  rows.push([{ text: '⬅ Back', callback_data: 'amp|0' }]);
  return { text, keyboard: rows };
}

/** Trash — soft-deleted collections. Nothing here is ever gone; Restore brings it back. */
async function renderTrashAutomintPage(page: number): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const trashed = deletedAutominted(200);
  if (!trashed.length) return { text: '🗑 <b>Trash</b>\n\nempty.', keyboard: [[{ text: '⬅ Back', callback_data: 'amp|0' }]] };
  const totalPages = Math.ceil(trashed.length / AUTOMINT_PER_PAGE);
  const p = Math.max(0, Math.min(page, totalPages - 1));
  const slice = trashed.slice(p * AUTOMINT_PER_PAGE, p * AUTOMINT_PER_PAGE + AUTOMINT_PER_PAGE);

  const blocks = slice.map((r: any) => `🖼️ <b>${r.name}</b>\n<code>${r.contract}</code>\ndeleted ${((Date.now() - r.deleted_ts) / 3600_000).toFixed(1)}h ago`);
  const rows: InlineKeyboard = slice.map((r: any) => [{ text: `♻️ Restore ${String(r.name).slice(0, 14)}`, callback_data: `amrs|${r.contract}|${p}` }]);
  const text = [`🗑 <b>Trash</b> · ${trashed.length} · pg ${p + 1}/${totalPages}`, '', blocks.join('\n\n')].join('\n');

  const nav: InlineButton[] = [];
  if (p > 0) nav.push({ text: '← Prev', callback_data: `amdt|${p - 1}` });
  nav.push({ text: `↻ ${p + 1}/${totalPages}`, callback_data: `amdt|${p}` });
  if (p < totalPages - 1) nav.push({ text: 'Next →', callback_data: `amdt|${p + 1}` });
  rows.push(nav);
  rows.push([{ text: '⬅ Back', callback_data: 'amp|0' }]);
  return { text, keyboard: rows };
}

// ---- bulk select (hide-many / delete-many in one pass) --------------------
interface BulkSelectSession { mode: 'hide' | 'del'; selected: Set<string>; }
const bulkSelectSessions = new Map<number, BulkSelectSession>();

/** The bulk-select picker: same active list as the main dashboard, each row a checkbox toggle. */
async function renderBulkSelectPage(chatId: number, page: number): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const session = bulkSelectSessions.get(chatId);
  if (!session) return renderAutomintPage(0);
  const all = recentAutominted(200);
  if (!all.length) { bulkSelectSessions.delete(chatId); return renderAutomintPage(0); }

  const totalPages = Math.ceil(all.length / AUTOMINT_PER_PAGE);
  const p = Math.max(0, Math.min(page, totalPages - 1));
  const slice = all.slice(p * AUTOMINT_PER_PAGE, p * AUTOMINT_PER_PAGE + AUTOMINT_PER_PAGE);

  const verb = session.mode === 'hide' ? 'Hide' : 'Delete';
  const rows: InlineKeyboard = slice.map((r: any) => {
    const on = session.selected.has(r.contract.toLowerCase());
    return [{ text: `${on ? '☑️' : '☐'} ${String(r.name).slice(0, 24)}`, callback_data: `amtog|${r.contract}|${p}` }];
  });
  const text = [
    `☑️ <b>Select collections to ${verb.toLowerCase()}</b> · pg ${p + 1}/${totalPages}`,
    `${session.selected.size} selected`,
    '',
    'tap to toggle · selection persists across pages',
  ].join('\n');

  const nav: InlineButton[] = [];
  if (p > 0) nav.push({ text: '← Prev', callback_data: `amselp|${p - 1}` });
  nav.push({ text: `↻ ${p + 1}/${totalPages}`, callback_data: `amselp|${p}` });
  if (p < totalPages - 1) nav.push({ text: 'Next →', callback_data: `amselp|${p + 1}` });
  rows.push(nav);
  rows.push([{ text: `✅ ${verb} selected (${session.selected.size})`, callback_data: `amapply|${p}` }, { text: '✖️ Cancel', callback_data: 'amselc' }]);
  return { text, keyboard: rows };
}

// chat -> contract awaiting a typed list price (from the manage panel's "List all" button).
const pendingNftListPrice = new Map<number, Address>();

/** Manage one NFT collection on the wallets that hold it: holdings, market, accept-offer, list. */
async function renderNftManage(contract: Address): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const nftWallets = listWallets('nft').map((w) => ({ label: w.label, address: w.address as Address }));
  const [d, holdings] = await Promise.all([
    getOpenSeaData(contract).catch(() => null),
    collectionHoldings(contract, nftWallets),
  ]);
  const total = holdings.reduce((s, h) => s + h.tokenIds.length, 0);
  const rec = recentAutominted(300, /* includeHidden */ true, /* includeDeleted */ true).find((r: any) => r.contract.toLowerCase() === contract.toLowerCase());
  const name = rec?.name ?? contract.slice(0, 10);
  const floor = d?.floorEth != null ? `${d.floorEth} ETH` : 'n/a';
  const offer = d?.topOfferEth != null ? `${d.topOfferEth.toFixed(5)} ETH` : 'none';
  const lines = [
    `📂 <b>${name}</b>`,
    `<code>${contract}</code>`,
    ``,
    `you hold <b>${total}</b> across ${holdings.length} wallet(s):`,
    ...(holdings.length ? holdings.map((h) => `  • ${h.label}: ${h.tokenIds.length}`) : ['  (none in your mint wallets)']),
    ``,
    `floor <b>${floor}</b> · top offer <b>${offer}</b>`,
  ];
  const kb: InlineKeyboard = [];
  if (total > 0 && d?.topOfferEth != null) kb.push([{ text: `✅ Accept top offer (${d.topOfferEth.toFixed(4)} ETH ea)`, callback_data: `nfacc|${contract}` }]);
  if (total > 0) kb.push([{ text: '🏷 List all for sale', callback_data: `nflist|${contract}` }]);
  if (holdings.length > 1) kb.push([{ text: '📦 Gather this collection → 1 wallet', callback_data: `wgc|${contract}` }]);
  // Hide/Delete are bulk-only now (☑️ Select to hide/delete on the main dashboard) — not here.
  kb.push([{ text: '🔍 OpenSea', url: `https://opensea.io/assets/robinhood/${contract}` }, { text: '⬅ Back', callback_data: 'amp|0' }]);
  return { text: lines.join('\n'), keyboard: kb };
}

/** Accept-offer flow: nfacc = show best offer + confirm, nfaccok = execute (sell 1 into the bid). */
async function handleAcceptOffer(e: CallbackEvent) {
  const [act, caRaw] = e.data.split('|');
  const ca = (caRaw ?? '') as Address;
  if (!isAddress(ca)) { await nftBot.answer(e.id, 'bad action'); return; }

  if (act === 'nfacc') {
    await nftBot.answer(e.id, 'reading offer…');
    const d = await getOpenSeaData(ca).catch(() => null);
    if (!d || d.topOfferEth == null) {
      if (e.messageId) await nftBot.editText(e.messageId, 'no active offer to accept for this collection.', [[{ text: '⬅ Back', callback_data: `nftmg|${ca}` }]]);
      return;
    }
    if (e.messageId) await nftBot.editText(e.messageId,
      `✅ <b>Accept top offer</b>\n≈ ${d.topOfferEth.toFixed(5)} WETH per NFT (minus OpenSea fee).\nSells <b>one</b> of your NFTs into the best bid; approves Seaport first (one-time gas).\n\nConfirm?`,
      [[{ text: '✅ CONFIRM SELL', callback_data: `nfaccok|${ca}` }, { text: '✖️ Cancel', callback_data: `nftmg|${ca}` }]]);
    return;
  }

  // nfaccok — execute against the first wallet that still holds the collection.
  await nftBot.answer(e.id, 'accepting…');
  let label: string | null = null;
  for (const w of listWallets('nft')) {
    if ((await nftTokenList(w.address, ca).catch(() => [])).length > 0) { label = w.label; break; }
  }
  if (!label) { await nftBot.send('you no longer hold any of this collection.'); return; }
  if (e.messageId) await nftBot.editText(e.messageId, '✅ accepting offer… (approve + fulfill on-chain, give it a moment)');
  const r = await acceptBestOffer(label, ca);
  if (r.ok) await nftBot.send(`✅ <b>Sold 1 into the top offer</b>${r.offerEth ? ` · ~${r.offerEth.toFixed(5)} WETH` : ''}\nfrom ${label}\n<code>${r.txHash}</code>\n\ntap Accept again to sell more into the same offer.`);
  else await nftBot.send(`❌ accept failed: ${r.error}`);
}

/** NFT bot commands: /nfts browses ALL active mints (auto-alerts stay gated to strong/watch). */
async function onNftCommand(e: CommandEvent) {
  if (e.command === 'nfts') {
    await nftBot.send('🔎 scanning all active mints…');
    const active = await discoverActiveMints(1000);
    let shown = 0;
    for (const a of active.slice(0, 10)) {
      const s = await evaluateMint(a.contract).catch(() => null);
      if (!s) continue;
      // Show everything, with its verdict — you decide. Mint button lets you act regardless.
      await nftBot.send(formatNftAlert(s), nftAlertKeyboard(a.contract));
      shown++;
    }
    if (!shown) await nftBot.send('no active mints found right now.');
    else await nftBot.send(`👆 ${shown} active mints. 🔴AVOID/🟠WEAK = bundled/low demand — mint at your own risk.`);
  } else if (e.command === 'wallets') {
    const v = await renderWalletList('nft', 0); // NFT bot manages the mint wallets
    await nftBot.send(v.text, v.keyboard);
  } else if (e.command === 'list') {
    const [ca, priceStr] = e.args;
    if (!ca || !isAddress(ca) || !priceStr || isNaN(Number(priceStr)) || Number(priceStr) <= 0) {
      await nftBot.send('usage: <code>/list &lt;contract&gt; &lt;price ETH&gt;</code>\ne.g. <code>/list 0xabc… 0.01</code> — lists all your NFTs of that collection on OpenSea.');
      return;
    }
    const price = Number(priceStr);
    let total = 0;
    for (const w of listWallets('nft')) total += (await nftTokenList(w.address, ca).catch(() => [])).length;
    if (!total) { await nftBot.send('no mint wallets hold that collection.'); return; }
    await nftBot.send(
      `🏷 List <b>${total}</b> NFT(s) at <b>${price} ETH</b> each on OpenSea?\nyou receive ~${(price * 0.99).toFixed(4)} ETH each (1% OpenSea fee)\nfirst listing per wallet approves Seaport (one gas tx).`,
      [[{ text: '✅ CONFIRM LIST', callback_data: `lstok|${ca}|${price}` }, { text: '✖️ Cancel', callback_data: 'lstx' }]],
    );
  } else if (e.command === 'automint') {
    const v = await renderAutomintPage(0);
    await nftBot.send(v.text, v.keyboard);
  } else if (e.command === 'export') {
    const label = e.args[0];
    if (!label) { await nftBot.send('usage: /export &lt;wallet-label&gt;'); return; }
    await startExport(nftBot, e.chatId, label);
  } else if (e.command === 'cancel') {
    cancelExport(e.chatId);
    await nftBot.send('export cancelled.');
  } else {
    await nftBot.send('NFT bot — /nfts browse · /wallets manage · /automint status.\n\n💡 paste a contract address here to mint it directly.');
  }
}

/** NFT bot plain messages: export password first, then wallet typed-input, else a pasted CA. */
async function onNftMessage(e: MessageEvent) {
  if (await handleExportMessage(nftBot, e)) return;
  if (await handleWalletMessage(nftBot, 'nft', e)) return; // mid wallet flow → consume there
  const txt = e.text.trim();

  // Awaiting a list price from the manage panel's "List all" button?
  const pendCa = pendingNftListPrice.get(e.chatId);
  if (pendCa) {
    pendingNftListPrice.delete(e.chatId);
    const price = Number(txt);
    if (!(price > 0)) { await nftBot.send('bad price — send a number like 0.01'); return; }
    let total = 0;
    for (const w of listWallets('nft')) total += (await nftTokenList(w.address, pendCa).catch(() => [])).length;
    if (!total) { await nftBot.send('no mint wallets hold that collection.'); return; }
    await nftBot.send(
      `🏷 List <b>${total}</b> NFT(s) at <b>${price} ETH</b> each on OpenSea?\nyou receive ~${(price * 0.99).toFixed(4)} ETH each (1% fee)\nfirst listing per wallet approves Seaport (one gas tx).`,
      [[{ text: '✅ CONFIRM LIST', callback_data: `lstok|${pendCa}|${price}` }, { text: '✖️ Cancel', callback_data: 'lstx' }]],
    );
    return;
  }

  if (isAddress(txt)) await startMintFromCa(txt as Address);
}

// ---- positions view (one message, master/detail) ------------------------

const fmtUsd = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`);
const px = (p: number) => (p >= 1 ? p.toFixed(4) : p.toPrecision(4));
const signUsd = (n: number) => (n >= 0 ? `+$${n.toFixed(2)}` : `−$${Math.abs(n).toFixed(2)}`);
const sym = (name: string) => (name || '').split('/')[0]!.trim(); // "FOX / WETH 1%" -> "FOX"

const PER_PAGE = 4;

/** One page of positions (4), each with full details + a select button, plus page nav. */
async function renderPositionsPage(page: number): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const open = visibleOpenPaperTrades();
  const hiddenCount = hiddenOpenPaperTrades().length;
  const hiddenBtn: InlineKeyboard = hiddenCount > 0 ? [[{ text: `🙈 Hidden (${hiddenCount})`, callback_data: 'posh|0' }]] : [];
  if (!open.length) return { text: '📊 <b>Positions</b>\n\nno open positions.', keyboard: [[{ text: '↻ Refresh', callback_data: 'posp|0' }], ...hiddenBtn] };

  const totalPages = Math.ceil(open.length / PER_PAGE);
  const p = Math.max(0, Math.min(page, totalPages - 1));
  const slice = open.slice(p * PER_PAGE, p * PER_PAGE + PER_PAGE);
  const markets = await Promise.all(slice.map((t: any) => onePool(t.pool as Address).catch(() => null)));
  const totalBought = open.reduce((s: number, t: any) => s + t.size_usd, 0);

  const blocks: string[] = [];
  const selectBtns: InlineButton[] = [];
  for (let i = 0; i < slice.length; i++) {
    const t = slice[i]; const m = markets[i];
    const cur = m && m.priceUsd > 0 ? m.priceUsd : null;
    const value = cur != null ? t.size_usd * (cur / t.entry_price) : null;
    const pnl = cur != null ? (cur / t.entry_price - 1) * 100 : null;
    const pnlUsd = value != null ? value - t.size_usd : null;
    const dot = pnl == null ? '⚪' : pnl >= 0 ? '🟢' : '🔴';
    const liveTag = t.is_live ? '🔴 LIVE' : '📝 paper';
    blocks.push([
      `${dot} <b>${sym(t.name)}</b> · ${liveTag} · ${pnl != null ? `${pnl >= 0 ? '+' : ''}${pnl.toFixed(1)}%` : 'n/a'}${value != null ? ` · $${value.toFixed(0)}` : ''}`,
      `<code>${t.token}</code>`,
      `entry $${px(t.entry_price)}${cur != null ? ` · now $${px(cur)}` : ''}${m?.mcapUsd ? ` · MC ${fmtUsd(m.mcapUsd)}` : ''}`,
      `bought $${Number(t.size_usd).toFixed(0)}${value != null ? ` → $${value.toFixed(0)} (${signUsd(pnlUsd!)})` : ''}${t.realized_usd ? ` · realized $${t.realized_usd.toFixed(2)}` : ''}`,
    ].join('\n'));
    selectBtns.push({ text: `${dot} ${sym(t.name)}`, callback_data: `pos|${t.id}|${p}` });
  }

  const text = [
    `📊 <b>Positions</b> · ${open.length} open · $${totalBought.toFixed(0)} in · pg ${p + 1}/${totalPages}`,
    '',
    blocks.join('\n\n'),
    '',
    '👇 select a token to manage',
  ].join('\n');

  const kb: InlineKeyboard = [];
  for (let i = 0; i < selectBtns.length; i += 2) kb.push(selectBtns.slice(i, i + 2));
  const nav: InlineButton[] = [];
  if (p > 0) nav.push({ text: '← Prev', callback_data: `posp|${p - 1}` });
  nav.push({ text: `↻ ${p + 1}/${totalPages}`, callback_data: `posp|${p}` });
  if (p < totalPages - 1) nav.push({ text: 'Next →', callback_data: `posp|${p + 1}` });
  kb.push(nav);
  kb.push(...hiddenBtn);
  return { text, keyboard: kb };
}

/** Hidden positions — dismissed from the main dashboard but still tracked/managed. */
async function renderHiddenPositionsPage(page: number): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const hidden = hiddenOpenPaperTrades();
  if (!hidden.length) return { text: '🙈 <b>Hidden positions</b>\n\nnone.', keyboard: [[{ text: '⬅ Back', callback_data: 'posp|0' }]] };
  const totalPages = Math.ceil(hidden.length / PER_PAGE);
  const p = Math.max(0, Math.min(page, totalPages - 1));
  const slice = hidden.slice(p * PER_PAGE, p * PER_PAGE + PER_PAGE);

  const blocks = slice.map((t: any) => `<b>${sym(t.name)}</b> · ${t.tier}\n<code>${t.token}</code>\nentry $${px(t.entry_price)} · bought $${Number(t.size_usd).toFixed(0)}`);
  const rows: InlineKeyboard = slice.map((t: any) => [
    { text: `👁 Unhide ${sym(t.name)}`, callback_data: `puh|${t.id}|${p}` },
    { text: '🗑 Delete', callback_data: `pdel|${t.id}|${p}|h` },
  ]);
  const text = [`🙈 <b>Hidden positions</b> · ${hidden.length} · pg ${p + 1}/${totalPages}`, '', blocks.join('\n\n')].join('\n');

  const nav: InlineButton[] = [];
  if (p > 0) nav.push({ text: '← Prev', callback_data: `posh|${p - 1}` });
  nav.push({ text: `↻ ${p + 1}/${totalPages}`, callback_data: `posh|${p}` });
  if (p < totalPages - 1) nav.push({ text: 'Next →', callback_data: `posh|${p + 1}` });
  rows.push(nav);
  rows.push([{ text: '⬅ Back to positions', callback_data: 'posp|0' }]);
  return { text, keyboard: rows };
}

/** The detail/sell menu for one position. `page` is remembered so Back returns to it. */
async function renderPositionDetail(id: number, page: number): Promise<{ text: string; keyboard: InlineKeyboard } | null> {
  const t = paperTradeById(id);
  if (!t || t.status !== 'open') return null;
  const m = await onePool(t.pool as Address).catch(() => null);
  const cur = m && m.priceUsd > 0 ? m.priceUsd : null;
  const value = cur != null ? t.size_usd * (cur / t.entry_price) : null;
  const pnl = cur != null ? (cur / t.entry_price - 1) * 100 : null;
  const pnlUsd = value != null ? value - t.size_usd : null;
  const dot = pnl == null ? '⚪' : pnl >= 0 ? '🟢' : '🔴';
  const text = [
    `${dot} <b>${sym(t.name)}</b> · ${t.tier} · <i>${t.is_live ? '🔴 LIVE' : '📝 paper'}</i>`,
    `<code>${t.token}</code>`,
    ``,
    `price ${cur != null ? '$' + px(cur) : 'n/a'}${m?.mcapUsd ? ` · MC ${fmtUsd(m.mcapUsd)}` : ''}`,
    `avg entry $${px(t.entry_price)}`,
    `bought $${Number(t.size_usd).toFixed(2)}${value != null ? ` → value $${value.toFixed(2)}` : ''}`,
    pnl != null ? `PnL <b>${pnl >= 0 ? '+' : ''}${pnl.toFixed(1)}%</b> (${signUsd(pnlUsd!)})` : 'PnL n/a',
    `${t.realized_usd ? `realized $${t.realized_usd.toFixed(2)} · ` : ''}${((Date.now() - t.ts) / 60000).toFixed(0)}min old`,
    t.managed ? `🔒 <b>held</b> — auto-exit (ladder/trail-stop/kill-switch) is OFF, manual close only` : '',
  ].filter(Boolean).join('\n');
  const kb: InlineKeyboard = [
    [{ text: 'Sell 25%', callback_data: `psl|${id}|25|${page}` }, { text: 'Sell 50%', callback_data: `psl|${id}|50|${page}` }, { text: 'Sell 100%', callback_data: `psl|${id}|100|${page}` }],
    [{ text: `➕ Buy +$${buySizeUsd()}`, callback_data: `pbm|${id}|${page}` }, { text: '📈 Chart', url: CHART_URL(t.pool) }],
    t.managed
      ? [{ text: '🔓 Resume auto-exit', callback_data: `punhold|${id}|${page}` }]
      : [{ text: '🔒 Hold (disable auto-exit)', callback_data: `phold|${id}|${page}` }],
    [{ text: '🙈 Hide', callback_data: `ph|${id}|${page}` }, { text: '🗑 Delete', callback_data: `pdel|${id}|${page}|p` }],
    [{ text: '⬅ Back', callback_data: `posp|${page}` }],
  ];
  return { text, keyboard: kb };
}

// NFT bot buttons: mint flow (m0..m3/mx) + nft re-check/mute + wallet manager (nft group).
async function onNftCallback(e: CallbackEvent) {
  if (await handleMintCallback(e.id, e.data, e.messageId)) return;
  if (await handleWalletCallback(nftBot, 'nft', e)) return;

  // Auto-mint list pagination (edit the one message in place).
  if (e.data.startsWith('amp|')) {
    await nftBot.answer(e.id);
    const pg = Number(e.data.split('|')[1] ?? 0);
    const v = await renderAutomintPage(pg);
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }

  // Hidden collections list (dismissed from the dashboard, not deleted).
  if (e.data.startsWith('amph|')) {
    await nftBot.answer(e.id);
    const pg = Number(e.data.split('|')[1] ?? 0);
    const v = await renderHiddenAutomintPage(pg);
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }
  if (e.data.startsWith('amuh|')) { // unhide
    await nftBot.answer(e.id, 'unhidden');
    const [, ca, pgStr] = e.data.split('|');
    unhideAutominted(ca as string);
    const v = await renderHiddenAutomintPage(Number(pgStr ?? 0));
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }

  // Trash (soft-deleted) list + restore.
  if (e.data.startsWith('amdt|')) {
    await nftBot.answer(e.id);
    const pg = Number(e.data.split('|')[1] ?? 0);
    const v = await renderTrashAutomintPage(pg);
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }
  if (e.data.startsWith('amrs|')) { // restore from trash
    await nftBot.answer(e.id, 'restored');
    const [, ca, pgStr] = e.data.split('|');
    restoreAutominted(ca as string);
    const v = await renderTrashAutomintPage(Number(pgStr ?? 0));
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }

  // Bulk select: hide-many / delete-many in one pass, standalone from the manage panel.
  if (e.data.startsWith('amsel|')) { // enter selection mode
    await nftBot.answer(e.id);
    const [, mode, pgStr] = e.data.split('|');
    bulkSelectSessions.set(e.chatId ?? 0, { mode: mode as 'hide' | 'del', selected: new Set() });
    const v = await renderBulkSelectPage(e.chatId ?? 0, Number(pgStr ?? 0));
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }
  if (e.data.startsWith('amselp|')) { // repaginate while keeping the selection
    await nftBot.answer(e.id);
    const v = await renderBulkSelectPage(e.chatId ?? 0, Number(e.data.split('|')[1] ?? 0));
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }
  if (e.data.startsWith('amtog|')) { // toggle one collection's selection
    const [, ca, pgStr] = e.data.split('|');
    const session = bulkSelectSessions.get(e.chatId ?? 0);
    if (!session) { await nftBot.answer(e.id, 'selection expired'); return; }
    const key = (ca as string).toLowerCase();
    if (session.selected.has(key)) session.selected.delete(key); else session.selected.add(key);
    await nftBot.answer(e.id);
    const v = await renderBulkSelectPage(e.chatId ?? 0, Number(pgStr ?? 0));
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }
  if (e.data.startsWith('amselc')) { // cancel selection
    bulkSelectSessions.delete(e.chatId ?? 0);
    await nftBot.answer(e.id, 'cancelled');
    const v = await renderAutomintPage(0);
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }
  if (e.data.startsWith('amapply|')) { // execute the bulk hide/delete
    const session = bulkSelectSessions.get(e.chatId ?? 0);
    bulkSelectSessions.delete(e.chatId ?? 0);
    if (!session || session.selected.size === 0) { await nftBot.answer(e.id, 'nothing selected'); const v = await renderAutomintPage(0); if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard); return; }
    await nftBot.answer(e.id, session.mode === 'hide' ? 'hiding…' : 'deleting…');
    for (const contract of session.selected) {
      if (session.mode === 'hide') hideAutominted(contract); else softDeleteAutominted(contract);
    }
    const verb = session.mode === 'hide' ? 'Hidden' : 'Moved to trash (♻️ restorable)';
    await nftBot.send(`✅ <b>${verb}</b> ${session.selected.size} collection(s).`);
    const v = await renderAutomintPage(0);
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }

  // Listing flow (lstok = confirm, lstx = cancel).
  const p = e.data.split('|');
  if (p[0] === 'lstx') { await nftBot.answer(e.id, 'cancelled'); if (e.messageId) await nftBot.editText(e.messageId, '🏷 listing cancelled.'); return; }
  if (p[0] === 'lstok') {
    await nftBot.answer(e.id, 'listing…');
    const ca = p[1] as Address; const price = Number(p[2]);
    if (e.messageId) await nftBot.editText(e.messageId, '🏷 listing on OpenSea… (approving + posting)');
    const lines = ['🏷 <b>Listing results</b>'];
    let listed = 0;
    for (const w of listWallets('nft')) {
      const r = await listCollection(w.label, ca, price);
      if (r.total === 0) continue;
      listed += r.listed;
      lines.push(`${w.label}: ${r.listed}/${r.total}${r.error ? ` · ${r.error}` : ''}${r.approvalTx ? ' (approved)' : ''}`);
    }
    if (!listed && lines.length === 1) lines.push('nothing listed — check errors above or wallet gas for approval.');
    else lines.push('', '✅ listed on OpenSea. They\'ll appear on the collection page shortly.');
    if (e.messageId) await nftBot.editText(e.messageId, lines.join('\n'));
    else await nftBot.send(lines.join('\n'));
    return;
  }

  // NFT manage panel: open, list-all (price prompt), accept top offer.
  if (e.data.startsWith('nftmg|')) {
    await nftBot.answer(e.id, 'reading holdings…');
    const ca = e.data.split('|')[1] as Address;
    const v = await renderNftManage(ca);
    if (e.messageId) await nftBot.editText(e.messageId, v.text, v.keyboard);
    return;
  }
  if (e.data.startsWith('nflist|')) {
    await nftBot.answer(e.id);
    const ca = e.data.split('|')[1] as Address;
    pendingNftListPrice.set(e.chatId ?? 0, ca);
    await nftBot.send(`🏷 reply with the price in ETH to list <b>every</b> ${ca.slice(0, 10)}… you hold (e.g. <code>0.01</code>).`);
    return;
  }
  if (e.data.startsWith('nfacc|') || e.data.startsWith('nfaccok|')) {
    await handleAcceptOffer(e);
    return;
  }

  const [action, arg] = e.data.split('|');
  const addr = (arg ?? '') as Address;
  if (!action || !isAddress(addr)) { await nftBot.answer(e.id, 'bad action'); return; }
  const key = addr.toLowerCase();

  if (action === 'nmt') {
    muted.set(key, Date.now() + MUTE_MS);
    await nftBot.answer(e.id, '🔕 muted 6h');
  } else if (action === 'nrc') {
    await nftBot.answer(e.id, 're-checking…');
    const s = await evaluateMint(addr).catch(() => null);
    if (s) await nftBot.send(formatNftAlert(s), nftAlertKeyboard(addr));
  } else {
    await nftBot.answer(e.id);
  }
}

// ---- interactive Telegram: slash commands -------------------------------

async function onCommand(e: CommandEvent) {
  switch (e.command) {
    case 'start': case 'help':
      await tokenBot.send([
        '<b>Robinhood Watch — commands</b>',
        '/status — engine status + counts',
        '/positions — open positions + Close buttons',
        '/runs — run tracker: did the algo catch runners?',
        '/smart — smart-money wallets the algo watches',
        '/scoreboard — paper-trade performance by tier',
        '/config — view settings · /set &lt;key&gt; &lt;value&gt; to change',
        '/scan &lt;pool-or-token&gt; — evaluate an address on demand',
        '/wallets — list wallets + balances',
        '/mute &lt;pool&gt; [hours] — silence a pool',
        '/unmute &lt;pool&gt; — un-silence',
        '/export &lt;wallet&gt; — reveal a wallet private key (password-gated)',
        '',
        'Alerts carry buttons: 📈 Chart · 🔍 Explorer · 🔄 Re-check · 🔕 Mute · 📝 Paper Buy · 📕 Close',
      ].join('\n'));
      break;

    case 'status': {
      const s = poolStats();
      const up = Math.floor((Date.now() - startedAt) / 60000);
      await tokenBot.send([
        `<b>Status</b> · mode ${getMode()} · up ${up}min`,
        `pools tracked ${s.tracked} · passed ${s.passed} · rejected ${s.rejected}`,
        `open paper trades ${s.openTrades} · muted ${[...muted.values()].filter((t) => t > Date.now()).length}`,
        `min liquidity $${minLiquidityUsd().toLocaleString()} · position $${buySizeUsd()}`,
      ].join('\n'));
      break;
    }

    case 'scoreboard': {
      const perf = tierPerformance();
      if (!perf.length) { await tokenBot.send('📊 no closed paper trades yet'); break; }
      const lines = ['<b>📊 Paper scoreboard</b>'];
      for (const p of perf) lines.push(`${p.tier}: ${p.trades} trades · ${((p.wins / p.trades) * 100).toFixed(0)}% win · avg ${p.avg_pnl.toFixed(1)}% · median ${p.median_pnl.toFixed(1)}%`);
      await tokenBot.send(lines.join('\n'));
      break;
    }

    case 'runs': {
      const s = runsStats();
      if (!s.n) { await tokenBot.send('📈 no tracked runs yet — waiting for alerts.'); break; }
      const rows = runsReport(15, 'peak');
      const lines = [
        `📈 <b>Run tracker</b> — did the algo catch runners?`,
        `${s.n} tracked · avg peak <b>${s.avgPeakX.toFixed(1)}×</b> · median ${s.medPeakX.toFixed(1)}×`,
        `hit 2× <b>${s.hit2x.toFixed(0)}%</b> · 3× ${s.hit3x.toFixed(0)}% · 5× ${s.hit5x.toFixed(0)}%`,
        ``,
        `<b>top runs (alert → peak → now):</b>`,
      ];
      for (const r of rows) {
        const peakX = r.peak_price / r.alert_price;
        const nowX = r.last_price / r.alert_price;
        const ttp = Math.max(0, (r.peak_ts - r.alert_ts) / 60000);
        const emoji = peakX >= 5 ? '🚀' : peakX >= 2 ? '🟢' : peakX >= 1.2 ? '🟡' : '🔴';
        lines.push(`${emoji} <b>${(r.name || '').split('/')[0].trim()}</b> ${peakX.toFixed(1)}× peak (${ttp.toFixed(0)}min) · now ${nowX.toFixed(1)}× · ${r.tier}`);
      }
      lines.push('', `<i>tracks each alert for 48h regardless of paper exit</i>`);
      await tokenBot.send(lines.join('\n'));
      break;
    }

    case 'smart': {
      const n = smartWalletCount();
      if (!n) { await tokenBot.send('🧠 smart-money set not built yet — seeding runs at startup + every 3h.'); break; }
      const top = topSmartWallets(12);
      const lines = [`🧠 <b>Smart money</b> — ${n} wallets that were early to multiple runners`, ''];
      for (const w of top) lines.push(`<code>${w.address}</code>\n  early to <b>${w.wins}</b> winners · ${w.sample}`);
      lines.push('', '<i>when these buy a fresh launch early, T0 can fire before breadth forms</i>');
      await tokenBot.send(lines.join('\n'));
      break;
    }

    case 'config': {
      await tokenBot.send(renderConfig());
      break;
    }
    case 'set': {
      const [key, value] = e.args;
      if (!key || value === undefined) {
        await tokenBot.send(`usage: /set &lt;key&gt; &lt;value&gt;\nkeys: ${SETTING_DEFS.map((d) => d.key).join(', ')}`);
        break;
      }
      const r = setValue(key, value);
      await tokenBot.send(r.message);
      break;
    }

    case 'positions': {
      const view = await renderPositionsPage(0);
      await tokenBot.send(view.text, view.keyboard);
      break;
    }

    case 'scan': {
      const a = e.args[0];
      if (!a || !isAddress(a)) { await tokenBot.send('usage: /scan &lt;pool-or-token address&gt;'); break; }
      await tokenBot.send('🔎 scanning…');
      // Try as pool; if unresolvable, treat as token and find its deepest pool.
      let poolAddr = a as Address;
      let m = await onePool(poolAddr);
      if (!m) { const tp = await tokenTopPool(a as Address); if (tp) { poolAddr = tp.pool; m = tp; } }
      const r = await evaluate(poolAddr, { liquidityUsd: m?.liqUsd, volume24Usd: m?.vol24Usd });
      if (r.skipped) { await tokenBot.send(`⚪ ${r.skipped}`); break; }
      const text = formatTokenAlert(r, { tier: r.passed ? 'MANUAL SCAN' : 'MANUAL SCAN — REJECTED', name: m?.name ?? poolAddr.slice(0, 10), liqUsd: m?.liqUsd, vol24Usd: m?.vol24Usd, priceChange: m?.change24h });
      await tokenBot.send(r.passed ? text : `⛔ <b>REJECT</b>: ${r.hardFail}\n<code>${r.token}</code>`, tokenKeyboard(poolAddr));
      break;
    }

    case 'wallets': {
      const v = await renderWalletList('token', 0); // token bot manages the trading wallet
      await tokenBot.send(v.text, v.keyboard);
      break;
    }

    case 'mute': {
      const a = e.args[0];
      if (!a || !isAddress(a)) { await tokenBot.send('usage: /mute &lt;pool&gt; [hours]'); break; }
      const hours = Number(e.args[1]) || 6;
      muted.set(a.toLowerCase(), Date.now() + hours * 60 * 60_000);
      await tokenBot.send(`🔕 muted ${a.slice(0, 10)}… for ${hours}h`);
      break;
    }
    case 'unmute': {
      const a = e.args[0];
      if (!a || !isAddress(a)) { await tokenBot.send('usage: /unmute &lt;pool&gt;'); break; }
      muted.delete(a.toLowerCase());
      await tokenBot.send(`🔔 unmuted ${a.slice(0, 10)}…`);
      break;
    }

    case 'export': {
      const label = e.args[0];
      if (!label) { await tokenBot.send('usage: /export &lt;wallet-label&gt;'); break; }
      await startExport(tokenBot, e.chatId, label);
      break;
    }
    case 'cancel': {
      cancelExport(e.chatId);
      await tokenBot.send('export cancelled.');
      break;
    }

    default:
      await tokenBot.send(`unknown command /${e.command} — try /help`);
  }
}

// A plain (non-command) message is only meaningful as an export password reply, else wallet input.
async function onMessage(e: MessageEvent) {
  if (await handleExportMessage(tokenBot, e)) return;
  await handleWalletMessage(tokenBot, 'token', e);
}

async function main() {
  initSettings(); // load persisted /set overrides before anything reads config
  const side = config.runSide;
  const runToken = side === 'token' || side === 'both';
  const runNft   = side === 'nft'   || side === 'both';
  const sideLabel = side === 'both' ? 'token + NFT' : side === 'nft' ? 'NFT only' : 'token only';
  console.log('╔══════════════════════════════════════════════╗');
  console.log('║  Robinhood Watch — token signal engine        ║');
  console.log(`║  mode=${getMode().padEnd(6)} side=${sideLabel.padEnd(14)} pos=$${String(buySizeUsd()).padEnd(6)}║`);
  console.log('╚══════════════════════════════════════════════╝');
  if (runToken && getMode() === 'live') {
    if (executorReady()) console.log(`[live] executor ready @ ${config.swapExecutor} — real buys/sells armed`);
    else console.error('LIVE mode set but SWAP_EXECUTOR is not configured — running signals only (no real trades).');
  }

  // Unlock every keystore wallet with MINT_PASSWORD. This is the only place keys are decrypted.
  let mintStatus = 'minting off (set MINT_PASSWORD in .env to enable wallet signing)';
  if (config.mint.enabled) {
    const { unlocked, failed } = initUnlockedWallets();
    console.log(`[mint] unlocked ${unlocked.length}: ${unlocked.join(', ') || '—'}${failed.length ? ` · failed: ${failed.join(', ')}` : ''}`);
    const nft = listUnlocked('nft').length, tok = listUnlocked('token').length;
    mintStatus = `⛏️ wallets unlocked: ${nft} mint · ${tok} trading · cap ${maxMintEthCfg()} ETH/tx`;
  }

  // Wire the NFT bot into the mint flow, register command menus, start both listeners.
  setMintBot(nftBot);
  await tokenBot.setCommands(TOKEN_BOT_COMMANDS);
  const separateNft = nftBot !== tokenBot;
  if (separateNft) await nftBot.setCommands(NFT_BOT_COMMANDS);

  const stop = runToken ? watchNewPools(onNewPool) : () => {};
  // Separate bots: each polls its own token with its own handlers. Single-bot fallback: ONE
  // listener with a combined router (never two pollers on the same token — that would 409).
  const stopToken = tokenBot.listen(
    separateNft
      ? { onCallback: onTokenCallback, onCommand, onMessage }
      : { onCallback: routeCallback, onCommand, onMessage },
  );
  const stopNft = separateNft ? nftBot.listen({ onCallback: onNftCallback, onCommand: onNftCommand, onMessage: onNftMessage }) : () => {};
  if (runToken) { scanLoop(); paperLoop(); trackLoop(); smartSeedLoop(); }
  if (runNft)   { nftLoop(); autoMintLoop(); staleAutomintLoop(); }

  const nftLine = separateNft ? `NFT alerts → @${'RobinhoodMintsBot'}` : 'NFTs on this bot';
  const sideLine = side !== 'both' ? `\n⚙️ running <b>${sideLabel}</b> (RUN_SIDE=${side})` : '';
  if (runToken) await tokenBot.send(`🟢 <b>Robinhood Watch online.</b>\n${mintStatus}\n${nftLine}${sideLine}\nSend /help for commands.`);
  if (runNft && separateNft) await nftBot.send(`🖼️ <b>NFT bot online.</b>\n${mintStatus}${sideLine}\nMint buttons appear on NFT alerts here.`);
  if (!runToken && !separateNft) await tokenBot.send(`🖼️ <b>NFT side online.</b>\n${mintStatus}${sideLine}\nToken scanning is OFF.`);
  process.on('SIGINT', () => { stop(); stopToken(); stopNft(); process.exit(0); });
}

main().catch((e) => { console.error(e); process.exit(1); });
