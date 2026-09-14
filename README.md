# Robinhood Watch

Signal engine for **Robinhood Chain** (chain ID `4663`). Two systems:

- **Tokens** — finds potential runners while refusing to touch honeypots, rug-configured
  contracts, and wash-traded pools. Three scoring tiers on one indexer.
- **NFTs** — finds live mints with real momentum, predicts mint-out, and computes
  gas-adjusted flip return (when secondary-market data is available on this chain).

It is a **signal engine first**. In the default `paper` mode it never touches a wallet — it
scores, alerts to Telegram, and records hypothetical trades so you can measure which tier
actually works *before* any real capital is at risk.

> Most memecoins go to zero. The press "$85 → $2M" stories are survivorship bias. This tool's
> real value is the tokens it makes you *skip*, not the ones it makes you chase.

---

## Why this design

**Detection edge on a 100ms-block chain is latency + information, not cleverness.** You can't
out-react colocated bots. What you *can* do is out-survive them: a fast filter that kills the
95%+ of launches that are traps. So the crown jewel is the safety engine, and entry timing is
deliberately conservative.

**The single most important check is a live sell simulation.** For every candidate we
simulate a full *buy → transfer → sell* round trip inside one `eth_call` with state
overrides — no key, no gas, no broadcast. If the sell reverts, it's a honeypot. This is the
only honeypot check that reflects actual on-exit behaviour rather than guessing from
bytecode. It caught a live $7-liquidity / $2.5M-volume "Cap" pool sitting in the trending
list as a honeypot, while passing CASHCAT and every legit token with correct fee-based
recovery numbers.

**Self-hosted, no central custody.** Wallets are generated on *your* machine and encrypted at
rest (scrypt + AES-256-GCM). Keys never leave the box. If you share this with friends, each
runs their own copy with their own keystore — the blast radius of any compromise is exactly
one person. This is a deliberate choice: a server holding friends' keys is both a hacker
magnet and a legal (custody/money-transmitter) problem.

---

## Setup

```bash
npm install
npm run build:sim          # compiles the honeypot simulator contract -> bytecode
cp .env.example .env        # then fill in ALCHEMY_KEY + Telegram (see below)
```

`.env` essentials:

| var | meaning |
|---|---|
| `ALCHEMY_KEY` | Alchemy app key for Robinhood Chain mainnet |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | alert destination (via @BotFather) |
| `POSITION_SIZE_USD` | your per-trade size; **the liquidity filter derives from this** |
| `MIN_LIQUIDITY_MULTIPLE` | require pool liquidity ≥ position × this (default 50×) |
| `MODE` | `paper` (default, no trading) or `live` (executor not yet enabled) |

The liquidity filter scales to the user: a $1 trader sees thin pools, a $5k trader is
automatically shown only pools deep enough to exit. One knob, self-consistent — built so it
can be shared with friends who trade wildly different sizes.

---

## Run

```bash
npm start                  # the full engine: watcher + scanner + paper loop + NFT loop
npm run nft                # one-shot NFT mint scan
npm run wallet -- new me   # create an encrypted local wallet
npm run wallet -- list
npm run wallet -- balance me
```

### Running 24/7 with pm2 (recommended)

`npm start` dies when you close the terminal. For an always-on sniper, run it under pm2 —
it keeps the process alive across crashes and reboots.

```bash
npm i -g pm2 pm2-windows-startup       # one-time (Windows; drop the 2nd pkg on mac/Linux)
pm2 start ecosystem.config.cjs         # launch (config runs it via `node --import tsx`)
pm2 save                               # snapshot so it resurrects after reboot
pm2-startup install                    # Windows boot hook  (mac/Linux: `pm2 startup`)
```

Day-to-day:

```bash
pm2 status                 # is it online? how many restarts?
pm2 logs rhwatch           # live tail  (also logs/rhwatch-out.log)
pm2 restart rhwatch        # apply code/.env changes
pm2 stop rhwatch           # pause the bot
```

Only ever run ONE instance (pm2 OR `npm start`, not both) — two would fight over Telegram's
getUpdates and throw a 409 conflict.

Diagnostics (prove the pieces on live chain data):

```bash
npx tsx src/cli/prove-sim.ts      # honeypot sim vs live tokens
npx tsx src/cli/prove-engine.ts   # full safety engine vs live pools
npx tsx src/cli/test-commands.ts  # verify Telegram command responses deliver
```

## Telegram control

While `npm start` is running, the bot is interactive (long-poll, no webhook/public URL needed).

**Every alert carries buttons:**
`📈 Chart` · `🔍 Explorer` (open instantly) · `🔄 Re-check` (re-run safety now) ·
`🔕 Mute 6h` · `📝 Paper Buy` · `📕 Close`. NFT alerts get Explorer / Re-check / Mute.

**Commands:**

| command | does |
|---|---|
| `/status` | mode, uptime, pools tracked/passed/rejected, open paper trades |
| `/positions` | open positions with per-position Close buttons |
| `/scoreboard` | paper-trade win-rate + avg/median PnL per tier |
| `/config` | view all tunable settings |
| `/set <key> <value>` | change a setting (persists across restarts) |
| `/scan <pool-or-token>` | evaluate any address on demand (safety + tier) |
| `/wallets` | list local wallets + on-chain balances |
| `/mute <pool> [hours]` · `/unmute <pool>` | silence/unsilence a pool |
| `/export <wallet>` | reveal a wallet's private key (password-gated, self-destructs) |
| `/help` | this list |

### Settings from Telegram (`/config`, `/set`)

Tunables live in the database and are edited live — no `.env` edit, no restart. `/config`
lists them; `/set <key> <value>` changes one. Keys: `buy_size_usd` (default trade size;
manual buys will prompt per-trade), `slippage_pct`, `min_liq_multiple`, `min_liq_usd`,
`max_buy_tax_pct`, `max_sell_tax_pct`, `max_top10_pct`, `max_vol_liq_ratio`, `max_mint_eth`,
`mode`. The liquidity filter derives from `buy_size_usd × min_liq_multiple`, so raising your
buy size automatically raises the minimum-liquidity bar. Secrets (RPC/bot tokens, wallet
password) stay in `.env` — they're deliberately not editable from chat.

### Exporting a wallet

Non-custodial: you can always get your keys out. `/export <label>` → the bot asks you to reply
with that wallet's password → on the correct password it sends the private key and **auto-deletes
that message after 60s**. Wrong passwords are rejected (3 attempts, 2-minute window). Import the
key into MetaMask/Rabby to move funds.

> The key and your password pass through Telegram to reach the bot, and a bot **cannot delete
> your messages** in a private chat — only its own. So after exporting, delete your password
> message yourself. For large balances, prefer exporting at the terminal instead of Telegram.

Buttons and commands only respond while the engine is running (they're processed by the
long-poll listener). Tapping a callback button with the app stopped just times out.

## NFT minting from Telegram (real transactions)

NFT alerts carry an `⛏️ Mint` button (shown only when minting is enabled). Flow:
**Mint → pick amount → pick wallet(s) → two-tap CONFIRM → broadcast.** Before you confirm,
the bot shows mint price, per-wallet cap, OpenSea floor + top offer, and the flip P/L per NFT
so you decide with real numbers.

**How mints actually execute.** Most Robinhood Chain collections are OpenSea-launched and mint
through **SeaDrop** (`0x00005ea0…`), not their own contract — so the bot reads price + cap from
`getPublicDrop` and mints via `mintPublic`. Collections that mint directly are handled too;
the working path is **discovered by simulation** (`eth_call`) and that same simulation is the
pre-flight check — nothing broadcasts unless a successful mint simulates first.

**Guardrails (all enforced before signing):** per-wallet cap respected · hard `MAX_MINT_ETH`
ceiling per tx (re-checked at execution) · wallet-balance check · two-tap confirm. Multi-wallet:
pick one wallet or “All”, and the chosen amount mints from each.

### Enabling minting

```
MINT_PASSWORD=<secret that encrypts your keystores>
MINT_WALLETS=main,alt1          # labels of wallets to unlock at startup
MAX_MINT_ETH=0.1                # hard per-tx spend ceiling
OPENSEA_API_KEY=<free key>      # enables floor + top offer (chain 'robinhood' is supported)
```

Create the wallets first (`npm run wallet -- new main`, using `MINT_PASSWORD` as the password).
On startup those wallets auto-unlock into memory — no interactive prompt. If `MINT_PASSWORD`
is unset, minting stays off and the Mint button never appears.

> **Security:** with auto-unlock, anyone who can read your machine's `.env` + `wallets/` can
> drain those wallets. That's the tradeoff for password-free Telegram control. Keep it on a
> personal machine; never a shared server. Keys are still AES-256-GCM encrypted at rest.

Diagnostics: `npx tsx src/cli/test-mint.ts` (mint discovery on live collections) ·
`npx tsx src/cli/test-unlock.ts` (with env set) verifies the unlock path.

---

## Architecture

```
Alchemy WS (chain 4663)
  ├─ v2 PairCreated / v3 PoolCreated  → real-time launch feed  (src/watch)
  └─ alchemy_getAssetTransfers        → historical backfill (free-tier escape hatch)
            ↓
      SAFETY ENGINE  (src/safety)               ← nothing scores without passing this
        ├─ simulate.ts   round-trip sell sim (honeypot + real taxes)   ← HARD GATE
        ├─ forensics.ts  proxy / mint / blacklist / pause / fee-setter + ownership
        ├─ holders.ts    concentration + sniper-bundle, from replayed transfers
        ├─ liquidity.ts  V2 LP burn/lock %  (V3 = reserve depth + sim)
        └─ deployer.ts   originator history (launchpad-aware)
            ↓
      TIERS  (src/score)   T0 snipe · T1 momentum · T2 runner   — each with a safety floor
            ↓
      Telegram alerts (src/alerts) + paper-trade log (src/store)
            ↓
      Executor interface (src/execute)  — PaperExecutor today; LiveExecutor is a gated stub

NFT SYSTEM  (src/nft)
  discover active mints → collection supply → mint momentum/acceleration
   → unique-minter authenticity gate → mint-out ETA → flip math (floor-provider pluggable)
```

### Verified chain facts (discovered empirically, not from docs)

| | |
|---|---|
| chain id | `4663` |
| Uniswap V2 factory | `0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f` |
| Uniswap V3 factory | `0x1f7d7550b1b028f7571e69a784071f0205fd2efa` |
| WETH | `0x0bd7d308f8e1639fab988df18a8011f41eacad73` |
| GeckoTerminal slug | `robinhood` |

---

## Known limitations (deliberately honest)

- **Free-tier `eth_getLogs` is capped at ~10 blocks (~1s).** All historical reads go through
  `alchemy_getAssetTransfers` instead. `debug_traceCall` is gated too, so taxes are measured
  by balance deltas, not tracing (same result). Upgrading the Alchemy tier lifts these.
- **Uniswap V4 pools are skipped, not evaluated.** They use a singleton PoolManager with
  per-pool hooks (a new honeypot surface) and a bytes32 id, not an address — a separate
  discovery/sim path that isn't built yet.
- **Non-WETH-quoted pools (e.g. VIRTUAL) are skipped.** The sim funds itself with WETH; other
  quote assets need acquiring first. Most memecoins here are WETH-quoted.
- **NFT flip return is not computable yet.** Verified 2026-07-12: Alchemy's OpenSea floor is
  null for chain 4663 and OpenSea's API doesn't list the chain. The mint-out prediction
  (fully on-chain) works now; flip math lights up automatically when a floor feed appears.
- **Deployer rug-history is launchpad-limited.** On this chain most tokens are minted via a
  factory, so the true human deployer isn't attributable through transfers alone.

## Going live (later, on purpose)

The `LiveExecutor` is an intentional stub. When the paper record justifies it, implement it
behind the existing `Executor` interface and flip `MODE=live` — nothing upstream changes.
A live implementation MUST: re-run the sim at the current block, enforce per-trade and daily
loss caps, bound slippage, allow one position per token, and hold the wallet unlocked only
for a single signed tx. That's the only place money moves; keep it small and audited.

## Security

`.env` and `wallets/` are gitignored. **Rotate any credential you've pasted into a chat or
issue** (`/revoke` in @BotFather for the bot token; regenerate the Alchemy key). Never commit
`.env`. Never publish a keystore file.
