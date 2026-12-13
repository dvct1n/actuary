# Backtest methodology (backtest version `bt4`)

This explains what the Graveyard Backtester (`src/lib/core/backtest.ts`, `/api/backtest`, `/backtest`) and the death model
behind it compute, which choices are judgement calls, and what changed from the first version (`bt1`), from `bt2` and from
`bt3` (bt3 = bt2 with execution costs from the per-DEX model calibrated on Jupiter quotes instead of constant product; see
[Liquidity and costs](#liquidity-and-costs-judgement-calls); bt4 = bt3 without lookahead in the death exits and the
survival filter; see [Point-in-time death](#point-in-time-death-bt4) and [bt3 → bt4](#bt3--bt4-before-and-after)).
Every backtest result records `params.backtestVersion`, so a receipt shows which method produced it.

Scripts that reproduce every number below:

- `npx tsx scripts/train.ts`: trains the death model and writes `data/models/survival-latest.json` and
  `data/models/eval-latest.json` (out-of-time metrics of every recipe, calibration by days silent).
- `npx tsx scripts/diagnose-backtest.ts [...]`: splits the naive-vs-honest gap into its parts (bt3 and bt4 side by side
  with `--bt3Only`).
- `npx tsx scripts/graveyard-story.ts`: runs the parameter sweep behind the demo story and writes
  `data/models/story-latest.json`, which holds every row of the sweep.
- `npx tsx scripts/stats.ts`: bootstrap intervals and multiple-testing corrections for the story's claims, written to
  `data/models/stats-latest.json` (fixed seed; see [Statistical tests](#statistical-tests)).
- `npx tsx scripts/sizing.ts [--write-table=1]`: the Risk Card's empirical Kelly table (`src/lib/core/sizing-table.ts`)
  and its out-of-time check, written to `data/models/sizing-latest.json` (see [Sizing](#sizing-risk-card)).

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
backtest signal; we document the gap instead of changing either universe. Exclusions by reason (first matching rule):
survival model 459 = 60 major base + 128 late start + 271 never active (`data/models/eval-latest.json`); backtest
universe 470 = 21 no finished candle + 59 major base + 127 late start + 263 never active
(`data/precomputed/dataset-meta.json`). The 21 open-bar-only pools are dropped first in the backtest, so 10 of them no
longer count under the other rules (1 major base, 1 late start, 8 never active) and 11 passed them.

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
| death exits | none | forced exit when the app's death rule fires point-in-time (bt4), at the last close at or before that moment, sold into the remaining liquidity |

A unit test (`naive and honest share entry signals`) checks this: every naive trade appears in honest with the
same entry, its exit is the same unless honest mode force-sold it on a point-in-time death declaration, and every
honest-only signal comes from a pool that is dead by the end of the data. `scripts/diagnose-backtest.ts` runs the same
check on real data (default parameters, full timeline): 67/67 identical entries, 64/67 identical exits. The 3 others
are survivor pools that went silent for 14 days (or crashed) while held and traded again later: a holder acting on
the rule sold them, and naive, which only sees today's survivors, did not. (Under bt3's hindsight dating, survivors
never died, so 67/67 exits matched.)

Two different "dead" metrics are reported:

- `deadTradesPct`: the pool was **dead by the rule, point-in-time, at some moment between entry and exit** (bt4;
  bt1-bt3: died at or before the exit, by the hindsight date). This is a position caught by a death.
- `graveyardTradesPct`: the pool is **dead by the end of the data** (hindsight rule on the full data), whenever it died.
  This counts the trades that a survivors-only backtest never sees. It is a description of the end state, like the
  naive universe itself, and does not drive any trade.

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
- **Forced death exits are point-in-time (bt4).** The position is sold at the moment the death rule fires on the data
  known then (`deathTimeline`, see [Point-in-time death](#point-in-time-death-bt4)): a crash at the close of the bar that
  is more than 95% below the running peak, at that close; inactivity 14 days after the last day with >= $100 volume, at
  the last close before that moment (usually a dust trade or the last active close). A pool that is already dead by
  the rule at the entry bar is sold at once, at the entry bar. Nothing after the exit moment can change it: two pools
  identical up to day t get the same exit at t (unit test `two pools identical up to day t get the same decision at t`).
  bt3 dated exits with hindsight (`poolDeath(..., asOf = snapshot)`: a crash day only counted if the price never
  recovered later, and inactivity was dated at the last active day + 1, up to 13 days before the rule can be observed);
  that timing is still available as `deathExitTiming: "hindsight"` for the diagnosis only.
- Entry signals, the trailing-volume entry filter and the survival filter use only candles known at the time. What is
  still not point-in-time: the execution-cost liquidity is the TVL proxy anchored at the end of the data and the cost
  calibration was fitted on today's pools (see [Liquidity and costs](#liquidity-and-costs-judgement-calls)), so two pools
  with identical candles up to t get the same decisions but can pay different costs; and the naive universe and
  `graveyardTradesPct` use the end-of-data state by definition.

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
- **bt2-bt4 sizing: each trade is 10% of current marked-to-market equity** (`positionFrac`). A trade is skipped when cash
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

## Point-in-time death (bt4)

### The label

The app's death rule has two parts: a crash (a daily close at or below 5% of the running peak close that never
recovers above 10% of that peak) and inactivity (no day with >= $100 volume for 14 days). Judged on the full data
(`detectDeath`), both need the future: "never recovers" is only known at the end, and the inactivity death is dated at
the last active day + 1, although it takes 14 more silent days to see it. bt3's survival model was trained on that
hindsight label and only on pool-days before the hindsight death date, so the silent days that end in death were
never sampled, and the model learned that low volume is safe.

v2 of the model (`scripts/train.ts`, recipe `pit`, transform `v2`) and bt4 use the rule **judged point-in-time**
(`core/death.ts`, `deathTimeline`). At every moment t the pool is dead if `detectDeath` on the candles up to t, with
`asOf = t`, says so (a unit test checks the equivalence on random series at every day):

- **Crash**: fires at the close of the first bar at or below 5% of the running peak, and holds until a later close is
  back at or above 10% of that peak. "Never recovers" becomes "has not recovered yet".
- **Inactivity**: fires at the last active day's close + 14 days, and holds until the next day with >= $100 volume.
  (`detectDeath` uses a strict ">" 14 days, so the two differ only at that exact instant.)
- **Graduation**: a bonding curve whose silence reaches 14 days with its last active close near the peak (the same
  heuristic as before) migrated: its follow-up is censored there.

So a pool can be declared dead and later come back: in the model universe (2,701 pools), 2,570 pools were declared
dead at least once (7,116 spells), 1,593 had a spell that ended (1,360 an inactivity spell, 345 a crash spell), and
2,218 are dead at the end of the data (the hindsight rule: 2,214). Source: `eval-latest.json`, `deaths.pointInTime`.

**Label**: P(death h) is the probability that the pool **will be declared dead by the rule within h days** (the next
spell starts in (t, t + h]). Observations are taken on the same schedule as before (daily for the first 14 days after
the first candle, weekly after) on every scheduled day the pool is **not** dead point-in-time, silent days included,
up to the end of the data; follow-up ends at the end of the data (or at a curve's migration). Pool-days inside a dead
spell are not observations: the model describes pools that are alive by the rule.

**Features** (`core/features.ts`, all from candles at or before t): age, 24h volume, 7-day return and volatility, and
three new ones: `daysSilent` (full days since the last day with >= $100 volume, the same number the Risk Card's
dead/silent check computes), `drawdownFromPeak` (1 − last close / running peak close) and `daysSincePeak`. The design
adds log1p(daysSilent), the steps daysSilent >= 7 and >= 13 (where the 14-day rule can fire within 7 days / 1 day),
log(close/peak) clipped at log(0.05) (deeper is dead by the rule, so training never sees it) and log1p(daysSincePeak).
Masked (set to 0 in training, so their weights are exactly 0): the liquidity proxy (`logLiquidityUsd`, `volToLiq`,
anchored at the snapshot reserve) and the token security values (`top10HolderPct`, `mintRenounced`,
`freezeRenounced`), which the snapshot only has as of 2026-12-06 (`POINT_IN_TIME_MASK`).

### Out-of-time metrics, v1 → v2

Same split as before (train on pools truncated at 2026-01-09, labels judged with data up to then; test on later
observations). Every recipe is scored on the same point-in-time test set (25,763 observations; positives 630 / 4,637 /
13,765 at 1 / 7 / 30 days, base rates 2.5% / 18.4% / 56.5%). Brier of the base rate: 0.024 / 0.150 / 0.246.

| model | 1d AUC | 7d AUC | 30d AUC | 1d Brier | 7d Brier | 30d Brier |
|---|---|---|---|---|---|---|
| v1 as published (hindsight labels, its own test set, 40,541 obs) | 0.794 | 0.692 | 0.618 | 0.0083 | 0.0396 | 0.1115 |
| v1 age-only KM baseline (same hindsight test set) | 0.769 | 0.677 | 0.592 | 0.0083 | 0.0400 | 0.1142 |
| v1 recipe, point-in-time test set | 0.486 | 0.500 | 0.596 | 0.0245 | 0.1719 | 0.4256 |
| **v2 (`pit`, shipped and backtest)** | **0.981** | **0.967** | **0.862** | **0.0043** | **0.0455** | **0.1530** |
| v2 labels, v1 features (`pit-v1features`) | 0.738 | 0.767 | 0.839 | 0.0237 | 0.1292 | 0.1663 |
| age only, v2 labels (`age-only`) | 0.539 | 0.493 | 0.602 | 0.0240 | 0.1516 | 0.2530 |
| v2 + snapshot security (`pit+security`) | 0.981 | 0.967 | 0.866 | 0.0043 | 0.0452 | 0.1502 |

Read this carefully. The v1 and v2 rows answer different questions, and v2's large AUCs mostly reflect that the new
event is partly mechanical: a pool silent for 8-13 days is declared dead within 7 days unless it trades again, and the
model sees daysSilent. On test observations where the pool traded >= $100 on its last day (daysSilent 0, 12,477
observations; positives 84 / 483 / 3,523), where silence cannot carry the prediction, v2 scores AUC 0.864 / 0.876 /
0.741 (Brier skill 9.1% / 15.9% / 14.5%) against v1's 0.683 / 0.671 / 0.669 and age only 0.361 / 0.624 / 0.658.
On that subset the silence features are constant, so the gain over `pit-v1features` (0.620 / 0.512 / 0.708) comes from
the drawdown features and the refit on the new labels (`eval-latest.json`, `activeOnly`).

Calibration by days silent (out-of-time models, point-in-time test set, observed rate vs mean prediction; source:
`eval-latest.json`, `silentBucketCalibration`):

| days since the last >= $100 day | n (7d) | observed 7d | v1 mean p7d | v2 mean p7d | observed 30d | v1 mean p30d | v2 mean p30d |
|---|---|---|---|---|---|---|---|
| 0 | 12,299 | 3.9% | 5.1% | 3.4% | 29.8% | 14.6% | 24.0% |
| 1-3 | 5,232 | 1.8% | 3.7% | 1.8% | 67.0% | 12.4% | 59.3% |
| 4-7 | 3,813 | 16.7% | 3.7% | 17.8% | 85.9% | 12.5% | 81.3% |
| 8-13 | 3,884 | 88.2% | 3.4% | 82.2% | 96.1% | 12.2% | 93.2% |

v1 predicted the same ~3.5% (7d) and ~12% (30d) whatever the silence; v2 tracks the observed rates within a few
points per bucket. The 1-3 day row is low at 7 days by construction: the 14-day rule cannot fire within 7 days for a
pool silent fewer than 7 days, so that risk shows up at 30 days (67%). (The table this replaces reported 12.1% / 18.3% / 25.5% observed for 1-3 / 4-7 / 8-13 silent days against about
2-3% predicted. Its outcome was death within 7 days by the hindsight-dated rule, where an inactivity death is dated at
the last active day + 1, so it is not the same event as the v2 label and its numbers are not comparable with the ones
above; both tables show the same failure of v1, a flat prediction whatever the silence.)
Remaining miscalibration: at 30 days v2 under-predicts at the low end (decile means 0.059 → 0.112 observed, 0.123 →
0.185, 0.405 → 0.535); at 7 days the top two deciles are 0.658 → 0.809 and 0.904 → 0.845.

**Security features: not used.** With the snapshot security values, 1-day and 7-day AUC change by at most 0.002 (the
verdict and the backtest filter read p7d) and 30-day AUC rises by 0.004 (0.862 → 0.866); in the last 90 days of the
test window (6,912 observations, where snapshot values are closest to current) by 0.011 at 30 days (0.884 → 0.895) and
0.001 at 7 days. Because those values are snapshot-time, even that gain is not clean evidence, and a second, separately
labelled live-card model is not worth its provenance cost. The Risk Card, LP Lab, Autopsy and the backtest all use the
one point-in-time model (`data/models/survival-latest.json`, `featureSet: "pit"`).

## Survival filter (out of time)

`lib/server/split.ts` trains the survival model only on data up to `splitT` (70% of the timeline, 2026-01-09), with
the same recipe as `scripts/train.ts`: point-in-time labels, liquidity and snapshot security features masked
(`POINT_IN_TIME_MASK` is always applied). The backtest then enters only at or after `splitT`, and the core refuses a
model trained past `startT`. The filter skips entries whose predicted p7d exceeds `maxP7d`.

**A filter that trades less also pays less in costs.** "Filtered beats unfiltered" is therefore not evidence of skill
by itself. `scripts/graveyard-story.ts` also runs 10 random ("placebo") filters for each setting. Each placebo keeps
the same share of signals, and the model is credited only when it beats the placebo median.

bt3's filter used the snapshot security values and a model trained on hindsight labels. An ablation at the time (bt2
sweep) showed what the security values did: "beats placebo" at maxP7d 0.2 / 0.1 / 0.05 went from 128 / 83 / 166 to
119 / 127 / 68 of 192 without them, and the keep/skip decision at 0.05 flipped for 64 of 128 test signals on the
security values alone. bt4 removes them; see the [Story](#story) for the bt3 → bt4 sweep.

## bt3 → bt4, before and after

bt4 changes two things and nothing else: death exits happen when the rule fires point-in-time, and the survival
filter is the point-in-time model. Same data, signals, costs (the bt3 calibrated model) and portfolio. Sources:
`npx tsx scripts/diagnose-backtest.ts --bt3Only [...]` (prints both) and `npx tsx scripts/graveyard-story.ts` (before =
the bt3 `story-latest.json`, saved before the change).

| quantity | bt3 (hindsight) | bt4 (point-in-time) |
|---|---|---|
| diagnose defaults (age 3, $20k reserve proxy, hold 14, TP50/SL20, full timeline), signal level: death exits / step effect | 22 / −$7,420 | 28 / −$7,687 |
| same, AMM cost step / honest total at signal level | −$30,264 / −$50,797 | −$30,124 / −$50,924 |
| same, honest, fixed $1,000 portfolio (trades taken) | −91.6% (121) | −90.4% (127) |
| same, honest, 10% of equity | −96.4% | −96.4% |
| same, median entry / exit cost per trade | 1.7% / 1.7% | 1.9% / 1.9% |
| bt3 representative (age 2, ≥ $20k, hold 30, no exits), test window, signal level: death exits / step effect | 55 / +$6,802 | 63 / +$3,306 |
| same, honest test window (10% of equity) | −90.6% (81 trades) | −88.6% (83 trades) |
| bt4 representative (age 3, ≥ $20k, hold 7, no exits), test window, signal level: death exits / step effect | 21 / +$2,151 | 25 / −$2,451 |
| same, honest test window (10% of equity) | −88.7% (152 trades) | −91.3% (152 trades) |
| sweep: median honest test return | −76.3% | −78.9% |
| sweep: filter beats placebo median, maxP7d 0.2 / 0.1 / 0.05 | 132 / 97 / 168 | 136 / 141 / 161 |
| sweep: median filter improvement over unfiltered honest | 15.0 pp | 7.2 pp |

Reading: at the signal level, hindsight exits were more favourable in all three settings above (they sold crashed pools
on a day that, by definition, was never followed by a recovery); point-in-time exits also sell pools that later recover,
and sell silent pools up to 13 days later, so "death exits save $X" shrinks or turns into a cost. Portfolio returns move
by a few points either way (−90.6% → −88.6%, −88.7% → −91.3%, −96.4% → −96.4%). The survivorship gap itself (graveyard
and costs) is unchanged.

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

Sweep distribution, out-of-time test window (entries 2026-01-09 to 2026-12-06), bt4, with bt3 for comparison (bt3 =
hindsight-dated death exits and a filter model with snapshot security values and hindsight labels):

| pattern | bt3 | bt4 (settings of 192) |
|---|---|---|
| (i) naive total return >= +20% | 45 | 45 |
| (ii) honest <= naive − 25 pp and >= 30% of honest trades in graveyard pools | 188 | 188 |
| (i) and (ii) | 45 | 45 |
| honest below naive | 192 | 192 |
| honest total return > 0 | 3 | 2 |
| (iii) filter beats unfiltered honest: maxP7d 0.2 / 0.1 / 0.05 | 142 / 182 / 191 | 157 / 159 / 183 |
| (iii*) filter also beats the placebo median: maxP7d 0.2 / 0.1 / 0.05 | 132 / 97 / 168 | 136 / 141 / 161 |
| (i)+(ii)+(iii*): maxP7d 0.2 / 0.1 / 0.05 (of 45) | 31 / 30 / 42 | 27 / 22 / 35 |
| filtered honest return > 0: maxP7d 0.2 / 0.1 / 0.05 | 3 / 28 / 53 | 2 / 0 / 3 |
| median filter improvement over unfiltered honest (maxP7d 0.1) | 15.0 pp | 7.2 pp |
| range of that improvement | −27.4 to +164.2 pp | −106.0 to +35.3 pp |

Medians across all 192 settings under bt4: naive −3.0%, honest −78.9% (bt3 −76.3%), graveyard share of honest trades
74%. (bt2, with constant-product costs: (ii) 192, honest > 0 in 2, (iii*) 128 / 83 / 166, (i)+(ii)+(iii*) 29 / 27 / 41,
median honest −78.5%.)

So the survivorship pattern is robust and does not depend on the lookahead that bt4 removed: honest is below naive in
**every** setting, and at least 25 pp below in 188 of 192. A strongly profitable naive backtest is *not* typical. It
shows up in 45 of 192 settings, mostly with long holds and no stops.

The point-in-time filter beats a same-size random filter more often at the pre-declared primary threshold (141 of 192
at maxP7d 0.1, against 97 under bt3) and a little less often at 0.05 (161 against 168), but its typical gain is half
as large (7.2 pp against 15.0 pp) and it rarely makes a setting profitable: no filtered setting is
positive at 0.1, and 3 are at 0.05 (bt3: 28 and 53). These are counts of point estimates. After correcting for the 192
settings ([Statistical tests](#statistical-tests)) the evidence is weak at the primary threshold 0.1 and at 0.2 alike:
each is significant under one of the two clusterings only (White's Reality Check p = 0.031 with pools resampled and 0.072
with entry days resampled at 0.1; 0.081 and 0.041 at 0.2), and the Romano-Wolf correction keeps 12 / 0 of 192 settings at
0.1 and 0 / 1 at 0.2 (pools / entry days). It is significant under both at 0.05 (p = 0.0005 / 0.0015; 31 / 16 settings).
In the representative setting the filter does not beat the
placebo (95% interval of the difference −11.3 to +9.8 pp at 0.1). The filter is at best a modest risk reducer at strict
thresholds, not an edge.

Representative setting: the median member of the (i)+(ii) group, not the most dramatic one. Under bt4 it is
**buy pools that traded ≥ $20k in the 24h up to their 3rd day, hold 7 days, no TP/SL** (bt3: the same with entry on the
2nd day and a 30-day hold; bt2: 2nd day, ≥ $50k, 30 days; the group is the same 45 settings, the median member moves
when honest and filter results move):

| test window | return | max DD | CVaR95 (per trade) | trades dead in trade / in graveyard | trades |
|---|---|---|---|---|---|
| naive | +118.1% | 44.6% | 32.8% | 0% / 0% | 37 |
| honest | −91.3% | 94.2% | 97.7% | 16.4% / 75.7% | 152 |
| honest + filter (maxP7d 0.1) | −87.8% (placebo median −85.2%) | 88.1% | 98.3% | 8.4% / 70.6% | 119 |
| honest + filter (maxP7d 0.05) | −81.9% (placebo median −82.6%) | 82.5% | 99.0% | 8.4% / 66.3% | 95 |

95% block-bootstrap intervals for the test window (pools resampled with all their trades, 1,000 resamples; entry days
resampled in brackets): naive +118.1% (−11.5% to +409.2%; by day −12.9% to +392.7%), honest −91.3% (−98.7% to −76.5%;
by day −98.9% to −71.8%), honest minus naive −501.3 to −81.5 pp, below zero in every resample. Filter minus placebo median:
−10.6 to +5.0 pp at 0.2, −11.3 to +9.8 pp at 0.1, −19.1 to +16.0 pp at 0.05 (one-sided p 0.75 / 0.62 / 0.55): no
significant difference. The naive interval is wide (37 trades): a profitable naive backtest here is itself fragile.

Over the full timeline, the same setting gives naive +309.6% (59 trades) against honest −98.8% (684 trades, 91.4% in
graveyard pools). At the signal level in the test window ($1,000 per signal, 152 signals), adding the graveyard costs
−$16.8k, point-in-time death exits cost another −$2.5k (bt3's hindsight exits *saved* $2.2k), and the AMM costs
−$20.2k (bt3 −$23.7k). Reproduce with
`npx tsx scripts/diagnose-backtest.ts --minVolume24hUsd=20000 --entryAgeDays=3 --holdDays=7 --tp=0 --sl=0 --testWindow --bt3Only`.

The bt3 representative (2nd day, ≥ $20k, 30 days, no exits) under bt4: naive +116.3% (38 trades, unchanged), honest
−88.6% (83 trades; bt3 −90.6%, 81 trades), filter 0.1 −92.0% (placebo −94.2%; bt3 −71.5%, placebo −86.2%), filter
0.05 −68.5% (placebo −94.8%; bt3 −38.1%, placebo −66.4%); full timeline naive +746% vs honest −99.8% (308 trades). At
the signal level (175 signals): graveyard −$46.3k, death exits save $3.3k (bt3: $6.8k), AMM costs −$28.7k (bt3
−$29.4k). The bt2 representative (≥ $50k) under bt4: naive +142.8%, honest −93.0%, filter 0.1 −96.5% (placebo −81.9%),
filter 0.05 −87.4% (placebo −77.0%); full timeline naive +1,463% vs honest −99.7%.

## Statistical tests

`scripts/stats.ts` (fixed seed 20261207; `data/models/stats-latest.json`) puts error bars on the story's claims. Same
snapshot, the same out-of-time window and the same split model as `scripts/graveyard-story.ts`; it checks that it
reproduces the representative setting exactly before it resamples.

**Representative setting, portfolio level.** The statistic is the cash-limited portfolio's total return (10% of equity per
trade). Two block bootstraps, 1,000 resamples each: *by pool* (pools drawn with replacement, every trade of a drawn pool
kept: 152 pools) and *by entry day* (calendar entry days drawn with replacement: 54 days). The placebo is re-drawn inside
each resample (median of 10 random subsets with the filter's keep rate), so the interval for "filter minus placebo"
includes the placebo's own noise. Results are in the [Story](#story).

**The 192-setting sweep, multiple testing.** A portfolio per resample per setting would be too slow, so the sweep tests a
per-signal statistic that one joint bootstrap can cover: `g = ln(1 + 0.1 R)`, where `R` is the signal's return after costs
with $1,000 in (10% of the $10,000 start), i.e. its contribution to log growth at the backtest's sizing.

- *Filter vs placebo*: `d = mean g of the signals the filter keeps − mean g of all signals`. A random filter with the same
  keep rate has the second term as its expectation, so this is "filter minus placebo" without placebo noise.
- *Honest below naive*: `d = mean g naive − mean g honest` (naive: survivors, no costs).

H0 for each setting: `d <= 0`. Pools (327 across the sweep) or entry days (193) are resampled jointly for all settings
(2,000 resamples), which keeps the strong dependence between overlapping settings. On studentised statistics we report
White's Reality Check and Hansen's SPA (consistent version) for "no setting has `d > 0`", and Romano-Wolf stepdown
adjusted p-values per setting (family-wise error control at 5%). p-values are floored at 1/2,001 ≈ 0.0005.

| family (192 settings) | `d > 0` | significant at 5%, raw | after Romano-Wolf (pool / day) | Reality Check p (pool / day) | SPA p (pool) |
|---|---|---|---|---|---|
| honest below naive | 192 | 144 | 64 / 43 | 0.0005 / 0.0005 | 0.0005 |
| filter beats placebo, maxP7d 0.2 | 125 | 43 | 0 / 1 | 0.081 / 0.041 | 0.081 |
| filter beats placebo, **maxP7d 0.1 (primary)** | 149 | 65 | **12 / 0** | **0.031 / 0.072** | 0.031 |
| filter beats placebo, maxP7d 0.05 | 168 | 86 | 31 / 16 | 0.0005 / 0.0015 | 0.0005 |
| filter beats placebo, all 576 (setting, cutoff) pairs | | 194 | 20 / 4 | 0.004 / 0.007 | 0.004 |

Reading:

- *Honest below naive* is overwhelming as a family (p at the floor with either clustering), and the point estimate favours
  naive in all 192 settings. One by one, 64 of 192 settings (43 by entry day) survive the correction: many settings have
  few naive trades (the survivors of a strict volume filter), so their own intervals are wide. The claim "honest is below
  naive in every setting" is a statement about point estimates; "the survivorship gap is real" is the statistically
  supported one.
- *Filter beats placebo* is weak at the pre-declared primary threshold 0.1 and at 0.2 alike: each is significant as a
  family under one of the two clusterings only (0.1: p = 0.031 with pools resampled, 0.072 with entry days; 0.2: p = 0.081
  with pools, 0.041 with entry days), and Romano-Wolf keeps 12 / 0 settings at 0.1 and 0 / 1 at 0.2 (pools / entry days).
  It is significant under both clusterings only at the strictest cutoff, 0.05 (p = 0.0005 / 0.0015; 31 / 16 settings).
  The 141-of-192 count in the Story is a count of point estimates and should not be read as 141 significant wins.
- The SPA and Reality Check p-values coincide here because the best setting's statistic is far above the threshold at
  which SPA stops re-centring poor settings.

## Sizing (Risk Card)

Before this change, the Risk Card's size cap was a death-aware Kelly fraction under **assumed** odds (a 55% chance of
+100% vs −100% if the pool survives, total loss on death, half Kelly). `scripts/sizing.ts` replaces the assumption with
the historical return distribution.

**Samples.** For every pool in the universe and every entry age 1, 8, 15, ... 365 days (non-overlapping 7-day holds), a
would-be trade: buy at the first daily close at that age and hold 7 days (the card's horizon), exactly as the honest
backtest does it: calibrated entry and exit costs at $25 (the card's default size), and a forced exit when the app's death
rule fires point-in-time. Pools already dead at entry are left out (the card BLOCKs them; 30,407 such pool-ages). That
gives 32,604 trades in 2,506 pools: 24,354 whose entry and full hold end before the split (2026-01-09), 8,070 entered
after it. Each trade has its return after costs, whether the pool was declared dead during the hold, and its bucket.

**Buckets** (fixed before looking at returns, `src/lib/core/sizing.ts`): pool age (< 7, 7-30, 30-90, 90+ days) x trailing
24h volume (< $1k, $1k-10k, $10k-100k, $100k+) x P(death 7d) from the split model (< 2%, 2-10%, 10%+): 48 buckets.

**Kelly.** `f* = argmax mean ln(1 + f R)` over the bucket's trades, death outcomes included (no two-point assumption); the
bucket is shrunk toward the pooled distribution with 100 pseudo-trades (weight n / (n + 100)); half Kelly. `f* = 0`
exactly when the (shrunk) mean return is <= 0. Unit tests check that a two-point distribution gives the analytic
`(p b − q) / b`, and that zero or negative edge gives 0.

**What the data shows.** Pooled over the training window the mean 7-day return after costs is +34.4% but the median is
−7.4%: the mean is carried by a handful of extreme winners (the largest is +220,611%; without the top 10 trades of 24,354
the mean is +8.7%, without the top 50 +1.3%, without the top 100 −1.3%). By entry year the mean falls from +46.8% (2024)
and +21.3% (2025) to −3.0% (2026); the median is negative every year. After the split the pooled mean is −3.5% (median
−5.4%; trades in pools that died during the hold −21.8%). With costs at $1,000 instead of $25 the training-window mean is
already −11.5%.

Because a positive mean can rest on a few outliers, a bucket's edge must also pass a test: its own mean return > 0 with 90%
one-sided confidence (pool-cluster bootstrap, 1,000 resamples). This test was added **after** the first run showed the
outlier problem, so the out-of-time numbers below are not a blind test of it; both versions are reported.

**Out-of-time check** (tables fitted on training-window trades only, applied to the 8,070 test-window trades; mean
`ln(1 + f R)` per trade, in %, with a pool-cluster bootstrap 95% interval, 979 pools):

| rule | mean log growth per trade | 95% interval | mean fraction | trades sized |
|---|---|---|---|---|
| no trade (f = 0) | 0 | | 0 | 0% |
| empirical bucket Kelly, with edge test | −0.079% | −0.155% to +0.004% | 1.96% | 24% |
| empirical bucket Kelly, no edge test | −0.088% | −0.170% to +0.001% | 2.65% | 69% |
| old illustrative rule (p = 0.55, b = 1, d = p7d, half Kelly) | −0.124% | −0.181% to −0.062% | 3.40% | 85% |
| pooled empirical Kelly (no buckets) | −0.167% | −0.230% to −0.102% | 3.65% | 100% |
| fixed 1% | −0.039% | −0.059% to −0.018% | 1% | 100% |
| fixed 2.5% (the card's $25 on $1,000) | −0.108% | −0.153% to −0.061% | 2.5% | 100% |
| fixed 10% (the backtest's sizing) | −0.553% | −0.701% to −0.402% | 10% | 100% |

The bucket rule loses less than the old illustrative rule (+0.045 pp per trade, interval −0.024 to +0.116, one-sided
p = 0.10: not significant) and significantly less than pooled Kelly (+0.088 pp, interval +0.018 to +0.156). But **every
rule that sizes anything loses out of time**; the best rule on this window was not to trade. Of the 19 buckets whose edge
passed the test in training, the later window confirms none at its Bonferroni level (0.1 / 19); the closest is new pools
(under 7 days) with $10k-100k volume and P(death 7d) 2-10% (training mean +101%, n = 234; later +33.9%, n = 92, p = 0.041),
which would pass an uncorrected 10% test, about what chance alone gives among 19 buckets.

**What the card uses** (`src/lib/core/sizing-table.ts`, `--write-table=1`): a bucket gets a fraction only if its edge passes
the test in the training window (alpha 0.1) **and** again in the later window at alpha / (buckets carried over); the
fraction is the smaller of the two windows' half-Kelly fractions. On this snapshot 0 of 48 buckets qualify (19 had an edge
in training that did not hold; 29 had none), so every pool gets an empirical Kelly of 0. The card then says so:
"No positive edge found historically for pools like this (<bucket>): mean 7-day return after costs X before 2026-01-09
(n trades) and Y after (m). Any size is speculation.", `maxSizeUsd` is $0, and a sizing note is added to the caveats.
This is a note, not a verdict change: the verdict reflects the pool's own risk (death state and probability, price
impact, all-in cost), not expected profit (a product decision made on 2026-12-08). Dead pools stay
BLOCK (size 0). Pools whose two sides are majors (SOL/USDC/USDT) are not in the data: no Kelly cap, only the 2%
price-impact cap. The size is always also capped so that price impact <= 2%.

Limits: one snapshot and essentially two market regimes (the 2024-25 memecoin boom and 2026); the replication rule uses the
test window, so there is no third window to check it on; the bucket's p7d comes from the split model while the live card
uses the production model (same recipe, trained on all data); training-window p7d scores are in-sample for that model
(the returns are not); costs use the end-of-data reserve proxy like every backtest here; the 7-day returns of a card user
who buys at an arbitrary moment may differ from buying at a daily close at a fixed age.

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

## Token-wide impact

The model above is single-pool, while Jupiter splits an order across every venue of the token. The token-wide model
(`src/lib/core/token-impact.ts`, pure) splits the order across all of the token's CoinGecko pools; the benchmark
`scripts/jupiter-token-benchmark.ts` compares it, and the single-pool model, with Jupiter's **best-route** quotes.
Aggregates, the train choices and the token list (mint, split, venue addresses / DEX ids, sizes) are in
`data/benchmarks/jupiter-token-2026-12-07.json`; the generated constants in `src/lib/core/token-impact-calibration.ts`.

### Model

- **Venues** (`tokenVenues`): CoinGecko's token → pools list (page 1, up to 20 pools), deduplicated; dropped: reserve
  below $1,000, pools flagged by the depth check, pools below 5% of the deepest venue's reserve, and pools where the token
  is the quote of a non-major token (launch tokens paired against it). Pools against SOL / USDC / USDT and pools with
  the token as base against another token are kept.
- **Per venue**: the calibrated family curve of its DEX (turnover term included) and the DEX's default fee (CoinGecko
  reports no fee tier for these pools; the Risk Card uses the fee measured on its own pool when the probe has one).
- **Hops**: a venue quoted in another major than the trade's input (USDC pool, SOL trade) costs a flat 0.01% hop
  (an assumption: Jupiter's SOL → USDC quotes for $1 and $1k came out 0.02-0.04% *better* than its Price API price, so the
  hop is below that noise); a venue against a non-major costs 0.25% (one default fee, not measured; the second leg's
  depth is ignored).
- **Split** (`optimalSplit`): minimizes total loss Σ xᵢ(1 − gᵢ(1 − Iᵢ(xᵢ))), gᵢ = (1 − feeᵢ)(1 − hopᵢ), by water-filling
  on the marginal cost (bisection on the common marginal cost, each venue solved in closed form for constant product,
  by bisection otherwise). The marginal cost is increasing up to impacts above ~90% (u* = (1 + b)/(b − 1) for b > 1), so
  water-filling is exact while the order fits at a marginal cost below 100%. Beyond that (every venue with b > 1 past
  ~90% impact) a venue's loss turns concave past u*; the split then enumerates the optimality candidates (at most one venue
  past u*, the rest water-filled at a common marginal cost; fixed 2026-12-08: the earlier version put the overflow on the
  deepest venue, up to 0.47 pp of all-in cost too high in a random test, never below ~85% impact) and is checked against
  a brute-force optimum for 2-3 venues. The average cost is non-decreasing in size; one venue without a hop reproduces the single-pool model;
  two identical venues behave as one venue of double depth (tests in `src/lib/core/__tests__/token-impact.test.ts`).
- **Fitted on train tokens** (grid; criterion: the mean over the four sizes of the median |log ratio| of impact): which
  venues count (above), the impact measure ("vs-ref", beyond the cheapest venue's fee + hop like Jupiter's measure, or
  "depth-only", the split with every fee and hop set to 0), a **weight w on the reserves of all venues but the deepest**
  (1, 0.5, 0.2, 0.1, 0.05, 0) and a **depth multiplier k ≥ 1** on all reserves for venues CoinGecko does not list
  (proprietary AMMs and order books: BisonFi, Scorch, Hadron, GoonFi, Manifest...; 1 to 20). Chosen: depth-only, **w = 0.05**,
  **k = 1**. The train criterion: 0.417 (chosen), 0.443 with w = 0 (the deepest venue alone, k 1.22), 0.77 for the plain
  split (w = 1, k = 1, fee-aware). k > 1 never helped: the unobserved depth is large for some tokens (LSTs, stables, xStocks, BONK)
  and absent for most long-tail tokens, so one multiplier cannot carry it.
- **Band**: split conformal on the calibration tokens (log((Jupiter + 0.02) / (model + 0.02)), 5%-95%), separately for
  single- and multi-venue tokens: multi [−3.20, 2.27], single [−2.94, 4.46] (n = 112 / 53). Wide: roughly 1/25x to 10x.

### Sample

Candidates: the 269 tokens of the pool benchmark plus base tokens of the top 24h-volume pools (280; 241 with a pool against SOL / USDC / USDT).
Quoted (2026-12-07, SOL at $60.16, 1,129 Jupiter requests): 100 multi-venue and 30 single-venue tokens in hash order; per
token a $1 buy (SOL → token) and buys of $100 / $1k / $10k / $100k, a $1 sell (the tokens the $1 buy returned) and
sells of the same USD sizes (sizes above half the token's total venue reserve skipped). 124 tokens and 855 quotes are
usable; under the final venue rule 79 tokens have 2+ venues (median 4, max 13) and 45 one. Split by a hash of the mint:
train 64 tokens / 445 quotes, calibration 26 / 165, test 34 / 245. Measured impact = 1 − rate(size) / rate($1) on
Jupiter's best route, buy and sell. In the multi-venue quotes, half of the route legs (median) went through a pool
CoinGecko lists; the most common route labels were BisonFi (on 298 of 855 quotes), Meteora DLMM, Whirlpool, Raydium CLMM,
DAMM v2, Raydium, Scorch (101), Hadron (95).

### Held-out results (34 test tokens)

**Partly in-sample**: 26 of these 34 tokens trade in a pool that fitted or calibrated a model (see "Clean held-out" at the
end of this section; 8 are clean).

Single-pool = the calibrated model on the token's deepest venue (family curve; no Jupiter probe). Plain split = all
venues at full reserve, k = 1. Token-wide = the fitted model. Cells: median |error| (pp) / median |log ratio| / median
log ratio (Jupiter / model; < 0: the model overstates impact) / within 2x / 90% band coverage.

| group | quotes / tokens | Jupiter median % | single-pool | plain split | token-wide |
| --- | --- | --- | --- | --- | --- |
| all | 245 / 34 | 0.186 | 0.041 / 0.33 / −0.00 / 63% / 94% | 0.069 / 0.49 / +0.05 / 60% / — | 0.048 / 0.32 / +0.00 / 63% / 94% |
| multi-venue | 176 / 23 | 0.170 | 0.063 / 0.52 / −0.00 / 56% / 93% | 0.161 / 0.64 / +0.24 / 52% / — | 0.093 / 0.51 / +0.03 / 56% / 92% |
| single-venue (control) | 69 / 11 | 0.320 | 0.013 / 0.01 / −0.00 / 81% / 99% | same | 0.013 / 0.01 / −0.00 / 81% / 99% |
| multi, $100 | 46 / 23 | 0.020 | 0.008 / 0.26 / −0.00 / 67% / 96% | 0.018 / 0.48 / +0.16 / 63% / — | 0.011 / 0.29 / +0.07 / 70% / 96% |
| multi, $1k | 46 / 23 | 0.108 | 0.028 / 0.47 / +0.06 / 59% / 91% | 0.068 / 0.60 / +0.44 / 57% / — | 0.035 / 0.49 / +0.18 / 59% / 91% |
| multi, $10k | 45 / 23 | 0.434 | 0.158 / 0.63 / −0.08 / 56% / 91% | 0.374 / 0.86 / +0.24 / 42% / — | 0.157 / 0.53 / −0.06 / 53% / 89% |
| multi, $100k | 39 / 20 | 3.607 | 1.425 / 0.97 / −0.55 / 41% / 92% | 1.921 / 1.01 / +0.20 / 44% / — | 1.369 / 0.86 / −0.52 / 41% / 92% |
| all, ≥ $10k | 115 / 33 | 1.631 | 0.218 / 0.55 / −0.01 / 57% / 93% | 0.374 / 0.62 / +0.00 / 53% / — | 0.320 / 0.52 / −0.00 / 57% / 92% |

Reading:

- **The plain split overstates depth** (Jupiter's impact is higher than predicted: log ratio +0.24 on multi-venue tokens,
  within 2x 52% vs 56%). CoinGecko's secondary pools of long-tail tokens hold less usable depth than their reported
  reserve (out-of-range concentrated liquidity, DLMM dynamic fees, stale pools); Jupiter often routes a $10k-$100k order
  through the main pool alone.
- **The fitted token-wide model is only slightly better than the single-pool model on the deepest venue**: median
  |log ratio| 0.51 vs 0.52 on multi-venue tokens, 0.86 vs 0.97 at $100k, 0.53 vs 0.63 at $10k; the median absolute
  error in pp is worse overall (0.048 vs 0.041). Both still overstate $100k impact on multi-venue tokens by a median
  factor of about 1.7 (log ratio −0.52 / −0.55): the missing depth is in venues CoinGecko does not list.
- The single-pool model on the deepest venue is already unbiased in the median (log ratio −0.00) at $100-$10k; the gap
  in the motivating example (BONK on Orca, model 2.7% vs Jupiter 0.5% at $10k) is the tail where Jupiter's own
  proprietary venues carry most of the order.
- Bands cover 89-96% of held-out quotes, but they are wide (about 1/25x to 10x).

**Revisions after looking at the test table.** The held-out table was printed for three earlier variants before this
one was fixed: (1) all venues at full reserve, fee-aware impact, k ≥ 1, criterion over all quotes (chose k = 1; worse than
single-pool); (2) k allowed below 1, a relative venue cutoff and the depth-only measure (chose k = 0.66, which also
shrank single-venue tokens; worse); (3) the weight w, with the criterion on quotes ≥ $10k only. The final criterion
(mean over sizes) and the exclusion of pools where the token is the quote of another non-major token (it let a $1.6B
fake-stablecoin pool become a token's deepest venue) came after those looks, so the test tokens are no longer a clean
hold-out: read the table as optimistic.

**Clean held-out (added 2026-12-08).** The token split hashes the mint (`tok:<mint>`), while the single-pool calibration split hashes the **pool address**. The
two splits are independent, and many labelled tokens were taken from the pool benchmark's pools, so a test token can trade
in a pool whose Jupiter quotes fitted the single-pool family curves (train-fit) or their band (train-calibration). The
token-wide and learned-depth models evaluate those same family curves on the token's venues, so such a token is partly
in-sample for all of them. `data/benchmarks/fitcal-pools.json` (`scripts/fitcal-pools.ts`) lists every pool in a shipped
model's fit / calibration set: the single-pool model's 210 train-fit / train-cal pools, the venues of the token-wide
model's 90 train + calibration tokens (281 pools) and the venues of the learned-depth model's 216 train + calibration
tokens (1,151 pools). A test token is **clean** when no pool of its CoinGecko token -> pools list is in that set. Only **8 of the 34 test tokens are clean** (60 quotes); 26 (185 quotes)
have a pool in a fit / calibration set. The tables below are recomputed from the 2026-12-07 quotes with the shipped
calibration (no refit, no new quote: `npx tsx scripts/jupiter-token-benchmark.ts --phase=heldout-clean`, which first checks
that it reproduces the table above exactly); both are in `data/benchmarks/jupiter-token-2026-12-07.json`
(`heldOutClean`, `heldOutInSample`).

Clean test tokens:

| group | quotes / tokens | Jupiter median % | single-pool | plain split | token-wide |
| --- | --- | --- | --- | --- | --- |
| all | 60 / 8 | 0.581 | 0.040 / 0.01 / -0.00 / 65% / 83% | 0.064 / 0.15 / +0.00 / 65% / — | 0.027 / 0.01 / +0.00 / 63% / 83% |
| multi-venue | 36 / 5 | 0.427 | 0.354 / 1.33 / +0.13 / 42% / 72% | 0.490 / 1.19 / +0.17 / 42% / — | 0.374 / 1.41 / +0.14 / 39% / 72% |
| single-venue (control) | 24 / 3 | 0.854 | 0.002 / 0.00 / -0.00 / 100% / 100% | 0.002 / 0.00 / -0.00 / 100% / — | 0.002 / 0.00 / -0.00 / 100% / 100% |
| all, ≥ $10k | 28 / 8 | 7.876 | 0.117 / 0.01 / -0.00 / 71% / 86% | 0.490 / 0.14 / +0.00 / 68% / — | 0.074 / 0.01 / -0.00 / 64% / 86% |
| multi, $100 | 10 / 5 | 0.056 | 0.190 / 1.45 / +0.14 / 40% / 80% | 0.054 / 1.18 / -0.00 / 40% / — | 0.103 / 1.18 / +0.14 / 50% / 80% |
| multi, $1k | 10 / 5 | 0.315 | 2.059 / 2.50 / +0.59 / 30% / 60% | 0.217 / 1.97 / +0.17 / 40% / — | 1.451 / 2.25 / +0.60 / 30% / 60% |
| multi, $10k | 9 / 5 | 3.036 | 14.928 / 1.61 / -0.01 / 44% / 56% | 1.229 / 1.79 / +0.20 / 33% / — | 11.840 / 1.75 / +0.01 / 33% / 56% |
| multi, $100k | 7 / 4 | 23.858 | 5.035 / 0.62 / +0.13 / 57% / 100% | 3.094 / 0.46 / +0.37 / 57% / — | 4.788 / 0.72 / +0.15 / 43% / 100% |

In-sample test tokens (control):

| group | quotes / tokens | Jupiter median % | single-pool | plain split | token-wide |
| --- | --- | --- | --- | --- | --- |
| all | 185 / 26 | 0.120 | 0.041 / 0.41 / -0.00 / 63% / 98% | 0.072 / 0.55 / +0.12 / 58% / — | 0.050 / 0.38 / +0.02 / 63% / 97% |
| multi-venue | 140 / 18 | 0.118 | 0.044 / 0.48 / -0.00 / 60% / 98% | 0.099 / 0.62 / +0.30 / 54% / — | 0.060 / 0.48 / +0.03 / 61% / 97% |
| single-venue (control) | 45 / 8 | 0.131 | 0.034 / 0.09 / +0.00 / 71% / 98% | 0.034 / 0.09 / +0.00 / 71% / — | 0.034 / 0.09 / +0.00 / 71% / 98% |
| all, ≥ $10k | 87 / 25 | 0.667 | 0.236 / 0.63 / -0.27 / 53% / 95% | 0.371 / 0.74 / +0.01 / 48% / — | 0.366 / 0.58 / -0.16 / 54% / 94% |
| multi, $100 | 36 / 18 | 0.014 | 0.007 / 0.20 / -0.00 / 75% / 100% | 0.017 / 0.45 / +0.21 / 69% / — | 0.010 / 0.20 / +0.07 / 75% / 100% |
| multi, $1k | 36 / 18 | 0.073 | 0.023 / 0.43 / +0.00 / 67% / 100% | 0.041 / 0.57 / +0.45 / 61% / — | 0.030 / 0.41 / +0.17 / 67% / 100% |
| multi, $10k | 36 / 18 | 0.379 | 0.112 / 0.56 / -0.26 / 58% / 100% | 0.269 / 0.80 / +0.27 / 44% / — | 0.120 / 0.46 / -0.14 / 58% / 97% |
| multi, $100k | 32 / 16 | 3.431 | 1.320 / 1.01 / -0.72 / 38% / 91% | 1.633 / 1.01 / +0.10 / 41% / — | 1.312 / 0.88 / -0.60 / 41% / 91% |

Eight tokens (5 multi-venue) are too few to say anything about the token-wide model held out: on them it is about equal to
the single-pool model (multi-venue median |log ratio| 1.41 vs 1.33), and the all-token row is dominated by three
single-venue tokens where both are exact. The table above is mostly in-sample for the family curves both models use.

### How the Risk Card uses it

The card fetches the token's pool list (CoinGecko token → pools, a 10-minute in-memory cache, its own client so it does
not queue behind the card's other CoinGecko requests, at most 1 s of extra wait after the other requests; a late list
still fills the cache), adds the card's own pool when it is missing (with its probe-measured fee when there is one),
and shows **"Token-wide impact (all N pools)"** with its 90% band in the "Model vs Jupiter" section, next to the
single-pool model and Jupiter. Verdict and sizing use Jupiter when it answers. **Since 2026-12-08 the token-wide
estimate is reference only** (`TOKEN_WIDE_AS_FALLBACK = false`): on the clean held-out tokens it is slightly worse than
the single-pool model, so without Jupiter the card uses the single-pool model and the divergence flag compares Jupiter
with the single-pool band. Before that change the token-wide estimate was the fallback and drove the flag.

Before / after on the two reference pools (local `npm start`, live quotes minutes apart, so Jupiter and the probe-anchored
single-pool number move between runs; impact %):

| pool, size | before: Jupiter | before: model (band) | after: Jupiter | after: single-pool (band) | after: token-wide (band) |
| --- | --- | --- | --- | --- | --- |
| BONK/SOL Orca `5zpy…uyA9`, $1k | 0.019 | 0.175 (0.005-0.520) | 0.046 | 0.133 (0.000-0.403) | 0.101, 11 pools (0.000-1.153) |
| BONK/SOL Orca, $10k | 0.472 | 2.070 (0.248-5.755) | 0.404 | 1.573 (0.184-4.383) | 1.214 (0.030-11.952) |
| SOL/USDC Orca `Czfq…44zE`, $1k | 0.004 | 0.0007 (0-0.073) | 0.002 | 0.0007 (0-0.073) | 0.0007, 4 pools (0-0.181) |
| SOL/USDC Orca, $10k | 0.000 | 0.009 (0-0.110) | 0.003 | 0.009 (0-0.110) | 0.009 (0-0.258) |

With `ACTUARY_DISABLE_JUPITER=1` at $10k the card used the token-wide estimate: BONK 1.214% (single-pool 1.311%), SOL/USDC
0.009%. The BONK gap to Jupiter stays large: Jupiter routed through Scorch and BisonFi, which CoinGecko does not list.

Latency (same machine, `npm start`, $1k, one request each): before 2.03-2.18 s total on 7 requests (the 4 above at
$1k/$10k, cbBTC, Fartcoin, PUMP); after 2.04-2.21 s on the same pools. The token pool lookup took 0.20-0.32 s when
uncached (in parallel with the rest) and 1-6 ms cached. A first version on the shared CoinGecko client (30 requests per
minute) added about 2 s per uncached token, queued behind the card's other requests.

### Limitations

- The fit chose to keep secondary pools at 5% of their listed reserve and no unobserved depth: on this sample the token-wide
  model is close to "the deepest pool plus a little". It does not capture proprietary venues, which carry most of the
  order for liquid tokens (BONK, LSTs, stables, xStocks) and none for most long-tail tokens.
- One day, 124 tokens, 34 test tokens; the test set was looked at before the final choice (above).
- Fees are DEX defaults (CoinGecko reports no fee tier); hops are flat and not measured above the Price API's noise.
- CoinGecko's list is the top 20 pools of the token; buys are paid in SOL (USDC for SOL), sells go to SOL.

## Learned effective depth (v3)

The token-wide model splits the order across the pools CoinGecko lists, and the fit kept only 5% of the secondary
reserves. Jupiter's own routes show that the depth a token really has differs from the listed reserve in both
directions (proprietary venues add depth for liquid tokens; listed secondary pools are partly unusable for long-tail
tokens). v3 learns that **effective depth** directly. Code: `src/lib/core/learned-depth.ts` (pure),
`scripts/jupiter-depth-benchmark.ts` (collection, fit, held-out table); aggregates, coefficients, selection and the token
list (no raw CoinGecko data) are in `data/benchmarks/jupiter-depth-2026-12-07.json`; the generated constants in
`src/lib/core/learned-depth-calibration.ts`.

### Labels

For each observation (token, USD size, buy or sell) the label is the **D_eff implied by Jupiter's best route**: the depth
for which the deepest venue's calibrated family curve reproduces Jupiter's measured impact. Observations: 1,986 on 310
tokens, from the token benchmark (848), the pool benchmark's best-route buys (281 + 104), and two new lite-api quote runs
(587 + 166; large caps, LSTs, stables, memecoins; quotes only). Excluded: 6 pathological pools, 20 tokens with no usable
venue, 7 with no route. Of the 310 tokens, 124 are "liquid" (venue reserves >= $1M) and 186 long-tail.

### Features and model

- **Features** (from the token -> pools list the card already fetches; 15 in the chosen model): log reserve of the deepest
  venue, log ratio of the other venues' reserve to it, log venue count, DEX family flags (CLMM, DLMM, DAMM, bonding curve),
  side (sell), log turnover, log 24h transactions, log average trade size, log token age, a "listed on CoinGecko" flag,
  and two peg flags (USD-pegged, SOL-pegged). Missing values are imputed from the train data and standardized features
  are clamped.
- **Form**: the deepest venue's calibrated curve evaluated on D_eff = R_deep * exp(c + w.z + beta ln(S/R)), with z the
  standardized features, S the order size, R the deepest reserve, c the intercept (0.338) and beta the size slope (global,
  0.052). **Ridge** (lambda = 0.001) with a **Huber loss (delta 0.2)** on the log impact. Choices (curve, size slope,
  floor, Huber delta, lambda, feature set) were made by **grouped 5-fold CV on train tokens**
  (folds never split a token), criterion: mean over $100 / $1k / $10k / $100k of the median |log ratio|. Chosen CV
  0.277 (activity + peg feature set) vs 0.383 for single-pool and 0.382 for token-wide on the same train quotes.
- **Split by token** (hash of the mint, the token benchmark's split): train 151 tokens / 969 quotes, calibration 65 / 424,
  test 94 / 593. Coefficients use train only, the band uses calibration only, the test tokens are used for the table below.
- **Conformal band** (split conformal on calibration tokens, 90%): log((Jupiter + 0.02) / (model + 0.02)) in
  [-1.95, 2.28] overall (per-size bands are in the calibration file). Its coverage on the calibration tokens is 92.0%.
- **Gating rule (designed; switched off 2026-12-08)**: v3 was used as the fallback cost only where the token's total listed
  venue reserve is >= $1M (`learnedDepthApplies`, gate `minTotalReserveUsd` = 1,000,000). The clean held-out evaluation
  (below) showed v3 losing to the single-pool model even on liquid clean tokens, so `LEARNED_DEPTH_AS_FALLBACK = false`
  in `src/lib/server/riskcard.ts`: the Risk Card shows the v3 number labelled "reference only" for every token, and the
  fallback without Jupiter is the single-pool model: the token-wide model is also slightly worse than it on clean tokens
  (liquid 0.23 vs 0.19, multi-venue 0.71 vs 0.67), so `TOKEN_WIDE_AS_FALLBACK = false` too and both are shown "reference
  only". With Jupiter available, verdict and sizing use Jupiter; the divergence flag compares Jupiter with the fallback model's band. The daily benchmark still reports the
  "gated (v3 if liquid)" column so the rule can be re-enabled if clean data ever supports it.
- Fitted D_eff / R_deep at $10k: liquid tokens median 0.99 (p10 0.71, p90 36.2; the tail is the proprietary-venue
  tokens), long-tail median 1.10 (p10 0.39, p90 1.43).

### Held-out results (94 test tokens, 593 quotes)

**Partly in-sample**: 51 of these 94 tokens trade in a pool that fitted or calibrated a model; the clean held-out table
(43 tokens) is in "Clean held-out" below and changes the liquid-token conclusion.

Cells: median |error| (pp) / median |log ratio| of impact (Jupiter / model) / within 2x / 90% band coverage. Single-pool
and token-wide are the earlier models (single-pool band, token-wide band); v3 and gated use the v3 band (gated = v3 where
the gate applies, else token-wide). The multi-venue group is only printed overall (not per size).

| group | quotes / tokens | Jupiter median % | single-pool | token-wide | v3 (all tokens) | gated (v3 if liquid) |
| --- | --- | --- | --- | --- | --- | --- |
| all | 593 / 94 | 0.283 | 0.046 / 0.22 / 68% / 96% | 0.050 / 0.23 / 67% / 96% | 0.086 / 0.25 / 70% / 96% | 0.058 / 0.24 / 69% / 97% |
| multi-venue | 346 / 49 | 0.222 | 0.107 / 0.52 / 57% / 94% | 0.126 / 0.52 / 56% / 94% | 0.125 / 0.47 / 61% / 95% | 0.116 / 0.48 / 60% / 95% |
| single-venue | 247 / 45 | 0.361 | 0.018 / 0.02 / 83% / 98% | 0.018 / 0.02 / 83% / 98% | 0.072 / 0.11 / 83% / 99% | 0.033 / 0.04 / 83% / 98% |
| liquid (≥ $1M) | 331 / 46 | 0.059 | 0.034 / 0.41 / 62% / 96% | 0.039 / 0.42 / 62% / 96% | 0.043 / 0.35 / 65% / 98% | 0.043 / 0.35 / 65% / 98% |
| long-tail (< $1M) | 262 / 48 | 2.187 | 0.105 / 0.04 / 76% / 96% | 0.110 / 0.05 / 74% / 95% | 0.247 / 0.16 / 76% / 95% | 0.110 / 0.05 / 74% / 95% |
| all, $10k | 173 / 89 | 1.159 | 0.105 / 0.29 / 66% / 97% | 0.116 / 0.25 / 66% / 97% | 0.167 / 0.26 / 69% / 96% | 0.125 / 0.25 / 68% / 96% |
| all, $100k | 116 / 61 | 5.819 | 0.639 / 0.57 / 54% / 91% | 0.656 / 0.54 / 55% / 91% | 1.339 / 0.40 / 60% / 97% | 0.684 / 0.41 / 59% / 97% |
| liquid, $10k | 90 / 45 | 0.314 | 0.050 / 0.50 / 57% / 99% | 0.051 / 0.52 / 58% / 98% | 0.070 / 0.37 / 61% / 97% | 0.070 / 0.37 / 61% / 97% |
| liquid, $100k | 77 / 41 | 2.681 | 0.662 / 0.97 / 44% / 87% | 0.657 / 0.86 / 45% / 88% | 0.816 / 0.57 / 52% / 96% | 0.816 / 0.57 / 52% / 96% |
| long-tail, $10k | 83 / 44 | 5.281 | 0.521 / 0.03 / 76% / 95% | 0.539 / 0.04 / 76% / 95% | 0.820 / 0.14 / 78% / 95% | 0.539 / 0.04 / 76% / 95% |
| long-tail, $100k | 39 / 20 | 23.804 | 0.315 / 0.01 / 74% / 97% | 0.355 / 0.02 / 74% / 97% | 2.860 / 0.14 / 77% / 100% | 0.355 / 0.02 / 74% / 97% |

Reading:

- **Liquid tokens, where the gate applies**: v3 lowers the median |log ratio| from 0.41 (single-pool) to 0.35 overall, from
  0.50 to 0.37 at $10k and from 0.97 to 0.57 at $100k, and within 2x goes from 44% to 52% at $100k. The median |error| in pp is
  slightly *worse* (0.043 vs 0.034 overall; 0.816 vs 0.662 pp at $100k) because the larger impacts are
  reproduced more often, which costs absolute error on the big ones.
- **v3 hurts long-tail and single-venue tokens** if applied everywhere: long-tail median |log ratio| 0.16 vs 0.04 (single-pool),
  and 0.14 vs 0.01 at $100k (median |error| 2.860 pp vs 0.315 pp); single-venue 0.11 vs 0.02. For those tokens the listed
  reserve is already the usable depth, and v3's extra freedom adds noise. That is why the Risk Card gates it.
- **Gated** (the live rule) recovers the long-tail rows (0.05 / 0.02 at $100k, same as token-wide) and keeps the liquid
  gains. Overall it is still not better than single-pool in median |error| (0.058 vs 0.046 pp) and about equal in median
  |log ratio| (0.24 vs 0.22): the improvement is confined to liquid tokens at $10k and above, and to multi-venue tokens
  (0.48 vs 0.52).
- Band coverage on the test tokens is 95-98% for v3 and gated overall (96% / 97%), wide like the earlier bands; single-pool
  at $100k on liquid tokens covers only 87%, v3 96%.

### Clean held-out (added 2026-12-08)

The token split hashes the mint (`tok:<mint>`), while the single-pool calibration split hashes the **pool address**. The
two splits are independent, and many labelled tokens were taken from the pool benchmark's pools, so a test token can trade
in a pool whose Jupiter quotes fitted the single-pool family curves (train-fit) or their band (train-calibration). The
token-wide and learned-depth models evaluate those same family curves on the token's venues, so such a token is partly
in-sample for all of them. `data/benchmarks/fitcal-pools.json` (`scripts/fitcal-pools.ts`) lists every pool in a shipped
model's fit / calibration set: the single-pool model's 210 train-fit / train-cal pools, the venues of the token-wide
model's 90 train + calibration tokens (281 pools) and the venues of the learned-depth model's 216 train + calibration
tokens (1,151 pools). A test token is **clean** when no pool of its CoinGecko token -> pools list is in that set. **51 of the 94 test tokens** (313 quotes) have such a pool; **43 are clean** (280 quotes). Recomputed from the
2026-12-07 quotes with the shipped calibration (no refit, no new quote:
`npx tsx scripts/jupiter-depth-benchmark.ts --phase=heldout-clean`, which first reproduces the table above exactly); both
tables are in `data/benchmarks/jupiter-depth-2026-12-07.json` (`heldOutClean`, `heldOutInSample`).

Clean test tokens (43 tokens, 280 quotes):

| group | quotes / tokens | Jupiter median % | single-pool | token-wide | v3 (all tokens) | gated (v3 if liquid) |
| --- | --- | --- | --- | --- | --- | --- |
| all | 280 / 43 | 0.569 | 0.042 / 0.04 / 74% / 95% | 0.047 / 0.05 / 73% / 95% | 0.132 / 0.17 / 75% / 95% | 0.079 / 0.12 / 74% / 95% |
| multi-venue | 113 / 17 | 0.607 | 0.393 / 0.67 / 51% / 89% | 0.525 / 0.71 / 49% / 88% | 0.585 / 0.54 / 55% / 87% | 0.514 / 0.70 / 50% / 88% |
| single-venue | 167 / 26 | 0.550 | 0.013 / 0.01 / 90% / 99% | 0.013 / 0.01 / 90% / 99% | 0.067 / 0.10 / 89% / 100% | 0.029 / 0.04 / 90% / 99% |
| all, $10k | 78 / 42 | 2.337 | 0.100 / 0.03 / 72% / 95% | 0.174 / 0.04 / 73% / 94% | 0.206 / 0.14 / 74% / 94% | 0.172 / 0.11 / 73% / 94% |
| all, $100k | 56 / 32 | 16.667 | 0.285 / 0.02 / 68% / 98% | 0.414 / 0.05 / 68% / 98% | 2.351 / 0.23 / 70% / 100% | 0.977 / 0.11 / 68% / 98% |
| liquid (≥ $1M) | 111 / 17 | 0.171 | 0.016 / 0.19 / 70% / 98% | 0.024 / 0.23 / 70% / 97% | 0.076 / 0.29 / 71% / 97% | 0.076 / 0.29 / 71% / 97% |
| long-tail (< $1M) | 169 / 26 | 2.235 | 0.094 / 0.04 / 77% / 93% | 0.094 / 0.04 / 75% / 93% | 0.190 / 0.15 / 78% / 93% | 0.094 / 0.04 / 75% / 93% |
| liquid, $10k | 29 / 17 | 0.894 | 0.024 / 0.31 / 59% / 100% | 0.054 / 0.44 / 62% / 97% | 0.092 / 0.34 / 62% / 97% | 0.092 / 0.34 / 62% / 97% |
| liquid, $100k | 26 / 16 | 9.707 | 0.525 / 0.15 / 58% / 100% | 0.897 / 0.40 / 58% / 100% | 1.156 / 0.41 / 58% / 100% | 1.156 / 0.41 / 58% / 100% |
| long-tail, $10k | 49 / 25 | 4.767 | 0.316 / 0.03 / 80% / 92% | 0.500 / 0.03 / 80% / 92% | 0.354 / 0.09 / 82% / 92% | 0.500 / 0.03 / 80% / 92% |
| long-tail, $100k | 30 / 16 | 23.366 | 0.229 / 0.01 / 77% / 97% | 0.177 / 0.01 / 77% / 97% | 2.776 / 0.11 / 80% / 100% | 0.177 / 0.01 / 77% / 97% |

In-sample test tokens (control; 51 tokens, 313 quotes):

| group | quotes / tokens | Jupiter median % | single-pool | token-wide | v3 (all tokens) | gated (v3 if liquid) |
| --- | --- | --- | --- | --- | --- | --- |
| all | 313 / 51 | 0.107 | 0.046 / 0.38 / 62% / 96% | 0.051 / 0.38 / 62% / 96% | 0.058 / 0.34 / 65% / 98% | 0.048 / 0.34 / 65% / 98% |
| multi-venue | 233 / 32 | 0.102 | 0.046 / 0.47 / 60% / 97% | 0.063 / 0.48 / 60% / 97% | 0.053 / 0.41 / 64% / 98% | 0.051 / 0.39 / 64% / 99% |
| single-venue | 80 / 19 | 0.147 | 0.042 / 0.11 / 69% / 96% | 0.042 / 0.11 / 69% / 96% | 0.075 / 0.16 / 69% / 96% | 0.048 / 0.11 / 69% / 96% |
| all, $10k | 95 / 47 | 0.434 | 0.110 / 0.45 / 61% / 99% | 0.110 / 0.41 / 61% / 99% | 0.144 / 0.31 / 65% / 98% | 0.116 / 0.31 / 64% / 98% |
| all, $100k | 60 / 29 | 2.016 | 0.695 / 1.00 / 42% / 83% | 0.660 / 0.88 / 43% / 85% | 0.671 / 0.59 / 52% / 95% | 0.606 / 0.60 / 52% / 95% |
| liquid (≥ $1M) | 220 / 29 | 0.045 | 0.041 / 0.48 / 57% / 95% | 0.044 / 0.48 / 58% / 95% | 0.038 / 0.40 / 62% / 98% | 0.038 / 0.40 / 62% / 98% |
| long-tail (< $1M) | 93 / 22 | 2.017 | 0.115 / 0.24 / 73% / 100% | 0.159 / 0.17 / 73% / 99% | 0.337 / 0.19 / 71% / 98% | 0.159 / 0.17 / 73% / 99% |
| liquid, $10k | 61 / 28 | 0.102 | 0.051 / 0.60 / 56% / 98% | 0.051 / 0.52 / 56% / 98% | 0.057 / 0.51 / 61% / 97% | 0.057 / 0.51 / 61% / 97% |
| liquid, $100k | 51 / 25 | 0.407 | 0.692 / 1.17 / 37% / 80% | 0.654 / 0.94 / 39% / 82% | 0.591 / 0.73 / 49% / 94% | 0.591 / 0.73 / 49% / 94% |
| long-tail, $10k | 34 / 19 | 5.477 | 0.617 / 0.26 / 71% / 100% | 0.634 / 0.20 / 71% / 100% | 1.143 / 0.15 / 74% / 100% | 0.634 / 0.20 / 71% / 100% |
| long-tail, $100k | 9 / 4 | 23.957 | 2.476 / 0.37 / 67% / 100% | 2.576 / 0.41 / 67% / 100% | 3.207 / 0.34 / 67% / 100% | 2.576 / 0.41 / 67% / 100% |

Reading (old table vs clean):

- **The clean set is a different mix**: 26 of its 43 tokens are single-venue and 26 long-tail, where the deepest pool is
  the route and every model is close to exact. So the all-token rows *improve* on clean tokens (single-pool median |log
  ratio| 0.22 → 0.04) while the in-sample tokens score worse (0.38). The contamination did not flatter the old table
  overall; it mixed two populations.
- **Liquid tokens, where v3 is gated in**: the old table showed v3 better than single-pool (median |log ratio| 0.35 vs
  0.41 overall, 0.57 vs 0.97 at $100k). On the **17 clean liquid tokens** it is not: 0.29 vs 0.19 overall, 0.34 vs 0.31
  at $10k and 0.41 vs 0.15 at $100k (16 tokens); the median |error| in pp is also worse (1.156 vs 0.525 at $100k). The
  liquid gain of the old table comes from the in-sample tokens (0.40 vs 0.48; 0.73 vs 1.17 at $100k). With 17 tokens this
  is weak evidence, but the claim that v3 improves liquid tokens is **not supported on clean held-out tokens**. The gate is
  unchanged (no refit); the daily benchmark below scores clean tokens only and will add evidence over days.
- **Long-tail tokens**: the old conclusion holds on clean tokens: v3 hurts (0.15 vs 0.04), the gated rule recovers
  token-wide's numbers (0.04).
- Band coverage on clean tokens: 92-100% by group for every model, except multi-venue (87-89%).

### Examples (both are train tokens, so their fit is in-sample)

| token, size | Jupiter % | single-pool % | token-wide % | v3 % (90% band) | D_eff / R_deep |
| --- | --- | --- | --- | --- | --- |
| BONK, $1k | 0.174 | 0.116 | 0.105 | 0.075 (0.003-1.093) | 1.50 |
| BONK, $10k | 0.517 | 1.375 | 1.270 | 0.785 (0.059-6.412) | 1.69 |
| SOL, $1k | 0.000 | 0.001 | 0.001 | 0.000 (0-0.215) | 64.43 |
| SOL, $10k | 0.000 | 0.009 | 0.009 | 0.000 (0-0.141) | 72.60 |

BONK: Jupiter's route runs through venues CoinGecko does not list; v3 raises its effective depth to about 1.7x the
deepest pool's reserve at $10k and moves the estimate from 1.375% toward Jupiter's 0.517%, but it is still 1.5x too high.
SOL: the effective depth is about 70x the deepest listed pool, so the estimate matches Jupiter's near-zero impact. Both
numbers are in-sample; the held-out evidence is the table above.

### Caveats

- **One day** (2026-12-07), one market regime; Jupiter quotes are best-route quotes, not fills, and impact is measured
  relative to the $1 quote.
- **The test set was looked at more than once.** The held-out table was printed for the final fit in `final.log`, again
  in `final-look1.log` (identical numbers), and again in `final2.log` after the gate had been added, so the gated column
  was designed after seeing v3 hurt long-tail and single-venue tokens on the test tokens. The CV runs (`cv2`-`cv9`) did not
  print a test table. Read the gated numbers as optimistic; the CV and calibration numbers were computed without the
  test tokens.
- v3 hurts long-tail and single-venue tokens (above), so the gate limited it to liquid tokens; the
  per-token gain for liquid tokens shows in median log ratio on all 94 test tokens but not on the 17 clean liquid tokens
  (see "Clean held-out"), and the median |error| in pp does not improve on either.
- 94 test tokens, 46 of them liquid; $100k has 61 tokens (41 liquid). The 15 coefficients are fitted on 151 tokens.
- The gate at $1M is a threshold on listed reserve, not a fitted parameter, and it was chosen after the test table showed the long-tail loss (above).
- The band is wide (log ratio -1.95 to 2.28, roughly 1/7x to 10x), so the divergence flag is a coarse check.

## Out-of-sample over days

The held-out tables above come from one day (2026-12-07). To see whether the frozen models hold across days and market
regimes, `npm run bench:daily` re-quotes a **fixed panel** every day and scores the models as they ship, without refitting
anything:

- **Panel** (`data/benchmarks/daily-panel.json`, 115 tokens, fixed on 2026-12-08): all 94 test tokens of the learned-depth
  benchmark plus 21 tokens of the same test split (hash of the mint) that no benchmark had quoted or fitted, added round robin
  over (DEX family of the deepest venue, liquid / long-tail) cells, the thinnest first. Family and class are frozen from the
  2026-12-07 pool lists so the groups stay fixed; the live gate is evaluated on each day's pool lists.
- **Clean held-out tokens only** (added 2026-12-08, after the first run): a test-split token can still trade in a pool that
  fitted or calibrated a model (see "Clean held-out" under the learned-depth section), so each panel token carries its pool
  addresses (CoinGecko lists of 2026-12-07 and 2026-12-08) and a flag: **65 clean** tokens are the held-out panel, **50
  in-sample** tokens (every one of them a depth-benchmark test token) stay as an **in-sample control group**, quoted and
  reported separately, never in the held-out metrics. A clean token whose pool list of the day holds a fit / calibration
  pool is scored with the control group that day. Replacing the in-sample tokens was tried from the cached candidates: of the
  test-split tokens never quoted, three were clean with a venue and two of those were fake listings (FDV $49B and $10T), so
  one in-sample token (HUMA, DAMM long-tail) was replaced by the remaining one (USCR, same cell, checked with 2 Jupiter
  quotes): panel version `daily-panel-2026-12-08-r2`, 852 planned requests. A test
  (`src/lib/bench/__tests__/daily.test.ts`) asserts that no clean token has a pool in the fit / calibration list.
- **Quotes**: Jupiter lite-api best route (quotes only, about 1 request/s): a $1 buy and the matching $1 sell (references),
  buys at $100 / $1k / $10k / $100k up to half the total venue reserve, sells at every other of those sizes (alternating by
  a hash of the mint): 852 planned requests (854 before the replacement above), about 15 minutes. Measured impact = 1 - rate / rate of the $1 quote on the same
  side; tokens whose $1 best-route round trip loses more than 20% are pathological (counted, not scored).
- **Models** (frozen): single-pool calibrated on the deepest venue (with the single-pool band of the held-out table above,
  log-ratio quantiles -2.93 / 2.47 from the calibration tokens), token-wide (its multi / single-venue band), learned depth v3
  on every token (its per-size band), and **gated** = the Risk Card's rule on that day's pool lists (v3 when the total venue
  reserve is >= $1M, else token-wide, else single-pool). CoinGecko token -> pools lists are fetched the same day.
- **Record**: `data/benchmarks/daily/<date>.json` holds aggregates only (metrics by group and model, coverage, pathological
  count, D_eff by class and its per-token drift vs the first daily run); `metrics` are the clean tokens', `metricsInSample` the control group's. The per-token D_eff baseline is derived from
  CoinGecko reserves and stays out of git (`data/cache/daily/`).
- **Unattended**: Jupiter 429 / 5xx / network errors are retried with backoff (5, 15, 30, 60 s); three requests in a row
  that still fail, an exhausted request budget (900), CoinGecko failing for more than 20% of the panel or fewer than half
  of the planned quotes coming back abort the run. The command stages its output and only writes the record and this table
  after the quote run, the report and the benchmark tests all passed, together (temp files in the destination folders
  renamed into place, rolled back if any step fails); on failure it exits non-zero with the repo unchanged.

The original held-out numbers to compare with are in "Clean held-out" above (43 clean test tokens: single-pool 0.042 / 0.04
/ 74% / 95%, gated 0.079 / 0.12 / 74% / 95%; the all-token table, 0.046 / 0.22 / 68% / 96% and 0.058 / 0.24 / 69% / 97%, is
partly in-sample).

**2026-12-08 record, before and after the clean filter.** The first run scored all 105 routed tokens as held-out (527
quotes: single-pool 0.058 / 0.18 / 69% / 95%, token-wide 0.073 / 0.20 / 69% / 95%, v3 0.102 / 0.23 / 71% / 95%, gated
0.073 / 0.20 / 69% / 95%). Re-scored from that run's own observations (`npx tsx scripts/jupiter-daily.ts
--rescore=<scratch> --date=2026-12-08`; it first checks that they reproduce the committed metrics exactly; no new quote, no
refit): 55 clean tokens / 265 quotes and 50 in-sample tokens / 262 quotes, in the tables below. As in the depth benchmark,
the clean tokens are mostly long-tail (38 of 55), so the all-token row improves (single-pool median |log ratio| 0.18 → 0.04)
while the liquid rows are close to the old ones (single-pool 0.42 → 0.48, v3 0.43 → 0.42 on 17 clean liquid tokens). The daily references are all $1 quotes; part of
the original table used the pool benchmark's $10 / $100 best-route buys as references, so the two are close but not
identical designs.

<!-- daily-benchmark:start -->
Days: 6 (2026-12-08 to 2026-12-13); panel daily-panel-2026-12-08-r2. Generated by `npm run bench:daily`.

Held-out metrics use **clean tokens only**: no pool of the token in any shipped model's fit / calibration set (`data/benchmarks/fitcal-pools.json`). The in-sample control tokens are quoted the same way and reported separately below.

Per day (clean held-out quotes). Cells: median |error| pp / median |log ratio| / within 2x / 90% band coverage.

| day | SOL $ | clean tokens scored / clean panel | quotes scored / planned (whole panel) | pathological | gate: learned depth | D_eff drift vs day 1 (median log, median abs) | Jupiter median % | single-pool | token-wide | v3 (all tokens) | gated (v3 if liquid) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-08 | 59.46 | 55 ¹ / 64 | 265 / 853 | 1 | 46 | baseline | 0.865 | 0.044 / 0.04 / 74% / 95% | 0.062 / 0.05 / 74% / 95% | 0.141 / 0.15 / 78% / 95% | 0.102 / 0.08 / 75% / 95% |
| 2026-12-09 | 59.00 | 52 / 65 | 246 / 851 | 1 | 43 | -0.008, 0.028 (100 tokens) | 1.101 | 0.093 / 0.06 / 74% / 96% | 0.117 / 0.09 / 74% / 94% | 0.216 / 0.17 / 76% / 94% | 0.129 / 0.10 / 74% / 94% |
| 2026-12-10 | 61.07 | 56 / 65 | 262 / 851 | 1 | 41 | -0.001, 0.042 (105 tokens) | 1.632 | 0.124 / 0.05 / 77% / 94% | 0.167 / 0.10 / 76% / 94% | 0.235 / 0.18 / 79% / 93% | 0.179 / 0.11 / 76% / 92% |
| 2026-12-11 | 57.45 | 53 / 65 | 245 / 851 | 1 | 40 | -0.020, 0.042 (102 tokens) | 1.542 | 0.190 / 0.13 / 75% / 94% | 0.258 / 0.16 / 75% / 96% | 0.270 / 0.18 / 75% / 92% | 0.293 / 0.16 / 73% / 93% |
| 2026-12-12 | 57.53 | 56 / 65 | 258 / 851 | 1 | 41 | -0.019, 0.059 (105 tokens) | 2.157 | 0.208 / 0.14 / 76% / 94% | 0.297 / 0.20 / 76% / 95% | 0.268 / 0.18 / 76% / 95% | 0.325 / 0.20 / 75% / 94% |
| 2026-12-13 | 57.69 | 55 / 65 | 251 / 851 | 1 | 40 | -0.039, 0.071 (104 tokens) | 2.570 | 0.306 / 0.15 / 76% / 94% | 0.510 / 0.25 / 74% / 94% | 0.325 / 0.23 / 76% / 92% | 0.510 / 0.24 / 73% / 92% |

In-sample control (panel tokens with a pool in a fit / calibration set; not held-out, shown for transparency).

| day | tokens scored | quotes | Jupiter median % | single-pool | token-wide | v3 (all tokens) | gated (v3 if liquid) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-08 | 50 | 262 | 0.199 | 0.071 / 0.38 / 63% / 95% | 0.076 / 0.39 / 63% / 95% | 0.072 / 0.37 / 65% / 94% | 0.063 / 0.40 / 63% / 94% |
| 2026-12-09 | 48 | 250 | 0.165 | 0.073 / 0.42 / 61% / 95% | 0.081 / 0.43 / 61% / 96% | 0.069 / 0.39 / 66% / 95% | 0.062 / 0.35 / 64% / 96% |
| 2026-12-10 | 49 | 254 | 0.203 | 0.089 / 0.45 / 61% / 94% | 0.097 / 0.46 / 61% / 95% | 0.087 / 0.44 / 61% / 94% | 0.082 / 0.46 / 60% / 95% |
| 2026-12-11 | 49 | 254 | 0.152 | 0.075 / 0.42 / 64% / 96% | 0.086 / 0.39 / 64% / 96% | 0.078 / 0.41 / 67% / 95% | 0.076 / 0.40 / 67% / 96% |
| 2026-12-12 | 49 | 254 | 0.186 | 0.104 / 0.51 / 58% / 95% | 0.106 / 0.49 / 59% / 95% | 0.083 / 0.45 / 60% / 93% | 0.081 / 0.49 / 59% / 94% |
| 2026-12-13 | 49 | 254 | 0.182 | 0.101 / 0.47 / 60% / 96% | 0.102 / 0.43 / 60% / 95% | 0.082 / 0.39 / 64% / 94% | 0.087 / 0.36 / 62% / 95% |

¹ No new quote, no refit: 2026-12-08: filter applied on 2026-12-08, after the run, from its 527 scored quotes on 105 tokens (the original record scored all of them as held-out).

Pooled over 6 day(s) by group, clean tokens (per-day statistics averaged with quote-count weights; n = quotes over all days).

| group | n | Jupiter median % | single-pool | token-wide | v3 (all tokens) | gated (v3 if liquid) |
| --- | --- | --- | --- | --- | --- | --- |
| all | 1527 | 1.642 | 0.160 / 0.10 / 75% / 94% | 0.234 / 0.14 / 75% / 95% | 0.241 / 0.18 / 77% / 93% | 0.255 / 0.15 / 74% / 93% |
| liquid | 494 | 0.224 | 0.089 / 0.43 / 62% / 96% | 0.119 / 0.44 / 64% / 96% | 0.148 / 0.41 / 63% / 91% | 0.162 / 0.41 / 62% / 90% |
| long-tail | 1033 | 2.693 | 0.220 / 0.07 / 82% / 93% | 0.284 / 0.09 / 80% / 94% | 0.292 / 0.13 / 83% / 95% | 0.284 / 0.09 / 80% / 94% |
| size:$100 | 413 | 0.186 | 0.022 / 0.14 / 79% / 94% | 0.030 / 0.18 / 78% / 94% | 0.041 / 0.21 / 80% / 93% | 0.029 / 0.17 / 78% / 94% |
| size:$1k | 448 | 1.029 | 0.114 / 0.14 / 76% / 93% | 0.127 / 0.20 / 76% / 94% | 0.133 / 0.18 / 76% / 92% | 0.125 / 0.20 / 75% / 92% |
| size:$10k | 389 | 10.351 | 0.515 / 0.04 / 78% / 93% | 0.646 / 0.06 / 78% / 94% | 0.659 / 0.06 / 79% / 91% | 0.604 / 0.06 / 77% / 91% |
| size:$100k | 277 | 16.643 | 0.578 / 0.08 / 64% / 97% | 1.054 / 0.17 / 64% / 98% | 2.074 / 0.29 / 70% / 98% | 0.991 / 0.20 / 65% / 96% |
| liquid $100k | 138 | 9.039 | 0.769 / 0.59 / 51% / 100% | 1.204 / 0.67 / 52% / 100% | 1.117 / 0.62 / 54% / 96% | 1.072 / 0.62 / 54% / 96% |
| long-tail $100k | 139 | 25.427 | 0.448 / 0.01 / 77% / 95% | 0.877 / 0.04 / 76% / 96% | 2.525 / 0.14 / 85% / 100% | 1.000 / 0.04 / 76% / 96% |
| buys | 1157 | 1.721 | 0.193 / 0.10 / 76% / 95% | 0.242 / 0.13 / 76% / 95% | 0.241 / 0.17 / 78% / 94% | 0.260 / 0.14 / 76% / 94% |
| sells | 370 | 1.170 | 0.102 / 0.06 / 73% / 91% | 0.187 / 0.21 / 72% / 94% | 0.277 / 0.22 / 73% / 91% | 0.207 / 0.20 / 71% / 91% |
<!-- daily-benchmark:end -->

## Known limitations of the death model

**What changed.** v1 under-predicted for silent pools: it was trained only on pool-days before a hindsight-dated death,
so silent days that end in death were never sampled (mean p7d about 3.5% whatever the silence; see the calibration
table in [Point-in-time death](#point-in-time-death-bt4)). v2 is trained on point-in-time labels with silent days
included and sees daysSilent, and its predictions track the observed rates by days silent.

**What remains.**

- The event is the app's own rule. P(death 7d) for a pool silent fewer than 7 days is low by construction (the 14-day
  rule cannot fire within 7 days); read P(death 30d) for such a pool. A declaration can later be undone (the pool trades
  again, or recovers above 10% of the peak): 1,593 of 2,701 pools had such a spell.
- Large AUCs come partly from the mechanics of the inactivity rule; on pools that traded on their last day the
  out-of-time AUC is 0.864 / 0.876 / 0.741 (1 / 7 / 30 days).
- 30-day probabilities are too low at the low end (decile 0.059 predicted vs 0.112 observed); 7-day probabilities in the
  top decile are a little too high (0.904 vs 0.845).
- One snapshot, one market regime, no reserve history (liquidity is masked), no point-in-time security data (masked).

**How the live Risk Card uses it.** The card computes the same features as training on the pool's full daily candle
history (paged back to creation, 180-day page stride, at most 8 pages, so about 4 years; older pages are cached in
memory for 6 hours), so daysSilent, the drawdown from the all-time peak and the days since it are point-in-time on live
candles, and daysSilent is the same number the dead/silent check shows. The response's `poolState.windowDays` is the
number of days actually checked, `historyFromT` its start, and `historyComplete` says whether it reaches pool creation
(when it does not, the peak may be older than the history). The app's own death rule (`poolDeath` with
`COINGECKO_DEATH_CONFIG`, the same check as Wallet Autopsy; at `asOf = now` it is the point-in-time state) runs on the
same history. Then:

- A pool dead by inactivity (no day with >= $100 volume for more than 14 days) gets BLOCK with the cause and date.
- A pool dead by the crash rule (a close more than 95% below the all-time peak, not back above 10% of that peak) gets
  BLOCK unless it is still actively trading. "Actively trading" means >= $100 volume on at least 5 of the last 7 closed
  daily bars **and** a current 24h volume (CoinGecko's pool attribute) of at least $10,000. Such a pool has
  `poolState.status = "crashed"` and gets CAUTION with the reason "crashed >95% from its all-time peak on <date> and never
  recovered above 10%; still trading, so not blocked". These thresholds are judgement calls, not estimated from data.
- For a dead or crashed pool the model's probabilities are out of sample (it is trained on pool-days that are not dead
  by the rule), so they are shown but do not set the verdict. A dead pool is sized 0; a crashed pool is sized from its
  bucket in the empirical Kelly table like any other pool (see [Sizing](#sizing-risk-card)).
- A pool with at least 1 full silent day (the last closed day had no >= $100 volume) gets at least CAUTION, and the
  reason quotes the model's P(death 30d) ("silence counts toward the 14-day inactivity rule"). The model now prices
  silence, but the verdict reads P(death 7d), which stays low for a pool silent fewer than 7 days, so the explicit rule
  keeps that risk visible. Pools that traded >= $100 yesterday are not affected. For both-major pools (SOL/USDC/USDT),
  which have no death model, the reason and caveat state the inactivity only.
- LP Lab and Wallet Autopsy use the same model on their own candle windows (LP Lab: the last 100 days), so their
  drawdown features see the peak within that window only.
