# Backtest methodology (backtest version `bt2`)

This explains what the Graveyard Backtester (`src/lib/core/backtest.ts`, `/api/backtest`, `/backtest`) computes,
which choices are judgement calls, and what changed from the first version (`bt1`). Every backtest result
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
| costs | none | pool fee plus constant-product price impact, on entry and on exit |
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

Cost of a swap of X USD into a 50/50 constant-product pool with TVL R and fee f (`cost.swapCost`), with x = R/2:
received = X(1−f)·x / (x + X(1−f)). Entry swaps the position size. Exit swaps the position's mid value at the exit price.
The fee f is the pool's fee tier from CoinGecko (`PoolRecord.feeTierPct`, the raw attribute) when present, else
**`DEFAULT_FEE_PCT` = 0.25%** (`core/cost.ts`; the Raydium AMM v4 standard pool fee). Every computed or applied
fee is called `feePct` (percent): the backtest's `PoolCtx.feePct` / `TradePath.feePct`, `RiskCard.feePct`, the LP
Lab's `pool.feePct`. The LP Lab additionally falls back to per-DEX defaults (`lp/math.ts`, `DEX_DEFAULT_FEE_PCT`;
unknown DEX = the same 0.25%) and reports the source.
`CLMM_CAVEAT` applies: for concentrated-liquidity pools this is an order-of-magnitude estimate.

## Portfolio and sizing

- Start with $10,000 in cash. Signals are processed in time order, and cash is released at each exit.
- **bt2 sizing: each trade is 10% of current marked-to-market equity** (`positionFrac`). A trade is skipped when cash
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

Re-running the sweep below with the security features removed (same split, same placebos; an interrogation repro, not a
committed script):

| | with snapshot security (published) | without security |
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

Sweep distribution, out-of-time test window (entries 2026-01-09 to 2026-12-06):

| pattern | settings (of 192) |
|---|---|
| (i) naive total return >= +20% | 45 |
| (ii) honest <= naive − 25 pp and >= 30% of honest trades in graveyard pools | 192 |
| (i) and (ii) | 45 |
| honest total return > 0 | 2 |
| (iii) filter beats unfiltered honest: maxP7d 0.2 / 0.1 / 0.05 | 139 / 182 / 191 |
| (iii*) filter also beats the placebo median: maxP7d 0.2 / 0.1 / 0.05 | 128 / 83 / 166 |
| (i)+(ii)+(iii*): maxP7d 0.2 / 0.1 / 0.05 | 29 / 27 / 41 (of 45) |

Medians across all 192 settings: naive −3.0%, honest −78.5%, graveyard share of honest trades 74%.

So the survivorship pattern is robust: honest is far worse than naive in **every** setting. A strongly profitable
naive backtest is *not* typical. It shows up in 45 of 192 settings, mostly with long holds and no stops.

The survival filter improves the honest result in most settings. Against a same-size random filter, the improvement
is clear only at the strict threshold (maxP7d 0.05, which keeps about a quarter of the signals). At the pre-declared
primary threshold 0.1 it is no better than chance (83/192). Both readings use snapshot-time security data (see
[Lookahead in the survival filter](#lookahead-in-the-survival-filter)); without it the 0.05 result falls to 68/192.

Representative setting: the median member of the (i)+(ii) group, not the most dramatic one. It is
**buy pools that traded ≥ $50k in the 24h up to their 2nd day, hold 30 days, no TP/SL**:

| test window | return | max DD | CVaR95 (per trade) | trades dead in trade / in graveyard | trades |
|---|---|---|---|---|---|
| naive | +142.8% | 70.6% | 83.8% | 0% / 0% | 29 |
| honest | −90.0% | 95.0% | 99.2% | 34.6% / 79.5% | 78 |
| honest + filter (maxP7d 0.1) | −76.1% (placebo median −65.3%) | 94.0% | 100.0% | 28.3% / 78.3% | 46 |
| honest + filter (maxP7d 0.05) | −50.3% (placebo median −51.3%) | 80.0% | 95.4% | 19.2% / 73.1% | 26 |

Over the full timeline, the same setting gives naive +1,463% (45 trades) against honest −99.4% (286 trades, 92% in
graveyard pools). For this setting, the gap is mostly the graveyard itself. At the signal level, adding the
graveyard costs −$34.5k, the AMM costs −$16.7k, and death exits *save* $4.6k. Reproduce with
`npx tsx scripts/diagnose-backtest.ts --minVolume24hUsd=50000 --entryAgeDays=2 --holdDays=30 --tp=0 --sl=0 --testWindow`.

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
