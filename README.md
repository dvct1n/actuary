# Actuary: life tables for Solana pools

**Live demo:** https://actuary-six.vercel.app (Solana devnet for receipts; data from CoinGecko)

Insurers price death with **life tables**: out of a cohort born together, how many are still alive at each age?
Actuary does the same for Solana liquidity pools. A pool "dies" when it goes silent, or its price falls more than 95% and
never recovers. From CoinGecko onchain data (3,160 Solana pools with full daily history) we estimate survival curves and a
per-pool death probability, and then use them three ways:

- **Count the graveyard.** A backtest that only looks at pools alive today is survivorship-biased. Our backtester
  runs the same strategy on two ledgers, *naive* (survivors, no costs) and *honest* (every pool including the dead ones,
  AMM fees and price impact, forced exits when a pool dies).
- **Price risk before you trade.** A Risk Card gives P(death) at 1, 7 and 30 days, slippage, fee and an
  ok / caution / block verdict, with a death-aware size cap.
- **Look back and hedge.** Wallet Autopsy, LP Lab and a Hedge and RWA monitor apply the same death probabilities to a wallet's
  history and to LP positions, and show what perp funding costs to hedge them.

Built for the Superteam Earn track *Long Tail: Trading & Financial Markets with CoinGecko Data*.
Paper trading and Solana **devnet** only. Not financial advice.

![Survival curve](docs/screenshots/01-landing-survival.png)

## 3-minute demo

1. **/ (landing).** The Kaplan-Meier survival curve of 2,701 Solana pools: 86% survive 7 days, 74% survive 30 days,
   32% survive a year (numbers below). "Stratify by" splits the curve by pool groups.
2. **/backtest.** Press *Run backtest* with the defaults (buy pools that traded at least $20k in the 24h up to day 2,
   hold 30 days). Naive and honest sit side by side. Tick *Survival filter* and run again to see the filter against a
   same-window unfiltered baseline.
3. **/risk.** Paste a pool address, for example `3sjNoCnkkhWPVXYGDtem8rCciHSGc9jSFZuUAzKbvRVp` (ZEREBRO / SOL on
   Raydium), press *Analyze*. You get the card, a live Jupiter quote and a paper trade. *Share as Blink* copies a
   dial.to link for the same card.
4. **/autopsy.** Enter a wallet, for example `F7p3dFrjRTbtRp8FRF6qHLomXbKRBzpvBLjtQcfcgmNe` (takes 10 to 25 seconds).
5. **/lp** and **/hedge.** Net expected value of an LP position after impermanent loss and death, then the perp funding cost to hedge it.
6. **/receipts.** Hash any result and anchor it on devnet with the Memo program, then verify it from the signature.

## Features

| Module | Route | What it does |
|---|---|---|
| Survival curves | `/` | Kaplan-Meier curve with confidence bounds (precomputed by `scripts/train.ts`), optional strata. |
| Graveyard Backtester | `/backtest` | Naive vs honest on the same signals. Parameters: entry age, minimum 24h volume at entry (no lookahead), hold, take-profit, stop-loss. Sweeps (up to 36 combinations). Optional survival filter, trained only on the first 70% of the timeline, with a same-window unfiltered baseline (its token security inputs are snapshot values, so it has lookahead: see [Honest numbers](#honest-numbers)). The hosted app serves a precomputed grid (see [Data policy](#data-policy)). Method: [docs/METHODOLOGY.md](docs/METHODOLOGY.md). |
| Risk Card | `/risk`, `/risk/<pool>` | Death probabilities at 1, 7 and 30 days (one logistic regression per horizon), price impact and all-in cost from a live Jupiter quote (server-side; the impact cap by a bounded search over Jupiter quotes), next to a cost model calibrated on Jupiter quotes with a 90% conformal band ("Model vs Jupiter", right under the verdict; the model is the fallback), fee, death-aware Kelly-style size cap, verdict with its reasons. Three more quotes on the pool itself measure its taker fee, catch pools whose reported reserve is not tradable depth, and anchor the model's curve; a CoinGecko-only depth check flags such pools, and a flagged pool with no Jupiter quote gets CAUTION ("depth unverified"). The app's own death rule runs on the pool's full candle history (paged back to creation, about 4 years at most): a pool dead by inactivity is BLOCK; a pool dead by the crash rule is BLOCK unless it still trades actively (then CAUTION, with the crash date); a pool with 1+ full silent day is at least CAUTION. Live Jupiter quote, paper trades kept in localStorage (for the analyzed size only), mainnet swap behind a flag. |
| Wallet Autopsy | `/autopsy` | Recent swaps of a wallet priced against the one-minute candle at execution time (cost vs market), and the share of capital that went into pools that later died. |
| LP Lab | `/lp` | Expected fees minus expected impermanent loss minus expected death loss for an LP position, with a horizon and price-ratio sensitivity table and break-even horizon. |
| Hedge and RWA | `/hedge` | Perp funding, basis and open interest by venue for a Solana token, funding cost of a hedge, and the premium or discount of tokenized stocks (xStocks) on Solana. |
| Receipts | `/receipts` | sha256 of canonical JSON written to Solana devnet through the Memo program (`actuary:v2`), and a verifier. |
| Blink | `/api/actions/riskcard`, `/actions.json` | The Risk Card as a Solana Action: GET returns the card, POST builds a devnet Memo receipt transaction for the wallet to sign. |

Results show the data version (hash of the snapshot) and model version, and can be written as receipts.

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
| `GET /onchain/networks/solana/tokens/{address}/info` | Token security flags (mint and freeze authority, holder concentration), used as model features. |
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
  coverage 61%, $1M (3 points). The backtest's honest mode uses this model (bt3). Tables and caveats:
  [METHODOLOGY](docs/METHODOLOGY.md#cost-model-vs-jupiter).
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
  transaction (POST); `/actions.json` maps `/risk/*` to it. The Risk page copies a dial.to link. Blinks render inline on X only for
  registered HTTPS domains; on localhost, test with dial.to from the same machine.

## Honest numbers

All figures come from `data/models/eval-latest.json` and `data/models/story-latest.json`, generated from the 2026-12-06 snapshot
(3,160 pools, 2,701 in the model after exclusions). Method: [docs/METHODOLOGY.md](docs/METHODOLOGY.md).

**Survival (Kaplan-Meier, all pools).** 2,214 of 2,701 pools died (82%: 1,213 inactive, 1,001 crash) and 487 are still alive (censored).
S(7d) 85.9%, S(30d) 74.0%, S(90d) 62.0%, S(365d) 32.3%. Median lifetime 177 days.

**Death model, out of sample.** Trained on data up to 2026-01-09 (69,707 pool-day observations), tested on later days
(about 40,000 observations). Default feature set (liquidity masked; token security flags are snapshot values, see Limitations):

| Horizon | AUC | Age-only baseline AUC | Positive labels in test | Brier skill vs base rate |
|---|---|---|---|---|
| 1 day | 0.794 | 0.769 | 345 | +2.2% |
| 7 days | 0.692 | 0.677 | 1,721 | +3.5% |
| 30 days | 0.618 | 0.592 | 5,106 | +3.4% |

The model has real but modest discrimination, and most of it comes from pool age alone. In the higher-risk bins the observed rate
is above the prediction (7-day horizon, predicted 10 to 20%: 16.8% observed against 12.6% predicted), so the model underestimates tail risk.
The "all features" variant scores higher (AUC 0.846 / 0.706 / 0.624) but uses snapshot liquidity, which leaks the future for rugged
pools, so the app does not use it. Dropping the snapshot security flags as well gives about the same AUCs (0.801 / 0.696 / 0.619), so
those headline AUCs are not inflated by them. The model **under-predicts for pools that have gone quiet**: pools silent 1-3 / 4-7 / 8-13
days died within 7 days 12.1% / 18.3% / 25.5% of the time against a mean prediction of about 2-3%
([METHODOLOGY](docs/METHODOLOGY.md#known-limitations-of-the-death-model)); the Risk Card therefore checks dead and silent pools directly.

**Backtest: naive vs honest.** Across a pre-declared grid of 192 settings (entry age x min volume x hold x exits), out-of-time window
2026-01-09 to 2026-12-06, 10% of equity per trade, honest costs from the Jupiter-calibrated cost model (backtest `bt3`):

- Median total return: naive **-3.0%**, honest **-76.3%**. Honest was worse than naive in **192 of 192** settings (by at least 25 points in 188) and positive in only 3.
- Naive looked strongly profitable (at least +20%) in 45 of 192 settings. The median share of honest trades in pools that are dead by the end of the data is 74%.
- Representative setting (median of those 45): buy pools with at least $20k volume in the 24h up to their 2nd day, hold 30 days, no TP/SL.
  Test window: naive **+116.3%** (38 trades) vs honest **-90.6%** (81 trades, 77.8% in dead pools). Full timeline: naive +746% vs honest -99.8%.
- Switching honest costs from constant product (bt2) to the calibrated model (bt3) moved the median honest return from -78.5% to -76.3%;
  no conclusion changed ([before/after table](docs/METHODOLOGY.md#liquidity-and-costs-judgement-calls)).

**Survival filter vs a random placebo.** The filter skips entries whose predicted 7-day death probability exceeds a threshold (the
pre-declared primary threshold is 0.1). A filter that trades less also pays fewer costs, so each filter is compared with 10 random filters that keep
the same share of signals:

| maxP7d | beats unfiltered honest | beats placebo median |
|---|---|---|
| 0.2 | 142 / 192 | 132 / 192 |
| **0.1 (primary)** | 182 / 192 | **97 / 192** |
| 0.05 | 191 / 192 | 168 / 192 |

**At the pre-declared cutoff (0.1) the survival filter does not reliably beat a random placebo**: it wins in 97 of 192 settings, about half.
It beats the placebo in most settings only at the strict 0.05 cutoff, which keeps about a quarter of the signals. In the representative setting the
filtered result at 0.1 is -71.5% against a placebo median of -86.2%, and at 0.05 it is -38.1% against -66.4%; both still lose most of the capital. We do not claim that the model makes
this strategy profitable. What the data supports is that the survivorship gap is large and robust, and that the model's own contribution is small.

**The filter results above have lookahead and should not be read as evidence.** The filter's model is trained only on data before the
split, but its token security inputs (top-10 holder share, mint and freeze authority) were read at snapshot time (2026-12-06) and applied to every
past day. Re-running the sweep with those inputs removed (under bt2's constant-product costs; not re-run for bt3), "beats placebo" became 119 / 127 / 68 of 192
at maxP7d 0.2 / 0.1 / 0.05 (instead of bt2's 128 / 83 / 166) and the median filter improvement dropped from 13.0 pp to 3.9 pp (bt3 with security: 15.0 pp); at 0.05 the keep/skip decision flips for 64 of 128
test signals on the security values alone. The published numbers are left as computed and documented in [METHODOLOGY](docs/METHODOLOGY.md#lookahead-in-the-survival-filter).

## Limitations and caveats

- **Survivorship in the listing itself.** Pools come from CoinGecko's megafilter by age cohort (3,160 pools). We cannot tell how many
  dead pools the index no longer lists, so the true graveyard is probably larger and our survival curves are likely optimistic.
  459 pools were excluded from the model: 60 with a major base token, 128 whose first candle is more than 30 days after creation, 271 that were never active.
- **The death definition is ours.** Death = a daily close at or below 5% of the running peak that never recovers above 10% of that peak, or no day with
  at least $100 of volume for 14 days. Inactivity is the larger cause (1,213 vs 1,001 crashes). Launchpad bonding-curve pools that graduate to another pool
  are treated as censored by a heuristic (last close near the peak and at least 5x the first open), which can misclassify.
- **No reserve history, so liquidity is a proxy.** The snapshot has only the latest TVL per pool. Historical liquidity is a constant-product proxy anchored
  at the end of the data and floored by trailing volume. For that reason the default model masks liquidity features and the backtest filters entries on trailing volume.
  Backtest costs use the per-DEX model calibrated on today's Jupiter quotes, applied to past bars; it is rough for Meteora DLMM pools and
  cannot see pools whose reported reserve is not tradable depth.
- **Security flags are a snapshot (lookahead).** Mint and freeze authority and holder concentration are read once, at snapshot time, and applied to the pool's
  whole history, in training and in the out-of-time survival filter. See *Honest numbers* for what that does to the filter result.
- **Funding intervals are assumed.** CoinGecko reports a funding rate per contract but not its interval. We assume 8h everywhere except Hyperliquid (1h, inferred from
  its baseline rate). The exchange endpoint rounds funding to 3 decimals, so small rates have coarse APR resolution. xStocks premiums compare the onchain
  price with the CoinGecko aggregate, not with the stock, and corporate actions can show up as a persistent premium.
- **Backtest conventions.** Take-profit and stop fill at their levels (at the open on a gap); a stop is assumed to fill first when a bar touches both levels;
  a forced death exit uses the death day's close, which can be better than holding. **Death exits are dated with hindsight**: the crash rule needs the
  price never to recover later, and the inactivity rule needs 14 silent days, so honest mode exits on a day a live trader could not yet know the pool
  was dead (up to 14 days early for inactivity). METHODOLOGY's "death exits save $6.8k" depends on this. One snapshot, one market regime and a small parameter grid.
  METHODOLOGY.md documents the bt1 reserve-proxy lookahead that was found and fixed.
- **Risk Card assumptions.** The win probability and payoff behind the size cap are illustrative assumptions (stated on the card), not estimates from data.
  They cap the size at about 5% of bankroll at most, so the default size is $25 on a $1,000 bankroll; a larger size reads "CAUTION: size $X above the
  illustrative Kelly cap of $Y". Pools whose two sides are both majors (e.g. SOL/USDC) get no death probabilities (n/a) and a cost-only verdict.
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
| ![Receipts](docs/screenshots/07-receipts.png) | |

More: [Wallet Autopsy](docs/screenshots/04-autopsy.png), [LP Lab](docs/screenshots/05-lp-lab.png), [Hedge & RWA](docs/screenshots/06-hedge.png).

## Attribution

Data provided by [CoinGecko](https://www.coingecko.com). Powered by the CoinGecko API.

## License

[MIT](LICENSE)
