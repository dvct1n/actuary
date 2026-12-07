# Backtest methodology (backtest version `bt3`)

This explains what the Graveyard Backtester (`src/lib/core/backtest.ts`, `/api/backtest`, `/backtest`) computes,
which choices are judgement calls, and what changed from the first version (`bt1`) and from `bt2` (bt3 = bt2 with
execution costs from the per-DEX model calibrated on Jupiter quotes instead of constant product; see
[Liquidity and costs](#liquidity-and-costs-judgement-calls)). Every backtest result
records `params.backtestVersion`, so a receipt shows which method produced it.

Scripts that reproduce every number below:

- `npx tsx scripts/diagnose-backtest.ts [...]`: splits the naive-vs-honest gap into its parts.
- `npx tsx scripts/graveyard-story.ts`: runs the parameter sweep behind the demo story and writes
  `data/models/story-latest.json`, which holds every row of the sweep.

## Data

The data is one CoinGecko snapshot (`data/snapshots/2026-12-06.json.gz`, built by `scripts/build-dataset.ts`; not
committed, because raw CoinGecko data is not redistributed): 3,160 Solana pools with daily candles, and
2,690 of them after the universe filters in `lib/server/dataset.ts` (same filters as `scripts/train.ts`).
The hosted backtester serves `data/precomputed/backtest-grid.json.gz` (`scripts/precompute.ts`): the same code run
offline over a fixed parameter grid, with equity curves downsampled to 150 points. Requests snap to the nearest grid
point and the response lists every adjustment. Locally, with a snapshot on disk, every request is computed live. The snapshot
has only the **latest** reserve (TVL) of each pool. There is no reserve history. Candles are shifted from bar open
to bar close, so a signal at time t only uses days that had finished by t.

**Two universe sizes: 2,701 (survival model) vs 2,690 (backtest).** The survival model (`scripts/train.ts`,
`data/models/survival-latest.json`, `nPools: 2701`) and the backtester apply the same exclusion rules, but at a
different step. `train.ts` judges "no candles" on the raw candles, so a pool whose only candle is the daily bar that
was still open at snapshot time stays in. The backtest universe (`getUniverse()` in `lib/server/dataset.ts`) first
drops that still-open bar (`prepareCandles(candles, asOf)`, the same convention live risk cards use) and then
excludes the pool as `noCandles`. 21 pools in the snapshot have only the open bar; 11 of them pass train's other
filters, hence 2,701 − 11 = 2,690. Those 11 pools have no finished day to trade on, so they could never produce a
backtest signal; we document the gap instead of retraining the model (which would change every published
model number for no effect on the backtest).

**Versions in a backtest response.** The top-level `dataVersion` of `/api/backtest` is the snapshot's
`dataVersion` (core `dataVersion()` over all 3,160 pools; the same value as the model's `dataVersion` and
`data/precomputed/dataset-meta.json`). Each result's `universeVersion` is `dataVersion()` over the pools the
backtest actually ran on (the 2,690-pool universe, open bar dropped), so the two hashes differ by design. Grids
written before this field was renamed store it as `result.dataVersion`; `lib/server/precomputed.ts` maps it to
`universeVersion` on load.

## Naive vs honest

The two modes share the same entry signals, exit rules and portfolio. They differ in exactly three switches
(`Variant` in `backtest.ts`):

| switch | naive | honest |
|---|---|---|
| universe | pools alive at the end of the data (`poolDeath(..., asOf = snapshot)`, `COINGECKO_DEATH_CONFIG`) | all pools, graveyard included |
| costs | none | pool fee plus price impact from the per-DEX model calibrated on Jupiter quotes (bt3; bt2 used constant product on the full TVL), on entry and on exit |
| death exits | n/a (survivors never die) | forced exit on the day the pool dies, at that day's close, sold into the remaining liquidity |

A unit test (`naive and honest share entry signals`) checks this: every naive trade appears in honest with the
same entry and exit, and every honest-only signal comes from a pool that is dead by the end of the data.
`scripts/diagnose-backtest.ts` runs the same check on real data. Result: 67/67 identical.

Two different "dead" metrics are reported:

- `deadTradesPct`: the pool died **at or before the trade's exit**. This is a position stuck in a dead pool.
- `graveyardTradesPct`: the pool is **dead by the end of the data**, whenever it died. This counts the trades
  that a survivors-only backtest never sees.

The two can be far apart. With a stop-loss, most graveyard pools are sold on the way down, weeks before the
death rule triggers. bt1 showed only the first metric, which is why "0.9% of trades in dead pools" looked
inconsistent with a −93% result: 94.6% of those trades were in graveyard pools.

## Entry, exits, fills

- Entry happens at the first daily close at which the pool's age is >= `entryAgeDays` (within a 1-day window).
- Entry filter `minVolume24hUsd`: the volume traded in the 24h that closed at the entry time. It is computed only
  from candles at or before entry, so it has **no lookahead**.
- Exits: take-profit is a limit order at entry×(1+TP) and fills at that price, or at the open if the bar gapped up.
  The stop fills at entry×(1−SL), or at the open if the bar gapped down. When one bar touches both levels, the stop
  is assumed to fill first. In honest mode a death is checked **before** the stop: a rug happens in one block, so a
  resting stop does not fill at its level on the death day.
- Forced death exits use the death day's close. That price can be *better* than holding to the horizon, because the
  crash rule requires that the price never recovers above 10% of the peak. So death exits sometimes reduce losses
  (see the ladder below).
- **Death exits are dated with hindsight.** The death day comes from the full data (`poolDeath(..., asOf = snapshot)`):
  the crash rule is only known to hold once the price has *never* recovered above 10% of the peak afterwards, and the
  inactivity rule dates death at the last active day + 1 even though it needs 14 silent days to be observed. A live
  trader could not exit on that day. Two pools identical up to day 11 can get different exits (one is force-sold on day
  11 because only the other recovers on day 12), and an inactivity exit can land 13 days before the rule is observable.
  So honest mode is not lookahead-free at the exit, and every "death exits save $X" figure below depends on this.
  Entry signals and the trailing-volume entry filter use only candles known at the time. Two inputs are snapshot-time
  values, not point-in-time: the execution-cost liquidity is the TVL proxy anchored at the end of the data (see
  [Liquidity and costs](#liquidity-and-costs-judgement-calls)), and the survival filter's token security flags were read
  at snapshot time (see [Lookahead in the survival filter](#lookahead-in-the-survival-filter)).

## Liquidity and costs (judgement calls)

Without a reserve history, the TVL at time t is the constant-product proxy `TVL_t = TVL_snapshot × sqrt(P_t / P_snapshot)`
(`util.reserveAt`). This proxy is exact only if no liquidity was added or removed afterwards. It is anchored at the
end of the data, which has two consequences:

1. **Entry filter leak (bt1 bug).** bt1 filtered entries on `reserveAt(entry) >= minReserveUsd`. In a rug the LP is
   pulled, so the snapshot reserve is tiny and the proxy says the pool was already illiquid at entry. Graveyard pools
   were therefore dropped from the honest universe by information from the future. Example on the snapshot, age-3 entries:
   - Proxy filter at $20k: keeps 482 of the dead pools.
   - Volume filter at $20k (no lookahead): keeps 641.
   - Among dead-pool signals, 432 have a proxy TVL below 1/5 of the volume they traded that very day.

   bt2 filters on trailing volume. `minReserveUsd` is still accepted for compatibility, with a warning in its doc comment.
2. **Cost liquidity.** Execution costs use `util.liquidityEstimate`: the proxy, floored at
   `trailing 24h volume / MAX_DAILY_TURNOVER` with `MAX_DAILY_TURNOVER = 5`. The constant comes from the snapshot
   cross-section: 24h volume / TVL over 295 pools with TVL > $1k has p95 1.9 and p99 6.2. It is a single global
   constant, not per-pool future data. The floor only **raises** the TVL estimate. So it can only *lower* honest-mode
   costs, and it never inflates the graveyard effect. We do not cap the proxy from above. For crashed pools that
   makes the historical TVL large and costs small, which is also favourable to honest mode.

**Cost of a swap (bt3).** Each leg is priced by the same calibrated per-DEX model the Risk Card uses offline
(`impact.calibratedCost`, constants in `core/impact-calibration.ts`; see [Cost model vs Jupiter](#cost-model-vs-jupiter)):
the entry is a buy of the position size on the buy curve, the exit a sell of the position's mid value at the exit price
on the sell curve, both against the cost liquidity above. Per DEX family, with s = size / liquidity:
u = a·s^b, impact = u / (1 + u), cost = 1 − (1 − fee)(1 − impact). Constant-product pools (Raydium AMM v4 / CP,
PumpSwap) keep the constant-product curve (a = 2(1 − fee), b = 1); concentrated-liquidity and DLMM pools use the fitted,
deeper curves; the concentrated-pool curve also takes the turnover term from the entry's trailing 24h volume (no
lookahead). pump.fun bonding-curve pools use the exact virtual-reserve curve at the bar's price. The fee f is the pool's
fee tier from CoinGecko (`PoolRecord.feeTierPct`) when present, else the calibration's per-DEX median taker fee
(`calibratedFeePct`: e.g. Raydium AMM v4 0.25%, PumpSwap 0.30%, Meteora DLMM 0.15%, DAMM v2 0.90%, pump.fun 1.28%),
else **`DEFAULT_FEE_PCT` = 0.25%** (`core/cost.ts`). bt2's pure constant-product costs (`cost.swapCost` on the full
liquidity, fee tier or 0.25%) are still available with `costModel: "constant-product"`; the hand-checked unit tests use it.
Every computed or applied fee is called `feePct` (percent): the backtest's `PoolCtx.feePct` / `TradePath.feePct`,
`RiskCard.feePct`, the LP Lab's `pool.feePct`.

The calibration was fitted on live pools on 2026-12-07 and is applied to historical bars: it assumes that each DEX's
liquidity shape (how much deeper than constant product it is) was the same in the past as today. It is not
point-in-time, and the backtest does not use the calibration's bands (costs are the central estimate).

**bt2 → bt3, before and after** (same data, same signals, same exits; only the cost model changes; sources:
`npx tsx scripts/diagnose-backtest.ts [...]` and `npx tsx scripts/graveyard-story.ts`, before = bt2 output saved
before the change):

| quantity | bt2 (constant product) | bt3 (calibrated) |
|---|---|---|
| sweep: settings with honest <= naive − 25 pp and >= 30% graveyard trades (ii), of 192 | 192 | 188 |
| sweep: settings with honest total return > 0 | 2 | 3 |
| sweep: median honest test return | −78.5% | −76.3% |
| sweep: median naive test return | −3.0% | −3.0% |
| sweep: filter beats placebo median, maxP7d 0.2 / 0.1 / 0.05 | 128 / 83 / 166 | 132 / 97 / 168 |
| sweep: median filter improvement over unfiltered honest | 13.0 pp | 15.0 pp |
| diagnose defaults (age 3, $20k, hold 14, TP50/SL20, full timeline), signal level: AMM cost step | −$32,932 | −$30,264 |
| same, honest total at signal level | −$53,465 | −$50,797 |
| same, survivors + costs, fixed $1,000 portfolio | −46.0% | −29.6% |
| same, honest, fixed $1,000 portfolio (trades taken) | −90.8% (116) | −91.6% (121) |
| same, honest, 10% of equity | −96.5% | −96.4% |
| same, median entry / exit cost per trade | 1.7% / 1.9% | 1.7% / 1.7% |
| bt2 representative (age 2, ≥ $50k, hold 30, no exits), test window honest | −90.0% (78 trades) | −88.8% (78 trades) |
| same setting, signal-level AMM cost step | −$16,658 | −$15,352 |
| bt3 representative (age 2, ≥ $20k, hold 30, no exits), test window honest | −93.2% (81 trades) | −90.6% (81 trades) |
| same setting, full timeline honest | −98.8% | −99.8% |

Reading: the calibrated model is cheaper on concentrated-liquidity and DLMM pools and dearer on DAMM v2 and pump.fun
curves (higher fees), so most honest results move by a few points and none of the conclusions change: honest stays far
below naive in 188 of 192 settings (192 of 192 still have honest below naive), and the graveyard, not costs, drives the
gap in the representative setting. The 4 settings that leave pattern (ii) still lose to naive by less than 25 pp. Two
things this does not fix: costs are priced on `liquidityEstimate` (a reserve proxy), not on a historical reserve; and a
CoinGecko reserve that is not tradable depth at all ([pathological pools](#cost-model-vs-jupiter)) is invisible to any
TVL-based model.

## Portfolio and sizing

- Start with $10,000 in cash. Signals are processed in time order, and cash is released at each exit.
- **bt2 and bt3 sizing: each trade is 10% of current marked-to-market equity** (`positionFrac`). A trade is skipped when cash
  is short (about 10 concurrent positions at most). bt1 used a fixed $1,000 per trade. On a shrinking account, that
  silently raises leverage, and the account ran out of cash early. In the bt1 run below, honest took only 112 of 549
  signals and stopped trading in August 2024, while naive traded for three years. Fixed sizing is still available
  through `positionUsd`.
- Equity curve: daily mark-to-market at the latest close (mid, without exit costs). `totalReturnPct` = final
  equity / start − 1. After the last exit, final equity is exactly start + Σ trade P&L. A unit test checks this,
  and the diagnose script checks it on real data.
- `cvar95Pct` is the expected shortfall of **per-trade** returns (worst 5%). `maxDrawdownPct` is computed on the
  daily equity curve. `avgTradeReturnPct` is the equal-weight mean trade return. A few multi-x winners dominate it,
  so it can be positive while the compounded portfolio loses money.

## Survival filter (out of time)

`lib/server/split.ts` trains the survival model only on data up to `splitT` (70% of the timeline, 2026-01-09).
It uses the same recipe as `scripts/train.ts`, with liquidity features masked. The backtest then enters only at or
after `splitT`, and the core refuses a model trained past `startT`. The filter skips entries whose predicted p7d
exceeds `maxP7d`.

**A filter that trades less also pays less in costs.** "Filtered beats unfiltered" is therefore not evidence of skill
by itself. `scripts/graveyard-story.ts` also runs 10 random ("placebo") filters for each setting. Each placebo keeps
the same share of signals, and the model is credited only when it beats the placebo median.

### Lookahead in the survival filter

Only the liquidity features are masked. `computeFeatures` also uses the token's top-10 holder share and its mint and
freeze authority flags, and the snapshot holds only the values read on 2026-12-06. Training and the out-of-time filter
apply those values to every past day, so the filter sees information from the end of the data. The same candles give
p7d 1.6% or 6.3% depending only on the snapshot security values, and at maxP7d 0.05 the keep/skip decision flips for 64
of 128 test signals.

Re-running the sweep with the security features removed (same split, same placebos; an interrogation repro, not a
committed script; run under bt2 and not re-run for bt3, so the left column is the bt2 sweep):

| | with snapshot security (bt2 sweep) | without security (bt2) |
|---|---|---|
| filter beats unfiltered honest, maxP7d 0.2 / 0.1 / 0.05 | 139 / 182 / 191 | 136 / 150 / 186 |
| filter beats placebo median, maxP7d 0.2 / 0.1 / 0.05 | 128 / 83 / 166 | 119 / 127 / 68 |
| median filter improvement over unfiltered honest | 13.0 pp | 3.9 pp |

The published story numbers are kept as computed, but **the filter results are not evidence that the model adds value**:
they move a lot with inputs that a live trader would not have had. The out-of-sample AUCs are not inflated by this (a
no-security ablation gives 0.801 / 0.696 / 0.619 against the published 0.794 / 0.692 / 0.618).

## Diagnosis of the bt1 result (−7% naive vs −93% honest)

Parameters: `minReserveUsd 20,000, entryAgeDays 3, holdDays 14, TP 50%, SL 20%`, full timeline,
bt1 settings (sqrt-proxy costs, fixed $1,000). Source: `npx tsx scripts/diagnose-backtest.ts`.

Signal level (every signal at $1,000, no cash limit). Each step adds one effect:

| step | signals | mean trade | total P&L | step effect |
|---|---|---|---|---|
| naive (survivors, no costs) | 67 | −1.1% | −$714 | |
| + graveyard pools | 549 | −2.4% | −$13,113 | −$12,399 |
| + death exits | 549 | −3.7% | −$20,533 | −$7,420 |
| + AMM costs = honest | 549 | −10.9% | −$59,967 | −$39,435 |

P&L attribution of the honest bt1 portfolio ($10,000 start, fixed $1,000, 112 trades taken):

| component | USD | % of capital |
|---|---|---|
| price P&L, pools alive at end (6 trades) | +$16 | +0.2 |
| price P&L, pools dead by end (106 trades) | −$2,114 | −21.1 |
| entry + exit fee & impact | −$7,200 | −72.0 |
| total | −$9,297 | −93.0 |

Reading:

- The −93% is real arithmetic. It comes from about 6.4% round-trip costs on $1,000 positions in $20–60k pools,
  paid on 112 trades. The account ran out of cash after 112 of 549 signals, by August 2024.
- The graveyard was **not** small. 94.6% of honest trades were in pools that are dead today. The 0.9% figure counted
  only deaths *during* a trade.
- The bt1 reserve filter also hid part of the graveyard, by lookahead.

## Story

See `data/models/story-latest.json` (`distribution`, `summaryStats`, `representative`) for the numbers. The sweep
covers 192 natural settings: entry age {1,2,3,7} days × min 24h volume {$5k,$20k,$50k,$100k} × hold {3,7,14,30} days ×
exits {none, TP100/SL50, TP50/SL20}. The pattern thresholds were fixed before the sweep was run.

Sweep distribution, out-of-time test window (entries 2026-01-09 to 2026-12-06), bt3:

| pattern | settings (of 192) |
|---|---|
| (i) naive total return >= +20% | 45 |
| (ii) honest <= naive − 25 pp and >= 30% of honest trades in graveyard pools | 188 |
| (i) and (ii) | 45 |
| honest total return > 0 | 3 |
| (iii) filter beats unfiltered honest: maxP7d 0.2 / 0.1 / 0.05 | 142 / 182 / 191 |
| (iii*) filter also beats the placebo median: maxP7d 0.2 / 0.1 / 0.05 | 132 / 97 / 168 |
| (i)+(ii)+(iii*): maxP7d 0.2 / 0.1 / 0.05 | 31 / 30 / 42 (of 45) |

Medians across all 192 settings: naive −3.0%, honest −76.3%, graveyard share of honest trades 74%. (bt2, with
constant-product costs: (ii) 192, honest > 0 in 2, (iii*) 128 / 83 / 166, (i)+(ii)+(iii*) 29 / 27 / 41, median honest
−78.5%.)

So the survivorship pattern is robust: honest is below naive in **every** setting, and at least 25 pp below in 188 of
192. A strongly profitable naive backtest is *not* typical. It shows up in 45 of 192 settings, mostly with long holds
and no stops.

The survival filter improves the honest result in most settings. Against a same-size random filter, the improvement
is clear only at the strict threshold (maxP7d 0.05, which keeps about a quarter of the signals: 168/192). At the
pre-declared primary threshold 0.1 it is close to chance (97/192). Both readings use snapshot-time security data (see
[Lookahead in the survival filter](#lookahead-in-the-survival-filter)); without it the 0.05 result fell to 68/192 in
the bt2 ablation.

Representative setting: the median member of the (i)+(ii) group, not the most dramatic one. Under bt3 it is
**buy pools that traded ≥ $20k in the 24h up to their 2nd day, hold 30 days, no TP/SL** (under bt2 it was the same
setting with ≥ $50k; the group is the same 45 settings, the median member moved because honest results moved):

| test window | return | max DD | CVaR95 (per trade) | trades dead in trade / in graveyard | trades |
|---|---|---|---|---|---|
| naive | +116.3% | 66.4% | 86.5% | 0% / 0% | 38 |
| honest | −90.6% | 94.7% | 99.2% | 29.6% / 77.8% | 81 |
| honest + filter (maxP7d 0.1) | −71.5% (placebo median −86.2%) | 93.2% | 99.9% | 26.3% / 75.4% | 57 |
| honest + filter (maxP7d 0.05) | −38.1% (placebo median −66.4%) | 83.5% | 97.2% | 17.1% / 68.6% | 35 |

Over the full timeline, the same setting gives naive +746% (65 trades) against honest −99.8% (307 trades, 90.5% in
graveyard pools). For this setting, the gap is mostly the graveyard itself. At the signal level ($1,000 per signal,
175 signals), adding the graveyard costs −$46.3k, the AMM costs −$29.4k, and death exits *save* $6.8k. Reproduce with
`npx tsx scripts/diagnose-backtest.ts --minVolume24hUsd=20000 --entryAgeDays=2 --holdDays=30 --tp=0 --sl=0 --testWindow`.

The bt2 representative (≥ $50k) under bt3: naive +142.8%, honest −88.8% (78 trades), filter 0.1 −73.5% (placebo
−61.8%), filter 0.05 −45.3% (placebo −51.0%); full timeline naive +1,463% vs honest −99.1%.

## Cost model vs Jupiter

Source: `npx tsx scripts/jupiter-benchmark.ts` (quotes only, Jupiter lite-api, about 1 request per second; the
script's header lists the exact commands of both runs and of the merged analysis). Aggregates, the fitted calibration,
held-out metrics and the pool list (address, DEX, split, sizes) are in `data/benchmarks/jupiter-2026-12-07.json`
(run 1) and `data/benchmarks/jupiter-2026-12-07-run2.json` (runs 1 + 2 merged; this one ships the calibration). The raw
quotes and CoinGecko reserves stay in a scratch folder.

### Sample

Two runs on 2026-12-07, a few hours apart (SOL at $62.71 and $61.82):

- **Run 1** (1,472 Jupiter requests): 137 live Solana pools from CoinGecko's megafilter, 7 DEX ids (raydium,
  raydium-clmm, orca, meteora, meteora-damm-v2, pumpswap, pump-fun) x 5 reserve buckets ($10k-50k up to $5M-50M), 24h
  volume >= $1k, one side SOL or USDC. 99 could be quoted on the pool itself (31 times Jupiter routed through another
  pool of the same DEX, 7 times no route). Buys of $10 to $100k.
- **Run 2** (1,620 requests): 184 more pools, aimed at the families run 1 was thin on: Meteora DLMM (16 per bucket
  pass, plus DLMM Pro), DAMM v2, pump.fun bonding curves (reserve buckets from $2k), and DEXes run 1 did not sample
  (PancakeSwap v3, Byreal, FluxBeam, Saros DLMM, Raydium Launchlab, Meteora DBC), plus a few pools of the run-1 DEXes.
  Buys up to **$1M** on the pool (sizes above 50% of the reserve skipped) and $100 / $10k / $1M via the best route. 128
  pools quoted both ways, 12 buy-only (Jupiter quotes buys into pump.fun bonding curves but no sells), 32 routed via
  another pool, 12 not routed.
- **Stability requote** (160 requests): 30 run-1 pools quoted again at $1k and $10k in run 2.

Merged: **239 pools with points, 2,254 points** (1,585 on the pool itself, 669 via the best route). 13 pools are
pathological (below) and excluded from fitting and metrics, which leaves **226 pools**: constant product 44,
concentrated 68, DLMM 43, DAMM 39, bonding curves 32. By Jupiter label: Meteora DLMM 41 (+ DLMM Pro 1, Saros DLMM 1),
Meteora DAMM v2 37 (+ DAMM v1 4), Pump.fun 25 and Pump.fun Amm 23, Raydium CLMM 30, Whirlpool 28, Raydium 18, Raydium
CP 9, Byreal 7, FluxBeam 5, Raydium Launchlab 4, PancakeSwap 3, Meteora DBC 3.

**Split.** Test pools are chosen by the same address hash as run 1 (fixed before any fitting; run 1's test pools
stay test): **78 test pools** (constant product 17, concentrated 23, DLMM 13, DAMM 16, bonding 9). The other pools are
split again by a second hash into **104 fit** pools (curves) and **44 calibration** pools (bands).

### What is measured

For each pool: a $1 buy and the matching sell restricted to the pool (`onlyDirectRoutes=true` and
`dexes=<the DEX's Jupiter labels>`; every quote's route must be one hop whose `ammKey` is the pool). They give the
fee-free mid m = sqrt(buy rate / sell rate) and the one-way taker fee 1 − sqrt(buy rate x sell rate). Then buys and
sells of increasing USD size on the pool, and buys via Jupiter's default best route. Per point:

- impact = 1 − rate / rate of the $1 quote on the same pool (the fee cancels; this is what `priceImpactPct` models);
- all-in cost = 1 − output value at m / input value (fee + impact; what `slippagePct` models).

Buy-only pools have impact but no mid, so no all-in cost. Quotes were taken within seconds of each other but not in
one block, so busy pools add some noise.

### Model

`src/lib/core/impact.ts`, constants generated into `impact-calibration.ts` (version `jupiter-2026-12-07-r2`). Per DEX
family (constant product: Raydium AMM v4 / CP, PumpSwap, FluxBeam; DAMM: Meteora DAMM v1/v2; concentrated: Raydium
CLMM, Orca Whirlpool, PancakeSwap v3, Byreal; DLMM: Meteora DLMM / DLMM Pro, Saros DLMM; bonding curves: pump.fun,
Raydium Launchlab, Meteora DBC), with s = size / TVL:

    u = a * s^b,   impact = u / (1 + u),   all-in = 1 − (1 − fee) (1 − impact)

Impact never decreases with size and never exceeds 100%, for buys and sells and every depth model, up to $10M on a
$2M pool (unit-tested). Constant
product on the full TVL is the case a = 2(1 − fee), b = 1. Per family the curve is either that (`cp`) or a robust
least-squares fit of a, b in log(impact + 0.02pp), separately for buys and sells, whichever had the lower 5-fold
out-of-fold error on the fit pools. Fitted on the 104 fit pools only:

| family | curve | buy a, b | sell a, b | fee (fit-pool median) | fee p10-p90 | fit pools |
|---|---|---|---|---|---|---|
| constant product | cp | 1.994, 1 | 1.994, 1 | 0.30% | 0.25-1.55% | 18 |
| DAMM | cp | 1.982, 1 | 1.982, 1 | 0.90% | 0.25-2.70% | 13 |
| concentrated | power + turnover | 0.338, 1.08 | 0.468, 1.075 | 0.05% | 0.01-0.21% | 32 |
| DLMM | power | 0.517, 1.19 | 0.105, 1.025 | 0.15% | 0.03-1.01% | 21 |
| bonding curves (no token price) | power | 0.863, 1.02 | 1.193, 1.035 | 1.28% | 1.26-2.61% | 19 |
| other DEXes (global fallback) | cp | 1.995, 1 | 1.995, 1 | 0.25% | | |

Additions in r2 (each is in the held-out numbers below):

- **Turnover term** (concentrated pools): u is multiplied by e^c · T^γ with T = 24h volume / TVL clamped to the fit
  pools' p5-p95 (0.068 to 31); c = 0.242, γ = −0.345 (a pool that trades more of its TVL per day is deeper than its
  TVL says). It was kept only where it lowered the out-of-fold error.
- **pump.fun exact curve.** A pump.fun bonding curve is constant product on *virtual* reserves: the token side carries
  279.9M virtual tokens beyond the real ones. With the token's USD price p from CoinGecko, the curve's depth is
  reserve + 279,900,000 · p, so a buy's impact follows exactly from the reserve and the price, with the protocol fee of
  1.25% (measured 1.25-1.28%). A buy larger than the curve's remaining tokens returns 100%. Nothing is fitted. When the
  price is missing, the bonding-curve power fit above is used.
- **Measured fee.** The live Risk Card measures the pool's own taker fee from a $1 round trip on the pool (below) and
  uses it instead of the family median; the table reports both.
- **Pool anchor.** The live card also takes one on-pool buy near 1% of TVL (`probeAnchorUsd`: 1% of the reserve, from
  $10 to $1M) and scales the family curve's exponent b through it: u(X) = u(anchor) · (X / anchor)^b. Anchors with
  impact below 0.02% are ignored (noise).

**Bands (split conformal).** The 90% band of a prediction is [pred · e^q5, pred · e^q95] in log(x + 0.02pp), where q5 and
q95 are the order statistics floor((n+1)·0.05) and ceil((n+1)·0.95) of the residuals log((meas + eps) / (pred + eps))
on the 44 calibration pools, which the curves never saw. Cells are family x trade-size bucket (< 0.1%, 0.1-1%, 1-10%,
>= 10% of TVL); a cell with fewer than 30 residuals or fewer than 8 pools is pooled to the family, then to all families.
There are separate bands for impact, all-in cost with the family's default fee, all-in cost with a measured fee, the
pool-anchored model and the pump.fun curve (which uses every non-test pump.fun pool, since nothing is fitted). On the
calibration pools themselves coverage is 92% (impact) and 92% (all-in).

**Revisions after the first look at the test set.** The first evaluation of r2 on the test pools gave impact / all-in
band coverage of 84% / 87% overall, bonding 76% / 64%, concentrated 89% / 84%, constant product 99% / 99%, DAMM 61%
/ 73%, DLMM 84% / 97%, and 74% for all-in with a measured fee. After that look we (1) clamped the turnover term to the
fit pools' range, because it extrapolated badly on very large, low-turnover concentrated pools; (2) added the separate
measured-fee all-in band; (3) gave the pump.fun curve band all non-test pump.fun pools (it had only 16 residuals); and
(4) required 8 pools per conformal cell. The numbers below are after those changes. They are therefore not a fully
untouched test: the test set informed four design choices, though no constant was fitted on it.

### Held-out results

78 test pools, never used for fitting or bands. **old** = constant product on TVL/2 with a 0.25% fee (bt2's curve and the
first app version); **prev** = the first calibration (r1, run-1 train pools, out-of-fold bands); **new** = r2 as the app
runs it without a live quote (family curve or pump.fun curve, family default fee). pp = percentage points; log ratio =
|ln((pred + 0.02) / (meas + 0.02))|; band coverage = share of measurements inside the 90% band.

Price impact, on the pool itself:

| group | points (pools) | median abs error, pp (old / prev / new) | median bias, pp (old / prev / new) | median log ratio (old / prev / new) | within 2x (old / prev / new) | band coverage (prev → new) |
|---|---|---|---|---|---|---|
| all | 554 (78) | 0.076 / 0.025 / 0.021 | 0.017 / 0.000 / 0.000 | 0.20 / 0.08 / 0.06 | 62% / 70% / 75% | 83% → 85% |
| constant product | 139 (17) | 0.002 / 0.002 / 0.002 | 0.000 / 0.000 / 0.000 | 0.00 / 0.00 / 0.00 | 99% / 99% / 99% | 94% → 99% |
| DAMM | 116 (16) | 0.041 / 0.043 / 0.041 | 0.006 / 0.003 / 0.003 | 0.02 / 0.02 / 0.02 | 90% / 90% / 90% | 47% → 61% |
| concentrated | 161 (23) | 0.201 / 0.035 / 0.046 | 0.183 / 0.000 / 0.000 | 1.25 / 0.45 / 0.51 | 39% / 60% / 61% | 94% → 89% |
| DLMM | 93 (13) | 0.939 / 0.439 / 0.475 | 0.453 / −0.162 / −0.124 | 1.40 / 1.34 / 1.09 | 23% / 37% / 35% | 87% → 84% |
| bonding curves (pump.fun, Launchlab, DBC) | 45 (9) | 4.159 / 4.171 / 0.059 | 2.318 / 2.324 / −0.046 | 0.79 / 0.79 / 0.06 | 36% / 36% / 96% | 93% → 96% |
| run 1 test pools | 231 (30) | 0.034 / 0.011 / 0.012 | 0.005 / 0.000 / 0.000 | 0.06 / 0.03 / 0.03 | 64% / 76% / 78% | 85% → 86% |
| run 2 test pools | 323 (48) | 0.121 / 0.066 / 0.035 | 0.039 / 0.001 / 0.000 | 0.33 / 0.20 / 0.07 | 60% / 66% / 73% | 82% → 85% |
| size < 0.1% of TVL | 182 (74) | 0.005 / 0.002 / 0.002 | 0.003 / 0.000 / 0.000 | 0.11 / 0.04 / 0.05 | 71% / 87% / 86% | 85% → 85% |
| size 0.1-1% of TVL | 141 (77) | 0.211 / 0.022 / 0.018 | 0.080 / 0.001 / 0.000 | 0.60 / 0.42 / 0.23 | 52% / 60% / 68% | 84% → 87% |
| size 1-10% of TVL | 136 (74) | 1.420 / 0.216 / 0.173 | 0.677 / −0.002 / −0.010 | 0.28 / 0.22 / 0.08 | 55% / 60% / 68% | 79% → 82% |
| size >= 10% of TVL | 95 (52) | 2.954 / 1.360 / 0.500 | 1.154 / 0.006 / −0.052 | 0.07 / 0.09 / 0.02 | 67% / 66% / 75% | 84% → 87% |
| $100k | 51 (31) | 1.052 / 0.114 / 0.380 | 0.924 / −0.003 / −0.010 | 0.23 / 0.09 / 0.04 | 61% / 63% / 65% | 86% → 90% |
| $1M | 3 (3) | 13.545 / 1.679 / 6.501 | 13.545 / 1.679 / 6.501 | 5.85 / 3.78 / 5.12 | 0% / 0% / 0% | 33% → 33% |
| buys | 328 (78) | 0.063 / 0.019 / 0.013 | 0.025 / 0.001 / 0.000 | 0.26 / 0.08 / 0.05 | 62% / 70% / 78% | 84% → 88% |
| sells | 226 (73) | 0.112 / 0.041 / 0.050 | 0.005 / −0.001 / −0.003 | 0.15 / 0.08 / 0.09 | 62% / 69% / 71% | 82% → 81% |

All-in cost (fee + impact), on the pool itself:

| group | points (pools) | median abs error, pp (old / prev / new) | median bias, pp (old / prev / new) | median log ratio (old / prev / new) | within 2x (old / prev / new) | band coverage (prev → new) | new with measured fee: error, pp / band coverage |
|---|---|---|---|---|---|---|---|
| all | 545 (76) | 0.429 / 0.223 / 0.188 | 0.001 / −0.022 / −0.038 | 0.50 / 0.51 / 0.37 | 55% / 62% / 65% | 74% → 88% | 0.021 / 90% |
| constant product | 139 (17) | 0.047 / 0.002 / 0.002 | −0.046 / 0.000 / −0.001 | 0.01 / 0.00 / 0.00 | 96% / 96% / 96% | 88% → 99% | 0.002 / 99% |
| DAMM | 116 (16) | 0.995 / 0.752 / 0.698 | −0.726 / −0.033 / −0.131 | 0.27 / 0.23 / 0.25 | 64% / 77% / 76% | 41% → 73% | 0.040 / 71% |
| concentrated | 161 (23) | 0.394 / 0.161 / 0.148 | 0.363 / −0.036 / −0.001 | 1.63 / 0.79 / 0.86 | 22% / 42% / 42% | 86% → 84% | 0.046 / 94% |
| DLMM | 93 (13) | 0.986 / 0.673 / 0.632 | 0.429 / −0.673 / −0.593 | 1.02 / 1.49 / 1.12 | 34% / 24% / 33% | 82% → 97% | 0.474 / 90% |
| bonding curves (pump.fun, Launchlab, DBC) | 36 (7) | 3.179 / 3.191 / 0.545 | 1.042 / 1.047 / −0.338 | 0.49 / 0.49 / 0.11 | 67% / 67% / 94% | 56% → 86% | 0.147 / 94% |
| run 1 test pools | 231 (30) | 0.283 / 0.082 / 0.107 | 0.000 / −0.008 / −0.017 | 0.52 / 0.48 / 0.40 | 52% / 60% / 62% | 80% → 92% | 0.012 / 92% |
| run 2 test pools | 314 (46) | 0.644 / 0.388 / 0.249 | 0.008 / −0.070 / −0.052 | 0.49 / 0.51 / 0.35 | 57% / 63% / 67% | 70% → 85% | 0.040 / 88% |
| size < 0.1% of TVL | 180 (72) | 0.196 / 0.042 / 0.047 | 0.000 / 0.000 / 0.000 | 0.62 / 0.64 / 0.53 | 51% / 55% / 56% | 72% → 80% | 0.002 / 96% |
| size 0.1-1% of TVL | 139 (75) | 0.583 / 0.199 / 0.178 | 0.000 / −0.077 / −0.066 | 0.81 / 0.57 / 0.50 | 42% / 57% / 64% | 71% → 89% | 0.018 / 88% |
| size 1-10% of TVL | 134 (72) | 1.720 / 0.689 / 0.600 | 0.147 / −0.042 / −0.053 | 0.38 / 0.24 / 0.23 | 61% / 70% / 73% | 76% → 93% | 0.178 / 87% |
| size >= 10% of TVL | 92 (50) | 2.702 / 1.658 / 1.115 | 0.318 / −0.018 / −0.274 | 0.09 / 0.08 / 0.04 | 72% / 70% / 73% | 80% → 95% | 0.549 / 84% |
| $100k | 50 (30) | 1.138 / 0.133 / 0.292 | 0.943 / −0.001 / −0.009 | 0.19 / 0.07 / 0.03 | 60% / 62% / 62% | 90% → 94% | 0.386 / 90% |
| $1M | 3 (3) | 13.751 / 1.705 / 6.518 | 13.751 / 1.705 / 6.518 | 5.64 / 3.53 / 4.72 | 0% / 0% / 0% | 33% → 33% | 6.500 / 33% |
| buys | 319 (76) | 0.363 / 0.212 / 0.149 | 0.009 / −0.006 / −0.010 | 0.53 / 0.54 / 0.38 | 54% / 61% / 64% | 73% → 86% | 0.013 / 93% |
| sells | 226 (73) | 0.525 / 0.243 / 0.269 | 0.000 / −0.049 / −0.068 | 0.44 / 0.45 / 0.35 | 56% / 62% / 66% | 76% → 90% | 0.050 / 85% |

All-in cost of Jupiter's best route (buys; what a trader actually pays): 222 points (76 pools), median abs error
0.413 / 0.129 / 0.139 pp, within 2x 45% / 59% / 59%, band coverage 69% → 84% (the best route can beat the pool); with a
measured fee 0.032 pp.

**Pool-anchored model** (test buys, one anchor per pool, evaluated on the pool's other buys; family curve → anchored):

| family | points | median abs error, pp | median log ratio | within 2x | anchored band coverage |
|---|---|---|---|---|---|
| all | 204 | 0.009 → 0.005 | 0.048 → 0.031 | 81% → 91% | 90% |
| constant product | 61 | 0.001 → 0.001 | 0.005 → 0.006 | 100% → 97% | 100% |
| DAMM | 50 | 0.010 → 0.003 | 0.027 → 0.008 | 88% → 94% | 82% |
| concentrated | 50 | 0.022 → 0.007 | 0.392 → 0.113 | 72% → 100% | 100% |
| DLMM | 38 | 0.061 → 0.043 | 0.615 → 0.404 | 53% → 66% | 68% |
| bonding | 5 | 1.286 → 0.384 | 0.114 → 0.033 | 100% → 100% | 100% |

**pump.fun curve** (25 pump.fun pools, 100 buy points, 7 of them test pools; nothing fitted): median abs error 0.021 pp,
log ratio 0.010, within 2x 100%. Constant product on the CoinGecko reserve on the same points: log ratio 0.84, within 2x
29%, error 2.08 pp. Per pool, the median log ratio is at most 0.010 on the 9 curves with $50k-250k reserve,
0.004-0.025 on 7 of the 8 curves with $10k-50k (one at 0.12), and 0.16-0.45 on the 8 curves under $10k, where
CoinGecko's reserve or price is probably stale relative to the curve.

**Round trip** (`cost.roundTripCost`). The old function was an *immediate* re-sell of the received tokens into the
pool the buy had just moved, against the pre-trade mid, which made it smaller than the buy alone. It is now "buy now,
sell the received tokens later at the same mid" (a pair of `swapCost` legs, the backtest's structure; the old one is
kept as `immediateRoundTripCost`). On 218 test pool x size pairs (buy and sell of the same USD size on the pool, median
measured round trip 2.68%), median abs error / median bias, pp:

| model | all | constant product | DAMM | concentrated | DLMM | bonding |
|---|---|---|---|---|---|---|
| old `roundTripCost` (immediate) | 2.18 / −2.18 | 3.41 / −3.41 | 8.19 / −8.19 | 0.48 / 0.03 | 1.38 / −1.38 | 49.47 / −49.47 |
| new `roundTripCost` (fee from CoinGecko or 0.25%) | 1.48 / −0.02 | 0.11 / −0.11 | 3.34 / −2.98 | 1.10 / 0.85 | 2.01 / 1.61 | 12.63 / −1.24 |
| `swapCost` pair, 0.25% fee | 0.81 / 0.00 | 0.09 / −0.09 | 1.55 / −1.13 | 0.96 / 0.85 | 2.04 / 1.62 | 5.94 / 2.57 |
| calibrated (`calibratedRoundTripCost`), default fee | 0.74 / −0.27 | 0.05 / −0.05 | 2.16 / −2.12 | 0.32 / −0.01 | 1.33 / −1.19 | 4.20 / −3.80 |
| calibrated, measured fee | 0.19 / −0.03 | 0.02 / −0.02 | 0.18 / −0.12 | 0.12 / 0.00 | 0.68 / −0.58 | 4.19 / −2.77 |

(pairs: 61 / 50 / 61 / 37 / 9; the 9 bonding pairs are Launchlab and DBC curves with a median measured round trip of
50%.)

**Large sizes.** $100k (51 points, 31 pools): impact error 1.052 / 0.114 / 0.380 pp, band coverage 90%. $1M: only 3
points, all in large concentrated pools: the new model *overstates* impact by 6.5 pp at the median (old 13.5, prev 1.7),
band coverage 1 of 3. Size >= 10% of TVL (95 points): 2.954 / 1.360 / 0.500 pp. Treat estimates above $100k as
unvalidated.

**Stability.** 24 of the 30 requoted run-1 pools were quoted both times, hours apart (88 points): impact changed by a
median 0.024 pp (log ratio 0.020, within 2x 91%, Spearman 0.95), all-in by 0.024 pp, the measured fee by a median
0.0001 pp (p90 0.017 pp). This is two runs on one day, not two market regimes.

**Jupiter's own `priceImpactPct` field is not a clean impact measure.** Against the measured impact on the same quotes
it has median bias +0.27 pp and Spearman 0.60 (direct routes, 554 points): it appears to include fees. The app measures
impact against a $1 quote and shows the field only for reference.

### Pathological pools and the depth check

13 of 239 pools are pathological: the one-way fee implied by the $1 round trip on the pool is above 10%
(`PATHOLOGICAL_FEE_PCT`; in run 1 all 7 such pools lost more than 99% of a $1 round trip). One side of the pool is
nearly empty, or priced far from the reserve CoinGecko reports, so the TVL is not tradable depth, and any TVL-based model
badly understates the cost.

`core/depth-check.ts` flags them from CoinGecko pool fields alone (`DEPTH_CHECK_RULE`, chosen on the train pools only):
reserve > 1.2 x FDV; or 24h price change <= −90%; or a constant-product / DAMM pool with 24h volume > 20 x TVL and a
24h price change above +100%; or reserve >= 0.9 x FDV with 24h volume < 0.1 x TVL and a 24h change above +100%.

| pools | pathological | flagged | recall | precision | false-positive rate |
|---|---|---|---|---|---|
| train (147) | 9 | 10 | 9/9 | 90% | 0.7% |
| test (80) | 4 | 4 | 1/4 | 25% | 3.9% |
| all (227) | 13 | 14 | 77% | 71% | 1.9% |

With 9 positives to choose rules from, the rule is overfit: on the test pools it caught 1 of 4. It is a warning, not
a filter. On the Risk Card a flagged pool gets a depth warning next to the model estimate; when no Jupiter quote and no
pool probe could check the depth, the verdict is at least CAUTION ("depth unverified"). A live pool probe that finds the
pool pathological (its $1 round trip loses more than 20%) also forces CAUTION.

### How the Risk Card uses it

When Jupiter answers, the live quote is the cost: price impact = 1 − rate(size) / rate($1) on the same DEXes as the
trade's route, all-in cost against Jupiter's Price API mid, and the impact cap from a bounded search (at most 4 more
quotes, log-log secant steps aimed at 93% of the 2% cap). In parallel the card **probes the pool itself** with 3 Jupiter
quotes (`probePool`: the $1 buy and sell on the pool for the measured fee and the pathological check, and the anchor buy
near 1% of TVL). The model estimate shown in the "Model vs Jupiter" section, directly under the verdict, is then the
pool-anchored curve with the measured fee (or the pump.fun curve, or the family curve when the probe fails), with its
90% band, and the card says which ("pool-anchored", "pump.fun curve", "family curve") and whether the fee was measured.
Jupiter routes across all pools of the token, so its number can beat this pool's model; the card adds a caveat when
Jupiter falls outside the band. Verdict and sizing use Jupiter; without it (timeout 2.5 s per request, 6 s budget, an
error, or `ACTUARY_DISABLE_JUPITER=1`) they use the model, and the card says why Jupiter is unavailable. The verdict
also checks the all-in cost (CAUTION above 2%, BLOCK above 5%; a judgement call).

Latency (local `npm start`, 5 pools of 5 DEXes at $1,000, one request each): total 2.11-2.22 s with Jupiter on; the
Jupiter block took 368-793 ms (3-6 quotes) and the pool probe 90-369 ms (3 quotes), both in parallel with the CoinGecko
calls. The same pools with `ACTUARY_DISABLE_JUPITER=1` took 2.04-2.05 s (4.20 s for the first, cold request). Three
further test pools returned the app's "no closed daily candles" error (new pools) and are not counted.

**LP Lab.** Measured taker fees are far from the per-DEX defaults the LP Lab used (median of all quoted pools:
Whirlpool 0.05%, Raydium CLMM 0.04%, Meteora DLMM 0.21%, DAMM v2 1.00%, PumpSwap 0.30%, Raydium AMM v4 0.25%, Raydium
CP 1.13%, pump.fun 1.26%; defaults 0.20-0.30%). The LP Lab measures the pool's own taker fee with two Jupiter quotes on
the pool and falls back to the default only without it. LPs receive the taker fee minus the protocol's share, so the fee
APR is an upper bound. The LP Lab still models a full-range (x*y=k) position.

### Limitations

- **DLMM is still weak.** Held-out impact error 0.475 pp, log ratio 1.09, within 2x 35%; the pool anchor helps (within
  2x 66%) but its band covers only 68%. Bin distributions differ too much between pools for one curve.
- **DAMM impact band is too narrow** (61% coverage): DAMM impact is almost exactly constant product, so the calibration
  residuals are tiny and the conformal band is tight, but some test pools deviate. DAMM v2 fees vary widely (fee
  schedulers; p10-p90 0.25-2.70%), so without a measured fee the all-in error is 0.70 pp.
- **Concentrated pools got slightly worse than r1** on impact (0.035 → 0.046 pp, coverage 94% → 89%), the price of the
  turnover term helping elsewhere.
- **$1M is 3 points**; bonding-curve sells are not validated for pump.fun (buy-only on lite-api); 9 bonding test pools.
- **The detector is overfit** (test recall 1 of 4).
- **The band method was revised after a first look at the test set** (above).
- Two runs on one day, one market regime; DEXes outside the sampled ones use the global constant-product fallback;
  tokens without a SOL or USDC pool were not sampled.

## Known limitations of the death model

**It under-predicts for silent pools.** Training and evaluation keep only pool-days before the (hindsight-dated) death,
and an inactivity death is dated at the last active day + 1. The silent days that end in death are therefore never
sampled, and the model learns that low volume is safe. A point-in-time check over the out-of-time window (every 3rd
day, only candles known at t, pools not already dead at t; outcome = death within 7 days by the same rule):

| days since the last day with >= $100 volume | pool-days | observed 7-day death rate | mean p7d, out-of-time model | mean p7d, shipped model |
|---|---|---|---|---|
| 0 | 18,700 | 4.8% | 3.2% | 2.8% |
| 1-3 | 7,270 | 12.1% | 2.6% | 2.0% |
| 4-7 | 5,090 | 18.3% | 2.6% | 1.9% |
| 8-13 | 5,247 | 25.5% | 2.6% | 1.9% |

The model was not retrained. Instead the live Risk Card runs the app's own death rule (`poolDeath` with
`COINGECKO_DEATH_CONFIG`, the same check as Wallet Autopsy) on the pool's full daily candle history. The history is paged
back to pool creation (180-day page stride, at most 8 pages, so about 4 years; older pages are cached in memory for 6 hours).
The response's `poolState.windowDays` is the number of days actually checked, `historyFromT` its start, and
`historyComplete` says whether it reaches pool creation. Then:

- A pool dead by inactivity (no day with >= $100 volume for more than 14 days) gets BLOCK with the cause and date.
- A pool dead by the crash rule (a close more than 95% below the all-time peak, never back above 10% of that peak) gets
  BLOCK unless it is still actively trading. "Actively trading" means >= $100 volume on at least 5 of the last 7 closed
  daily bars **and** a current 24h volume (CoinGecko's pool attribute) of at least $10,000. Such a pool has
  `poolState.status = "crashed"` and gets CAUTION with the reason "crashed >95% from its all-time peak on <date> and never
  recovered above 10%; still trading, so not blocked". These thresholds are judgement calls, not estimated from data.
- A pool with at least 1 full silent day (the last closed day had no >= $100 volume day) gets at least CAUTION with the
  caveat above and the observed death rate of its bucket (12.1% for 1-3 days). Pools that traded >= $100 yesterday are
  not affected. For both-major pools (SOL/USDC/USDT), which have no death model, the reason and caveat state the
  inactivity only.
