# Actuary: life tables for Solana pools

**Live demo:** https://actuary-six.vercel.app (Solana devnet for receipts; data from CoinGecko)

> **In five lines**
> 1. **What:** survival analysis (life tables) for 3,160 Solana pools from CoinGecko onchain data, used to price death risk before you backtest, swap or LP.
> 2. **Headline:** the same strategy returns **+118%** on survivors without costs and **−91%** once the graveyard and real costs are counted.
> 3. **What held up:** the point-in-time death model predicts 7-day death with AUC 0.88 on pools still trading (pool age alone: 0.62).
> 4. **What did not:** the death filter does not beat a random placebo at the typical setting (p = 0.62), and no position-sizing edge held out of time, so the app's size cap is $0 for every pool and it says so.
> 5. **Try it:** open the site and press *Dead pool*, *Crashed, still trading* or *Healthy pool* on the Risk Card. Cards use a live Jupiter quote when Jupiter answers (with no route, an error, a rate limit or a timeout they say the cost is a model estimate) and can be anchored as a devnet receipt or shared as a Blink.

Insurers price death with **life tables**: out of a cohort born together, how many are still alive at each age?
Actuary does the same for Solana liquidity pools. A pool "dies" when it goes silent, or its price falls more than 95% and
never recovers. From CoinGecko onchain data (3,160 Solana pools with full daily history) we estimate survival curves and a
per-pool death probability, and then use them three ways:

- **Count the graveyard.** A backtest that only looks at pools alive today is survivorship-biased. Our backtester
  runs the same strategy on two ledgers, *naive* (survivors, no costs) and *honest* (every pool including the dead ones,
  AMM fees and price impact, forced exits when a pool dies).
- **Price risk before you trade.** A Risk Card gives P(death) at 1, 7 and 30 days, slippage, fee and an
  ok / caution / block verdict, with a size cap from the historical 7-day returns of similar pools (deaths included):
  $0 where no positive edge held out of time, which on the current data is every pool.
- **Look back and hedge.** Wallet Autopsy, LP Lab and a Hedge and RWA monitor apply the same death probabilities to a wallet's
  history and to LP positions, and show what perp funding costs to hedge them.

Built for the Superteam Earn track *Long Tail: Trading & Financial Markets with CoinGecko Data*.
Paper trading and Solana **devnet** only. Not financial advice.

![Survival curve](docs/screenshots/01-landing-survival.png)

## 3-minute demo

1. **/ (landing).** "Same strategy. Two ledgers." (naive vs honest backtest) and "We report the misses too" (what held
   up and what did not) sit right under the hero. Further down, the Kaplan-Meier survival curve of 2,701 Solana pools:
   86% survive 7 days, 74% survive 30 days, 32% survive a year (numbers below). "Stratify by" splits the curve by pool groups.
2. **/backtest.** Press *Run backtest* with the defaults (buy pools that traded at least $20k in the 24h up to day 2,
   hold 30 days). Naive and honest sit side by side. Tick *Survival filter* and run again to see the filter against a
   same-window unfiltered baseline.
3. **/risk.** Press one of the examples: *Dead pool* (LILPEPE / SOL, silent for over a year: BLOCK), *Crashed, still
   trading* (ZEREBRO / SOL: CAUTION) or *Healthy pool* (JUP / SOL on Meteora: OK). Or paste any pool address or token mint
   and press *Analyze*. You get the card, a live Jupiter quote and a paper trade. *Copy Blink link* copies
   this site's `/risk/<pool>` URL, which `/actions.json` maps to the Blink for the same card.
4. **/autopsy.** Press the *Active trader* example, or enter any wallet (takes 2 to 5 seconds).
5. **/lp** and **/hedge.** Net expected value of an LP position after impermanent loss and death, then the perp funding cost to hedge it.
6. **/receipts.** Hash any result and anchor it on devnet with the Memo program, then verify it from the signature.

## Features

| Module | Route | What it does |
|---|---|---|
| Survival curves | `/` | Kaplan-Meier curve with confidence bounds (precomputed by `scripts/train.ts`), optional strata. |
| Graveyard Backtester | `/backtest` | Naive vs honest on the same signals. Parameters: entry age, minimum 24h volume at entry (no lookahead), hold, take-profit, stop-loss. Sweeps (up to 36 combinations). Optional survival filter, trained only on the first 70% of the timeline with point-in-time labels and features, with a same-window unfiltered baseline. Death exits happen when the death rule fires on the data known then. The hosted app serves a precomputed grid (see [Data policy](#data-policy)). Method: [docs/METHODOLOGY.md](docs/METHODOLOGY.md). |
| Risk Card | `/risk`, `/risk/<pool>` | Death probabilities at 1, 7 and 30 days (one logistic regression per horizon), price impact and all-in cost from a live Jupiter quote (server-side; the impact cap by a bounded search over Jupiter quotes), next to a cost model calibrated on Jupiter quotes with a 90% conformal band ("Model vs Jupiter", right under the verdict; the model is the fallback), fee, empirical death-aware Kelly size cap (half Kelly over past 7-day returns after costs of pools in the same age x volume x P(death 7d) bucket, sized only where the edge held before and after the out-of-time split; $0 otherwise), verdict with its reasons. Three more quotes on the pool itself measure its taker fee, catch pools whose reported reserve is not tradable depth, and anchor the model's curve; a CoinGecko-only depth check flags such pools, and a flagged pool with no Jupiter quote gets CAUTION ("depth unverified"). The app's own death rule runs on the pool's full candle history (paged back to creation, about 4 years at most): a pool dead by inactivity is BLOCK; a pool dead by the crash rule is BLOCK unless it still trades actively (then CAUTION, with the crash date); a pool with 1+ full silent day is at least CAUTION. Live Jupiter quote, paper trades kept in localStorage (for the analyzed size only), mainnet swap behind a flag. |
| Wallet Autopsy | `/autopsy` | Recent swaps of a wallet priced against the one-minute candle at execution time (cost vs market), and the share of capital that went into pools that later died. |
| LP Lab | `/lp` | Expected fees minus expected impermanent loss minus expected death loss for an LP position, with a horizon and price-ratio sensitivity table and break-even horizon. |
| Hedge and RWA | `/hedge` | Perp funding, basis and open interest by venue for a Solana token, funding cost of a hedge, and the premium or discount of tokenized stocks (xStocks) on Solana. |
| Receipts | `/receipts` | sha256 of canonical JSON written to Solana devnet through the Memo program (`actuary:v2`), and a verifier. |
| Blink | `/api/actions/riskcard`, `/actions.json` | The Risk Card as a Solana Action: GET returns the card, POST builds a devnet Memo receipt transaction for the wallet to sign. |

Results show the data version (hash of the snapshot) and model version, and can be written as receipts.

## Architecture

```mermaid
flowchart LR
  subgraph Offline["Offline (scripts/, reproducible)"]
    CG1[("CoinGecko onchain API<br/>megafilter + daily OHLCV")] --> DS["build-dataset<br/>3,160 pools"]
    DS --> TR["train: Kaplan-Meier +<br/>point-in-time logistic"]
    DS --> BT["backtest grid, bootstrap,<br/>placebo, Romano-Wolf"]
    JB[("Jupiter quotes")] --> CAL["cost-model calibration<br/>+ daily benchmark"]
  end
  subgraph Repo["Committed derived data (no raw CoinGecko series)"]
    M["data/models/*.json"]
    P["data/precomputed/*.json.gz"]
    B["data/benchmarks/*.json"]
  end
  TR --> M
  BT --> P
  CAL --> B
  subgraph App["Next.js on Vercel"]
    API["API routes<br/>route cache + CDN cache,<br/>last good result on errors"]
    UI["Pages: survival, backtest,<br/>Risk Card, Autopsy, LP, Hedge"]
  end
  M --> API
  P --> API
  B --> API
  CG2[("CoinGecko live:<br/>pools, OHLCV, trades,<br/>derivatives, xStocks")] --> API
  JL[("Jupiter live quotes")] --> API
  API --> UI
  UI --> W["Wallet: devnet Memo receipt"]
  API --> BL["Solana Action / Blink"]
```

- **Shared core** (`src/lib/core`): survival model, death rule, features, cost models, sizing. Pure functions, used by the
  offline scripts and the live API alike, so the backtest and the Risk Card see the same model.
- **Live path** (`src/lib/server`): each card pages the pool's full candle history, applies the app's death rule, scores
  the model, and prices the trade with a live Jupiter quote. Concurrent visitors share one computation; when CoinGecko
  fails the last good result is served and marked stale; partial, stale and error responses are never CDN-cached.
- **Receipts and Blink** (`src/lib/solana`, `/api/actions/riskcard`): canonical JSON, sha256, Memo program on devnet,
  verifiable by anyone on `/receipts`.

## Quick start

Requirements: Node 20 or newer, and a CoinGecko API key (the endpoints below need a paid plan).

```bash
npm ci
cp .env.example .env.local        # then set COINGECKO_API_KEY in .env.local
npm run dev                       # http://localhost:3000
```

The survival curve, the backtester and the model run from committed, derived files (`data/models/`, `data/precomputed/`)
and need no key. Risk Card, Autopsy, LP Lab and Hedge call CoinGecko live and need the key.
For production: `npm run build && npm start`.

Only behind a TLS-intercepting proxy does Node need `NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=<ca bundle>`.
These are **not** needed in a normal environment.

### Data policy

Raw CoinGecko data is not redistributed. The repository and the hosted app contain no CoinGecko time series (no
candles, prices, volumes or reserves): `data/snapshots/*.json[.gz]` is git-ignored, `.vercelignore`d and excluded from
the server bundle in `next.config.ts`. What is committed is derived from it:

| Path | What |
|---|---|
| `data/models/survival-latest.json` | Model coefficients and metadata. |
| `data/models/eval-latest.json` | Kaplan-Meier curves, out-of-sample metrics, data-quality counts. |
| `data/models/story-latest.json` | Summary metrics of the 192-setting sweep behind the demo story. |
| `data/models/stats-latest.json` | Bootstrap intervals and multiple-testing p-values for the story's claims (`scripts/stats.ts`). |
| `data/models/sizing-latest.json` | Empirical Kelly buckets and their out-of-time check (`scripts/sizing.ts`); the card's table is `src/lib/core/sizing-table.ts`. |
| `data/precomputed/dataset-meta.json` | Data version (hash), snapshot name, pool and filter counts. |
| `data/precomputed/backtest-grid.json.gz` | Backtester results for every grid point (below): summary metrics, equity curves downsampled to 150 points, the 150 trades per ledger the UI lists (pool, dates, return, exit reason, death flags; no prices). |
| `data/snapshots/<date>.manifest.json` | Build counts and request statistics. |

Without a raw snapshot the backtester runs in **precomputed mode**: requests snap to the nearest point of the grid in
`src/lib/backtest-grid.ts` (entry age 1/2/3/7 days, minimum 24h volume $5k/$20k/$50k/$100k, hold 3/7/14/30 days,
exits none / TP 100% SL 50% / TP 50% SL 20%, survival filter off / 0.9 / 0.95), the response says so (`mode`,
`snapped`), and the UI offers only grid values. A sweep is a subset of the grid. `GET /api/backtest` reports the mode
and the grid. The numbers are the same as a live run: `scripts/precompute.ts` calls the same code as the live API.

To run the backtester with arbitrary parameters, rebuild the data locally with your own CoinGecko key (paid plan;
about 13,000 requests, resumable). Pass `--rpm=<your plan's limit>` (or set `COINGECKO_MAX_RPM`): at 500 requests per
minute that is under 30 minutes, at the default cap of 30 it takes hours. With a snapshot in `data/snapshots/`
the API computes every request live from it:

```bash
npx tsx scripts/build-dataset.ts --n=3200 --source=cohort   # raw snapshot in data/snapshots/ (resumable, cached in data/cache; stays local)
npx tsx scripts/train.ts                                    # survival model + out-of-time evaluation -> data/models/{survival,eval}-latest.json
npx tsx scripts/precompute.ts                               # derived files for the hosted app -> data/precomputed/ (about 4 minutes)
npx tsx scripts/graveyard-story.ts                          # 192-setting backtest sweep with placebo filters -> data/models/story-latest.json
npx tsx scripts/diagnose-backtest.ts                        # splits the naive vs honest gap into its parts
npx tsx scripts/stats.ts                                    # bootstrap CIs, Reality Check / SPA / Romano-Wolf -> data/models/stats-latest.json (~90 s)
npx tsx scripts/sizing.ts --write-table=1                   # empirical Kelly table for the Risk Card -> src/lib/core/sizing-table.ts, data/models/sizing-latest.json
```

A new snapshot gets a new data version, so the numbers will differ from the committed ones: pools keep trading
and dying after 2026-12-06.

Checks:

```bash
npm test                          # vitest
npx tsc --noEmit && npm run lint && npm run build
```

End-to-end and devnet scripts (not part of `npm test`; they need Playwright, Chrome and network):

```bash
npm run build && npm start -- -p 3200                       # in one terminal
npx tsx scripts/e2e.ts --shots=docs/screenshots             # every page: main flow, console and request errors, CoinGecko attribution
npx tsx scripts/receipt-roundtrip.ts                        # devnet Memo write + verify without a browser wallet
```

`scripts/e2e.ts` expects Playwright (`npm i -g playwright`, or local) and Chrome (`CHROME_PATH`, default `/usr/bin/google-chrome`).
`scripts/receipt-roundtrip.ts` keeps a throwaway devnet key in `.devnet-payer.json` (git-ignored) and refuses mainnet RPC URLs.
If the payer has no devnet SOL it tries the RPC airdrop; when that fails it prints the address to fund at https://faucet.solana.com.

## Environment variables

Every `process.env` read in the code. Only `COINGECKO_API_KEY` is needed for the live pages.

| Variable | Used by | Default | Purpose |
|---|---|---|---|
| `COINGECKO_API_KEY` | server, scripts | none | CoinGecko API key, sent as the `x-cg-pro-api-key` header (never in a URL or cache file). Also read from `.env.local`. |
| `COINGECKO_MAX_RPM` | server, scripts | 30 | Client-side requests-per-minute cap. |
| `ACTUARY_DISABLE_JUPITER` | server | off | `1` turns off the server-side Jupiter quotes (Risk Card falls back to the calibrated model; LP Lab to the DEX default fee). |
| `NEXT_PUBLIC_SOLANA_CLUSTER` | browser | `devnet` | `devnet`, `testnet` or `mainnet-beta`. Receipts refuse to write on mainnet. |
| `NEXT_PUBLIC_SOLANA_RPC_URL` | browser | public RPC of the cluster | RPC endpoint for the wallet adapter. |
| `NEXT_PUBLIC_ENABLE_MAINNET_SWAP` | browser | off | Must be `true` (and the cluster `mainnet-beta`) before the real Jupiter swap button is enabled. |
| `NEXT_PUBLIC_SITE_URL` | server, browser | `http://localhost:3000` | Public base URL used in Blink links. |
| `ACTIONS_DEVNET_RPC_URL` | server | `https://api.devnet.solana.com` | RPC the Action endpoint uses to build the Memo transaction. |
| `ACTUARY_DATA_DIR` | server | `./data` | Directory with `snapshots/`, `models/` and `precomputed/`. |
| `DEVNET_PAYER_FILE`, `ROUNDTRIP_RPC_URL` | `receipt-roundtrip.ts` | `.devnet-payer.json`, devnet | Payer key file and RPC for the devnet script. |
| `CHROME_PATH` | `e2e.ts` | `/usr/bin/google-chrome` | Browser for the end-to-end test. |

`NEXT_PUBLIC_*` values are inlined at build time, so rebuild after changing them.

## How we use CoinGecko

All calls go through one client (`src/lib/coingecko/client.ts`): header-based auth, a requests-per-minute limiter, retries
with backoff on 429 and 5xx, and a disk cache for the dataset build. Endpoint notes, plan requirements and what could and
could not be verified are in [src/lib/coingecko/ENDPOINTS.md](src/lib/coingecko/ENDPOINTS.md).

| Endpoint | Powers |
|---|---|
| `GET /onchain/pools/megafilter` | Dataset build: discovery of Solana pools by age cohort (pool-age filters, 20 pools per page). |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/day` | Daily candles for the whole life of every pool (dataset, death labels, features, backtest), and live features for Risk Card, LP Lab and Autopsy (volume, volatility, returns). |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute` and `/hour` | Autopsy: the market price at each swap, to measure execution cost. Hourly candles feed LP Lab. |
| `GET /onchain/networks/solana/pools/{pool}` and `/pools/multi/{addresses}` | Live pool state for Risk Card and LP Lab (reserve, volume, price, DEX), and the death check of a wallet's pools in Autopsy. |
| `GET /onchain/networks/solana/tokens/{address}/info` | Token security flags (mint and freeze authority, holder concentration). Fetched for the Risk Card and LP Lab; the death model masks them, because the snapshot only has their current values. |
| `GET /onchain/networks/solana/tokens/{address}/pools` | Resolve a token mint to its deepest pool in the Risk Card. |
| `GET /onchain/networks/solana/wallets/{address}/trades` | Wallet Autopsy: the wallet's swaps. |
| `GET /onchain/simple/networks/solana/token_price/{addresses}` | Hedge: onchain price, reserve and 24h volume of xStocks tokens. |
| `GET /derivatives`, `GET /derivatives/exchanges/{id}` | Hedge: perp funding rate, basis and open interest by venue. |
| `GET /coins/list?include_platform=true`, `GET /coins/markets?category=xstocks-ecosystem` | Hedge: map xStocks to Solana mints and take the CoinGecko reference price. |

Every panel shows "Data: CoinGecko, Powered by CoinGecko API" with a link to https://www.coingecko.com, and the e2e test asserts it on every page.

## How we use Solana

- **Wallet adapter** (`@solana/wallet-adapter-*`) in the header: connect a wallet, "Use connected wallet" in Autopsy, sign receipts.
- **Jupiter quote and paper trade.** The Risk Card API fetches live quotes from Jupiter's lite API (server-side) for the
  resolved token against SOL; they drive the verdict and the size cap, and the page reuses that quote for the paper trade
  (recorded in localStorage) and the gated swap. A BLOCK verdict disables trading unless explicitly overridden.
- **Cost model vs Jupiter.** `scripts/jupiter-benchmark.ts` quoted 239 live pools on Jupiter in two runs (2,254 points,
  sizes $10 to $1M; 226 usable after 13 pools whose reserve was not tradable depth, among them 43 DLMM and 39 DAMM pools;
  48 pump.fun / PumpSwap pools quoted). On 78 held-out pools the calibrated model
  cuts the median price-impact error from 0.076 (constant product) to 0.021 percentage points and the all-in cost error
  from 0.429 to 0.188 (0.021 with the pool's measured fee); 90% bands cover 85% (impact) and 88% (all-in) of held-out
  quotes. pump.fun curves are modelled exactly (log error 0.01). Weak spots: DLMM (within 2x only 35%), DAMM band
  coverage 61%, $1M (3 points). The backtest's honest mode uses this model (since bt3). Tables and caveats:
  [METHODOLOGY](docs/METHODOLOGY.md#cost-model-vs-jupiter).
- **Token-wide impact.** The Risk Card also splits the order across all of the token's CoinGecko pools (`src/lib/core/token-impact.ts`,
  water-filling on marginal cost; shown for reference, not the fallback since 2026-12-08: on clean held-out tokens it is slightly worse than the single-pool model, liquid median |log ratio| 0.23 vs 0.19); on 34 test tokens vs Jupiter's best route it is only
  slightly better than the single-pool model (median |log ratio| 0.86 vs 0.97 at $100k) because most of the missing depth sits in venues
  CoinGecko does not list. Only 8 of those 34 tokens are clean held-out (no pool in any model's fit / calibration set), too few
  to confirm even that ([METHODOLOGY](docs/METHODOLOGY.md#token-wide-impact)).
- **Learned effective depth (impact model v3), reference only.** The deepest venue's curve on an effective depth learned
  from Jupiter best-route quotes (ridge, grouped CV, conformal band). On the 94 test tokens it looked better on liquid
  tokens (median |log ratio| at $100k 0.57 vs 0.97 single-pool), but 51 of them trade in a pool that fitted or calibrated the models;
  on the clean liquid tokens it is worse than the single-pool model (0.29 vs 0.19 over all sizes, 0.41 vs 0.15 at $100k).
  So since 2026-12-08 the Risk Card shows v3 for reference only and never uses it as the fallback cost; without Jupiter
  the fallback is the single-pool model (Shin's choice on the clean numbers). A daily benchmark on a fixed panel keeps scoring it on
  clean tokens ([METHODOLOGY](docs/METHODOLOGY.md#learned-effective-depth-v3)).
- **Mainnet swap is gated.** The "Swap via Jupiter (mainnet)" button stays disabled unless `NEXT_PUBLIC_ENABLE_MAINNET_SWAP=true`
  **and** `NEXT_PUBLIC_SOLANA_CLUSTER=mainnet-beta`. The shipped configuration is devnet and paper trading.
- **Receipts on devnet.** A result is serialized as canonical JSON (sorted keys, numbers written exactly as JS's shortest
  round-trip form, NaN/Infinity refused), hashed with sha256 and written as a Memo `actuary:v2:<kind>:<hash>`
  (`src/lib/solana/receipt-client.ts`; hashing shared with the server in `src/lib/core/receipt.ts`). The Verify tab rejects failed
  transactions, takes the first `actuary:` memo, requires the memo kind to equal the payload's `kind`, rejects pasted JSON with
  duplicate keys, and recomputes the hash. Older `actuary:v1` memos still verify with the v1 rules, which round numbers to 1e-10
  (and map NaN/Infinity to null), so a v1 MATCH cannot detect edits smaller than 1e-10; the Verify tab says so.
  Receipts and the Blink refuse to write unless the RPC's genesis hash is devnet.
- **Blink / Solana Actions.** `/api/actions/riskcard` returns the Risk Card as an Action (GET) and a devnet Memo receipt
  transaction (POST); `/actions.json` maps `/risk/*` to it. The Risk page copies the site's own `/risk/<pool>` URL (dial.to preview kept as an optional third-party link). `/blink` is a built-in minimal Blink client: it resolves the link through `/actions.json`, renders the Action, POSTs the wallet, checks the returned transaction is memo-only and paid by the wallet, and signs it on devnet. Blinks render inline on X only for
  registered HTTPS domains; on localhost, test with dial.to from the same machine.

## Honest numbers

All figures come from `data/models/eval-latest.json` and `data/models/story-latest.json`, generated from the 2026-12-06 snapshot
(3,160 pools, 2,701 in the model after exclusions). Method: [docs/METHODOLOGY.md](docs/METHODOLOGY.md).

**Survival (Kaplan-Meier, all pools).** 2,214 of 2,701 pools died (82%: 1,213 inactive, 1,001 crash) and 487 are still alive (censored).
S(7d) 85.9%, S(30d) 74.0%, S(90d) 62.0%, S(365d) 32.3%. Median lifetime 177 days.

**Death model, out of sample (v2, point-in-time).** The label is "the pool will be declared dead by the app's rule within h days",
judged at each moment on the data known then (inactivity fires 14 days after the last day with >= $100 volume, a crash at the close of a
>95% drawdown); silent days before a declaration are training observations. Features use candles up to t only (age, 24h volume, 7-day
return and volatility, days since the last >= $100 day, drawdown from the running peak, days since the peak); the liquidity proxy and the
snapshot-time token security flags are masked. Trained on data up to 2026-01-09 (55,624 observations), tested on later days (25,763):

| Horizon | AUC (v1 → v2) | Age-only AUC (v1 → v2 labels) | Brier v2 (base rate) | Positive labels in test (v2) |
|---|---|---|---|---|
| 1 day | 0.794 → **0.981** | 0.769 → 0.539 | 0.0043 (0.024) | 630 |
| 7 days | 0.692 → **0.967** | 0.677 → 0.493 | 0.046 (0.150) | 4,637 |
| 30 days | 0.618 → **0.862** | 0.592 → 0.602 | 0.153 (0.246) | 13,765 |

v1 (the previous model, hindsight-dated deaths, 40,541 test observations) and v2 answer different questions, and v2's AUCs are high
partly because the event is mechanical: a pool silent 8-13 days is declared dead within 7 days unless it trades again. On test
pool-days that traded on their last day, where silence cannot help, v2 scores 0.864 / 0.876 / 0.741 against v1's 0.683 / 0.671 / 0.669.
Scored on the v2 test set, the v1 model is no better than chance at 1 and 7 days (AUC 0.486 / 0.500).

Calibration by days since the last >= $100 day (observed vs mean predicted, out of time):

| days silent | P(death 7d) observed | v1 | v2 | P(death 30d) observed | v1 | v2 |
|---|---|---|---|---|---|---|
| 0 | 3.9% | 5.1% | 3.4% | 29.8% | 14.6% | 24.0% |
| 1-3 | 1.8% | 3.7% | 1.8% | 67.0% | 12.4% | 59.3% |
| 4-7 | 16.7% | 3.7% | 17.8% | 85.9% | 12.5% | 81.3% |
| 8-13 | 88.2% | 3.4% | 82.2% | 96.1% | 12.2% | 93.2% |

v1 under-predicted for silent pools (a flat ~3.5% at 7 days); v2 tracks the observed rates. P(death 7d) of a pool silent fewer than 7
days is low by construction (the 14-day rule cannot fire within 7 days), so the Risk Card still gives such a pool CAUTION and quotes its
P(death 30d). Adding the snapshot security flags changes 1- and 7-day AUC by at most 0.002 (30 days +0.004), so no model uses them.
Details: [METHODOLOGY](docs/METHODOLOGY.md#point-in-time-death-bt4).

**Backtest: naive vs honest.** Across a pre-declared grid of 192 settings (entry age x min volume x hold x exits), out-of-time window
2026-01-09 to 2026-12-06, 10% of equity per trade, honest costs from the Jupiter-calibrated cost model, death exits when the rule fires
point-in-time (backtest `bt4`):

- Median total return: naive **-3.0%**, honest **-78.9%**. Honest was worse than naive in **192 of 192** settings (by at least 25 points in 188) and positive in only 2.
- Naive looked strongly profitable (at least +20%) in 45 of 192 settings. The median share of honest trades in pools that are dead by the end of the data is 74%.
- Representative setting (median of those 45): buy pools with at least $20k volume in the 24h up to their 3rd day, hold 7 days, no TP/SL.
  Test window: naive **+118.1%** (37 trades) vs honest **-91.3%** (152 trades, 75.7% in dead pools). Full timeline: naive +310% vs honest -98.8%.
  95% block-bootstrap intervals (pools resampled): naive -11.5% to +409.2%, honest -98.7% to -76.5%, honest minus naive -501.3 to -81.5 points.
- Significance over the whole sweep (`scripts/stats.ts`, per-signal log growth at 10% sizing, pools resampled jointly): "honest below naive in at
  least one setting" has White's Reality Check p < 0.001; one by one, 64 of 192 settings stay significant after the Romano-Wolf correction
  (43 with entry days resampled), because many settings have few naive trades.
- bt3 → bt4 (removing the lookahead): median honest -76.3% → -78.9%; the bt3 representative (2nd day, $20k, 30 days) honest -90.6% → -88.6%;
  in that setting death exits saved $6.8k at the signal level with hindsight dating and $3.3k point-in-time
  ([before/after table](docs/METHODOLOGY.md#bt3--bt4-before-and-after)).

**Survival filter vs a random placebo.** The filter skips entries whose predicted 7-day death probability exceeds a threshold (the
pre-declared primary threshold is 0.1). Its model is trained only on data before the split, with point-in-time labels and features
(no snapshot security values). A filter that trades less also pays fewer costs, so each filter is compared with 10 random filters that keep
the same share of signals:

| maxP7d | beats unfiltered honest (bt3 → bt4) | beats placebo median (bt3 → bt4) |
|---|---|---|
| 0.2 | 142 → 157 / 192 | 132 → 136 / 192 |
| **0.1 (primary)** | 182 → 159 / 192 | **97 → 141 / 192** |
| 0.05 | 191 → 183 / 192 | 168 → 161 / 192 |

Without lookahead the filter beats the placebo median in 141 of 192 settings at the primary cutoff, but its median gain over the unfiltered
honest result halved (15.0 → 7.2 points), and no filtered setting is profitable at 0.1 (bt3: 28).
In the representative setting the filtered result at 0.1 is -87.8% against a placebo median of -85.2%, and at 0.05 it is -81.9% against
-82.6%.

Those are counts of point estimates. Corrected for testing 192 settings, the filter's advantage over a random filter is **weak at 0.1 (the
primary cutoff) and at 0.2 alike**: each is significant under one of the two clusterings only (White's Reality Check p = 0.031 with pools
resampled and 0.072 with entry days resampled at 0.1; 0.081 and 0.041 at 0.2), and Romano-Wolf keeps 12 / 0 settings of 192 at 0.1 and
0 / 1 at 0.2 (pools / entry days). It is significant under both at 0.05 (p = 0.0005 / 0.0015; 31 / 16 settings). In the representative
setting the filter-minus-placebo difference is -11.3 to +9.8 points (95%) at 0.1: not significant.
We do not claim that the model makes this strategy profitable. What the data supports is that the survivorship gap is large and
robust; the filter is at best a modest risk reducer at strict cutoffs ([details](docs/METHODOLOGY.md#statistical-tests)).

**Risk Card sizing.** The size cap is a half-Kelly fraction maximised over the 7-day returns after costs of 32,604 past would-be trades,
bucketed by pool age, 24h volume and P(death 7d), deaths included (`scripts/sizing.ts`). The training-window mean (+34.4%) rests on a few
extreme winners (median -7.4%; without the top 100 trades of 24,354 it is -1.3%), and after the split the mean is -3.5%. Out of time, every
rule that sized anything lost: mean log growth per trade -0.079% for the bucket rule, -0.124% for the old illustrative rule (p = 0.55, b = 1),
-0.108% for a fixed 2.5%, 0 for not trading. A bucket is sized only if its edge held before and after the split; none does on this
snapshot, so the card shows a $0 Kelly cap and "no positive edge found historically for pools like this; any size is speculation"
([details](docs/METHODOLOGY.md#sizing-risk-card)).

## Limitations and caveats

- **Survivorship in the listing itself.** Pools come from CoinGecko's megafilter by age cohort (3,160 pools). We cannot tell how many
  dead pools the index no longer lists, so the true graveyard is probably larger and our survival curves are likely optimistic.
  The survival model excludes 459 of them (`data/models/eval-latest.json`): 60 with a major base token, 128 whose first candle is more than 30 days
  after creation, 271 that were never active. The backtest universe excludes 470 (`data/precomputed/dataset-meta.json`): 59 major base, 127 late
  start, 263 never active and 21 whose only candle is the still-open daily bar, which it drops first
  ([two universe sizes](docs/METHODOLOGY.md#data)).
- **The death definition is ours.** Death = a daily close at or below 5% of the running peak that never recovers above 10% of that peak, or no day with
  at least $100 of volume for 14 days. Inactivity is the larger cause (1,213 vs 1,001 crashes). Launchpad bonding-curve pools that graduate to another pool
  are treated as censored by a heuristic (last close near the peak and at least 5x the first open), which can misclassify.
- **No reserve history, so liquidity is a proxy.** The snapshot has only the latest TVL per pool. Historical liquidity is a constant-product proxy anchored
  at the end of the data and floored by trailing volume. For that reason the default model masks liquidity features and the backtest filters entries on trailing volume.
  Backtest costs use the per-DEX model calibrated on today's Jupiter quotes, applied to past bars; it is rough for Meteora DLMM pools and
  cannot see pools whose reported reserve is not tradable depth.
- **Security flags are a snapshot, so the model does not use them.** Mint and freeze authority and holder concentration exist only as of the
  snapshot (and live on the card), not for past days, so they are masked in the death model and the backtest filter. Liquidity is masked for
  the same reason.
- **Funding intervals are assumed.** CoinGecko reports a funding rate per contract but not its interval. We assume 8h everywhere except Hyperliquid (1h, inferred from
  its baseline rate). The exchange endpoint rounds funding to 3 decimals, so small rates have coarse APR resolution. xStocks premiums compare the onchain
  price with the CoinGecko aggregate, not with the stock, and corporate actions can show up as a persistent premium.
- **Backtest conventions.** Take-profit and stop fill at their levels (at the open on a gap); a stop is assumed to fill first when a bar touches both levels;
  a forced death exit happens when the death rule fires on the data known then (a crash at the close of the >95% drawdown bar, inactivity 14 days
  after the last active day, at the last close before it), so two pools identical up to a day get the same exit on that day. Still not point-in-time:
  execution costs use a reserve proxy anchored at the end of the data and a cost calibration fitted on today's pools; the naive universe and the
  graveyard share are end-of-data states by definition. One snapshot, one market regime and a small parameter grid.
  METHODOLOGY.md documents the bt1 reserve-proxy lookahead and the bt3 death-exit and security lookahead that were found and fixed.
- **Risk Card sizing.** The size cap comes from past 7-day returns of similar pools (one snapshot, essentially two market regimes). No bucket's
  edge held out of time, so every pool shows max size $0 with the note "no positive edge found historically for pools like this; any
  size is speculation". The note does not change the verdict, which reflects the pool's own risk, not expected profit. When a bucket does qualify after a data refresh, a size above its cap reads "CAUTION: size $X above the
  empirical Kelly cap of $Y". Pools whose two sides are both majors (e.g. SOL/USDC) get no death probabilities (n/a), no Kelly cap (only the
  2% impact cap) and a cost-only verdict.
- **Devnet and paper trading only.** Jupiter has no devnet liquidity, so real swaps are mainnet-only and disabled by default.
- **Receipts prove integrity, not truth.** A receipt shows that a payload existed and was not edited since the transaction, not that it is correct.
- **Script round trip.** `scripts/receipt-roundtrip.ts` needs a funded devnet payer; the public devnet RPC faucet answered HTTP 410 when this was written.
  The browser flow below was verified end to end instead.

## Verified receipt (devnet)

A Risk Card for ZEREBRO/SOL was hashed and written from the live app with a Phantom wallet on devnet, then checked on the Verify tab (MATCH):

- Signature: [`4iZVXJHZpvmSvFWyina2gBkFGvtYV5igvW7H7ddqbBimwEyHqSDnobyExTYEGFLuAd75nCwEQRZ77uURgjZBWhKs`](https://explorer.solana.com/tx/4iZVXJHZpvmSvFWyina2gBkFGvtYV5igvW7H7ddqbBimwEyHqSDnobyExTYEGFLuAd75nCwEQRZ77uURgjZBWhKs?cluster=devnet)
- Memo: `actuary:v1:riskcard:b0b499d84b80371e25e212b00dadbf3fbfc3a52ca97e808a8a4be5101a917fe2`
- Model `am-f5bb91887ceb0972`, data `ee7a2697aec6…`

## Screenshots

| | |
|---|---|
| ![Backtest](docs/screenshots/02-backtest-naive-vs-honest.png) | ![Risk card](docs/screenshots/03-risk-card.png) |
| ![What held up, what didn't](docs/screenshots/09-findings.png) | ![Receipts](docs/screenshots/07-receipts.png) |

More: [Wallet Autopsy](docs/screenshots/04-autopsy.png), [LP Lab](docs/screenshots/05-lp-lab.png), [Hedge & RWA](docs/screenshots/06-hedge.png).

## Attribution

Data provided by [CoinGecko](https://www.coingecko.com). Powered by the CoinGecko API.

## License

[MIT](LICENSE)
