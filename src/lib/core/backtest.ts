// Event-driven backtester contrasting the usual survivorship-biased backtest ("naive")
// with one that includes the graveyard and realistic AMM costs ("honest").
// Methodology and its known limits: docs/METHODOLOGY.md.
import type { BacktestResult, BacktestSummary, Candle, PoolFeatures, PoolRecord, UnixSec } from "../types";
import { DEFAULT_FEE_PCT, swapCost } from "./cost";
import { calibratedCost, calibratedFeePct, type ImpactCalibration } from "./impact";
import { IMPACT_CALIBRATION } from "./impact-calibration";
import {
  deadSpellAt,
  nextDeclarationAfter,
  poolDeath,
  poolDeathTimeline,
  type DeathConfig,
  type DeathResult,
  type DeathSpell,
  type DeathTimeline,
} from "./death";
import { computeFeatures } from "./features";
import { dataVersion } from "./receipt";
import { historicalVarCvar, maxDrawdown } from "./risk";
import { POINT_IN_TIME_MASK, buildScheduledObservations, maskObservations, predictDeath, trainSurvivalModel, truncatePoolsAt, type SurvivalModel } from "./survival";
import {
  DAY,
  lastIndexAtOrBefore,
  liquidityEstimate,
  poolStartT,
  reserveAt,
  toDailyBars,
  trailingVolumeUsd,
  type PoolWithHistory,
} from "./util";

/**
 * Version of the backtest methodology. Recorded in every result's params (and so in receipts).
 * bt4: bt3 without lookahead: honest-mode death exits happen when the death rule fires on the data known then
 *      (core deathTimeline: inactivity 14 days after the last >= $100 day, a crash at the close of a >95% drawdown),
 *      not on the hindsight death date; the survival filter is the point-in-time model (point-in-time labels, silence
 *      and drawdown features, no snapshot security or liquidity features), trained on data <= splitT.
 * bt3: bt2 with honest-mode costs from the per-DEX-family model calibrated on Jupiter quotes (impact.ts; exact curve for
 *      pump.fun) instead of constant product with a 0.25% default fee.
 * bt2: lookahead-free volume entry filter, liquidity proxy floored by volume, fraction-of-equity sizing,
 *      graveyard share reported. (bt1 = the original engine: snapshot-anchored reserve filter, fixed $ sizing.)
 */
export const BACKTEST_VERSION = "bt4";

/** Default share of current (marked-to-market) equity put into each new position. */
export const DEFAULT_POSITION_FRAC = 0.1;

export interface StrategyParams {
  /** Buy at the first daily bar where pool age >= entryAgeDays (and < entryAgeDays + entryWindowDays). */
  entryAgeDays: number;
  /**
   * Only buy if the pool traded at least this much (USD) in the 24h before entry. Lookahead-free:
   * computed from candles at or before the entry time.
   */
  minVolume24hUsd?: number;
  /**
   * Only buy if the estimated TVL at entry >= this (USD). CAUTION: without a reserve history the estimate
   * is the sqrt-price proxy anchored at the END-of-data reserve, so the filter leaks the future (pools
   * whose LP was later pulled look illiquid at entry and are silently dropped). Prefer minVolume24hUsd.
   */
  minReserveUsd?: number;
  /** Max holding period, days. */
  holdDays: number;
  /** Take-profit limit at entry * (1 + TP/100), filled intrabar at that price (or a gapped-up open). */
  takeProfitPct?: number;
  /** Stop at entry * (1 - SL/100), filled intrabar at that price (or a gapped-down open). */
  stopLossPct?: number;
  /** Skip the trade if the survival model's p7d at entry exceeds this. Requires opts.model. */
  maxP7d?: number;
  /**
   * Fixed USD per trade. If omitted, each trade is positionFrac of current marked-to-market equity.
   * Fixed sizing on a shrinking account silently raises leverage, so fractional sizing is the default.
   */
  positionUsd?: number;
  /** Share of current equity per trade when positionUsd is not set (default 0.1). */
  positionFrac?: number;
  /** Starting cash (default 10,000). A trade is skipped if cash < its size. */
  initialCapitalUsd?: number;
  /** Entry tolerance in days (default 1): no bar in [A, A+w) days of age -> no trade. */
  entryWindowDays?: number;
}

export interface BacktestOptions {
  /** Survival model for the maxP7d filter; must be trained on data before startT. */
  model?: SurvivalModel;
  /** Only enter trades at/after this time. Defaults to model.trainedUntil when a model is given. */
  startT?: UnixSec;
  /** End of data (snapshot time); default = latest candle across pools. */
  endT?: UnixSec;
  deathConfig?: Partial<DeathConfig>;
  /** Escape hatch for demos: allow a model trained on data after startT. Default false (throws). */
  allowLookahead?: boolean;
  /**
   * Liquidity used for execution costs: "estimate" (default; util.liquidityEstimate, proxy floored by
   * trailing volume) or "sqrtProxy" (raw util.reserveAt, the bt1 behaviour; kept for diagnostics).
   */
  costLiquidity?: "estimate" | "sqrtProxy";
  /**
   * Execution-cost model of the honest variant: "calibrated" (default; the per-DEX-family model fitted on Jupiter quotes,
   * src/lib/core/impact.ts, with the exact pump.fun curve) or "constant-product" (x*y=k on the reserve with a 0.25% default
   * fee, the bt2 model; kept for comparison).
   */
  costModel?: "calibrated" | "constant-product";
  /** Calibration for costModel "calibrated" (default IMPACT_CALIBRATION). */
  calibration?: ImpactCalibration;
  /**
   * When honest-mode death exits happen: "pointInTime" (default, bt4) at the moment the death rule fires on the data
   * known then; "hindsight" (bt3) on the death date of detectDeath over the full data (lookahead; diagnostics only).
   */
  deathExitTiming?: "pointInTime" | "hindsight";
}

export type ExitReason = "tp" | "sl" | "time" | "death" | "endOfData";

export interface Trade {
  address: string;
  name: string;
  entryT: UnixSec;
  exitT: UnixSec;
  entryPrice: number;
  exitPrice: number;
  /** Cash paid. */
  entryUsd: number;
  /** Mid-price value of the tokens received at entry (entryUsd minus entry costs; = entryUsd without costs). */
  entryValueUsd: number;
  /** Cash received at exit (after exit fee + impact when costs apply). */
  exitUsd: number;
  returnPct: number;
  entryCostPct: number;
  exitCostPct: number;
  /** Liquidity (USD TVL) assumed for the entry / exit swaps. */
  entryLiqUsd: number;
  exitLiqUsd: number;
  /** Trailing 24h volume at entry (USD). */
  entryVolume24hUsd: number;
  exitReason: ExitReason;
  /** The pool was dead by the app's rule, judged point-in-time, at some moment between entryT and exitT. */
  poolDied: boolean;
  /** The pool is dead by the end of the data (it is in the graveyard), whenever it died. */
  poolDeadByEnd: boolean;
  p7d?: number;
}

export interface BacktestRun extends BacktestResult {
  trades: { naive: Trade[]; honest: Trade[] };
}

/**
 * One way of running the strategy. The naive and honest backtests differ ONLY in these three switches;
 * entry signals, exit rules and the portfolio are identical.
 */
export interface Variant {
  /** "survivors": only pools alive at the end of data (survivorship bias); "all": graveyard included. */
  universe: "survivors" | "all";
  /** Pay pool fee + constant-product price impact at entry and exit. */
  costs: boolean;
  /**
   * Force an exit when the pool is declared dead (point-in-time; see BacktestOptions.deathExitTiming), at the last close
   * at or before the declaration.
   */
  deathExits: boolean;
}

export const NAIVE_VARIANT: Variant = { universe: "survivors", costs: false, deathExits: false };
export const HONEST_VARIANT: Variant = { universe: "all", costs: true, deathExits: true };

export interface PoolCtx {
  pool: PoolWithHistory;
  bars: Candle[];
  /** Hindsight death as of endT: the naive universe and the graveyard share (end-of-data states). */
  death: DeathResult;
  /** Point-in-time death spells up to endT: death exits and poolDied. */
  timeline: DeathTimeline;
  start: UnixSec;
  /** Fee used for this pool's swaps, percent: pool.feeTierPct, else the calibrated DEX default (DEFAULT_FEE_PCT, 0.25, for constant product). */
  feePct: number;
  /** Calibration for the costs, null = constant product (swapCost). */
  cal: ImpactCalibration | null;
}

/** A trade's price path (independent of its size). */
export interface TradePath {
  address: string;
  name: string;
  entryT: UnixSec;
  exitT: UnixSec;
  entryPrice: number;
  exitPrice: number;
  exitReason: ExitReason;
  entryLiqUsd: number;
  exitLiqUsd: number;
  entryVolume24hUsd: number;
  feePct: number;
  /** CoinGecko dex id (calibrated costs). */
  dex: string;
  /** Calibration for the costs; null = constant product (swapCost). */
  cal: ImpactCalibration | null;
  poolDied: boolean;
  poolDeadByEnd: boolean;
  p7d?: number;
}

function tradePath(ctx: PoolCtx, p: StrategyParams, v: Variant, opts: BacktestOptions, startT: UnixSec, endT: UnixSec): TradePath | null {
  const { pool, bars, death, start } = ctx;
  const A = p.entryAgeDays;
  const w = p.entryWindowDays ?? 1;
  const ei = bars.findIndex((b) => b.t - start >= A * DAY);
  if (ei < 0) return null;
  const entryBar = bars[ei];
  if (entryBar.t - start >= (A + w) * DAY) return null;
  if (entryBar.t < startT || entryBar.t > endT) return null;
  const vol24 = trailingVolumeUsd(pool, entryBar.t, 1);
  if (p.minVolume24hUsd !== undefined && vol24 < p.minVolume24hUsd) return null;
  if (p.minReserveUsd !== undefined && reserveAt(pool, entryBar.t) < p.minReserveUsd) return null;
  let p7d: number | undefined;
  if (p.maxP7d !== undefined && opts.model) {
    p7d = predictDeath(opts.model, computeFeatures(pool, entryBar.t)).p7d;
    if (p7d > p.maxP7d) return null;
  }
  const entryPrice = entryBar.c;
  const horizonT = entryBar.t + p.holdDays * DAY;
  // The declaration the holder acts on: dead already at entry, or the next one after it.
  const spell: DeathSpell | null = deadSpellAt(ctx.timeline, entryBar.t) ?? nextDeclarationAfter(ctx.timeline, entryBar.t);
  const hindsight = opts.deathExitTiming === "hindsight";
  const deathT = !v.deathExits ? null : hindsight ? death.deathT : (spell?.fromT ?? null);
  let exitBar: Candle | null = null;
  let reason: ExitReason | null = null;
  let lastSeen = entryBar;
  let fillPx: number | null = null;
  for (let j = ei + 1; j < bars.length && bars[j].t <= horizonT; j++) {
    const b = bars[j];
    lastSeen = b;
    // Death is checked before the stop: a rug happens in one block, so a resting stop does not fill at
    // its level on the death day; the position is marked at the death-day close instead.
    if (deathT !== null && b.t >= deathT) {
      if (hindsight) {
        exitBar = b;
        reason = "death";
      }
      // Point-in-time: exit at the declaration time (below), at the last close at or before it.
      break;
    }
    // Intrabar fills: stop-loss is checked first (conservative when a bar touches both levels).
    // SL fills at the stop price, or at the open if the bar gapped through it.
    // TP is a limit order: fills at the TP price, never at a higher close.
    if (p.stopLossPct !== undefined) {
      const slPx = entryPrice * (1 - p.stopLossPct / 100);
      if (b.l <= slPx) {
        exitBar = b;
        reason = "sl";
        fillPx = Math.min(slPx, b.o);
        break;
      }
    }
    if (p.takeProfitPct !== undefined) {
      const tpPx = entryPrice * (1 + p.takeProfitPct / 100);
      if (b.h >= tpPx) {
        exitBar = b;
        reason = "tp";
        fillPx = Math.max(tpPx, b.o);
        break;
      }
    }
  }
  let exitT: UnixSec;
  let exitPrice: number;
  if (exitBar && reason) {
    exitT = exitBar.t;
    exitPrice = fillPx ?? exitBar.c;
  } else if (deathT !== null && deathT <= horizonT && !hindsight) {
    // Point-in-time death exit: at the declaration time, at the last close at or before it (for a crash, the close of
    // the crash bar; for inactivity, the last close before the 14th silent day ended). A pool already dead at entry is
    // sold at once, at the entry bar.
    reason = "death";
    if (deathT <= entryBar.t) {
      exitT = entryBar.t;
      exitPrice = entryBar.c;
    } else {
      exitT = deathT;
      exitPrice = spell!.price;
    }
  } else if (deathT !== null && deathT <= horizonT) {
    // Hindsight timing (bt3): died without a later bar (e.g. trading stopped): exit at death, at the last traded price.
    // If the death is dated before the entry bar (entered a pool already dead, no bar after entry), the exit
    // can never precede the entry: clamp to the entry bar and use a price from the entry bar or later
    // (never a pre-entry price). Signals that enter dead pools are kept, not skipped, so results are unchanged
    // whenever a later bar exists (they exit at it via the loop above).
    reason = "death";
    if (deathT <= entryBar.t) {
      exitT = entryBar.t;
      exitPrice = lastSeen.c;
    } else {
      exitT = deathT;
      exitPrice = death.deathPrice ?? lastSeen.c;
    }
  } else {
    // Held for the full period (exit at the last close within it), or data ran out first.
    reason = horizonT <= endT ? "time" : "endOfData";
    exitT = lastSeen.t;
    exitPrice = lastSeen.c;
  }
  const liq = opts.costLiquidity === "sqrtProxy" ? reserveAt : liquidityEstimate;
  return {
    address: pool.address,
    name: pool.name,
    entryT: entryBar.t,
    exitT,
    entryPrice,
    exitPrice,
    exitReason: reason,
    entryLiqUsd: liq(pool, entryBar.t),
    exitLiqUsd: liq(pool, exitT),
    entryVolume24hUsd: vol24,
    feePct: ctx.feePct,
    dex: pool.dex,
    cal: ctx.cal,
    poolDied: ctx.timeline.spells.some((sp) => sp.fromT <= exitT && (sp.toT === null || sp.toT > entryBar.t)),
    poolDeadByEnd: death.died,
    p7d,
  };
}

/** Economics of a path at a given size. Pure; costs only when `costs` is true. */
export function costTrade(path: TradePath, sizeUsd: number, costs: boolean): Trade {
  // Calibrated: buy curve at entry, sell curve at exit, per DEX family (pump.fun: the exact curve at the bar's price).
  const leg = (usd: number, liq: number, side: "buy" | "sell", px: number) => {
    if (!path.cal) return swapCost(usd, liq, path.feePct);
    const c = calibratedCost(usd, liq, path.dex, path.cal, { side, feePct: path.feePct, volume24hUsd: path.entryVolume24hUsd, ...(px > 0 ? { tokenPriceUsd: px } : {}) });
    return { slippagePct: c.slippagePct, receivedUsd: usd * (1 - c.slippagePct / 100) };
  };
  const entry = costs ? leg(sizeUsd, path.entryLiqUsd, "buy", path.entryPrice) : null;
  const entryValueUsd = entry ? entry.receivedUsd : sizeUsd;
  const valueAtMid = entryValueUsd * (path.exitPrice / path.entryPrice);
  const exit = costs ? leg(valueAtMid, path.exitLiqUsd, "sell", path.exitPrice) : null;
  const exitUsd = exit ? exit.receivedUsd : valueAtMid;
  const { feePct: _f, dex: _d, cal: _c, ...rest } = path;
  void _f;
  void _d;
  void _c;
  return {
    ...rest,
    entryUsd: sizeUsd,
    entryValueUsd,
    exitUsd,
    returnPct: sizeUsd > 0 ? (exitUsd / sizeUsd - 1) * 100 : 0,
    entryCostPct: entry ? entry.slippagePct : 0,
    exitCostPct: exit ? exit.slippagePct : 0,
  };
}

interface PortfolioOut {
  trades: Trade[];
  summary: BacktestSummary;
}

function markPx(ctx: PoolCtx | undefined, t: UnixSec, fallback: number): number {
  if (!ctx) return fallback;
  const i = lastIndexAtOrBefore(ctx.bars, t);
  return i >= 0 ? ctx.bars[i].c : fallback;
}

/**
 * Cash-constrained portfolio: process entries chronologically, release cash at exits.
 * Size = positionUsd if set, else positionFrac * equity (cash + open positions marked at the latest close).
 * A trade is skipped when cash < size (so at most ~1/positionFrac positions are open at once).
 */
function runPortfolio(paths: TradePath[], ctxByAddr: Map<string, PoolCtx>, p: StrategyParams, costs: boolean): PortfolioOut {
  const initial = p.initialCapitalUsd ?? 10_000;
  const frac = p.positionFrac ?? DEFAULT_POSITION_FRAC;
  const sorted = [...paths].sort((a, b) => a.entryT - b.entryT || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  let cash = initial;
  const open: Trade[] = [];
  const taken: Trade[] = [];
  for (const path of sorted) {
    // Release positions that exited at or before this entry.
    for (let k = open.length - 1; k >= 0; k--) {
      if (open[k].exitT <= path.entryT) {
        cash += open[k].exitUsd;
        open.splice(k, 1);
      }
    }
    let size: number;
    if (p.positionUsd !== undefined) size = p.positionUsd;
    else {
      let equity = cash;
      for (const o of open) equity += o.entryValueUsd * (markPx(ctxByAddr.get(o.address), path.entryT, o.entryPrice) / o.entryPrice);
      size = frac * equity;
    }
    if (!(size > 0) || cash + 1e-9 < size) continue;
    const tr = costTrade(path, size, costs);
    cash -= size;
    open.push(tr);
    taken.push(tr);
  }

  // Daily mark-to-market equity curve.
  const equity: { t: UnixSec; v: number }[] = [];
  if (taken.length === 0) {
    equity.push({ t: 0, v: initial });
  } else {
    const t0 = Math.min(...taken.map((t) => t.entryT));
    const t1 = Math.max(...taken.map((t) => t.exitT));
    const grid: number[] = [];
    for (let t = t0; t < t1; t += DAY) grid.push(t);
    grid.push(t1);
    equity.push({ t: t0 - DAY, v: initial });
    for (const t of grid) {
      let v = initial;
      for (const tr of taken) {
        if (tr.entryT > t) continue;
        v -= tr.entryUsd;
        if (tr.exitT <= t) v += tr.exitUsd;
        else v += tr.entryValueUsd * (markPx(ctxByAddr.get(tr.address), t, tr.entryPrice) / tr.entryPrice); // marked to the latest (possibly crashed) close
      }
      equity.push({ t, v });
    }
  }
  const finalV = equity[equity.length - 1].v;
  const spanDays = (equity[equity.length - 1].t - equity[0].t) / DAY;
  const rets = taken.map((t) => t.returnPct / 100);
  const n = taken.length;
  const summary: BacktestSummary = {
    trades: n,
    totalReturnPct: (finalV / initial - 1) * 100,
    cagrPct: spanDays >= 90 && finalV > 0 ? (Math.pow(finalV / initial, 365 / spanDays) - 1) * 100 : undefined,
    maxDrawdownPct: maxDrawdown(equity.map((e) => e.v)).maxDrawdownPct,
    cvar95Pct: n ? historicalVarCvar(rets, 0.95).cvar * 100 : 0,
    winRatePct: n ? (taken.filter((t) => t.exitUsd > t.entryUsd).length / n) * 100 : 0,
    deadTradesPct: n ? (taken.filter((t) => t.poolDied).length / n) * 100 : 0,
    graveyardTradesPct: n ? (taken.filter((t) => t.poolDeadByEnd).length / n) * 100 : 0,
    avgTradeReturnPct: n ? (rets.reduce((a, b) => a + b, 0) / n) * 100 : 0,
    equity,
  };
  if (summary.cagrPct === undefined) delete summary.cagrPct;
  return { trades: taken, summary };
}

function paramsRecord(p: StrategyParams, opts: BacktestOptions, startT: UnixSec, endT: UnixSec): Record<string, number | string | boolean> {
  const out: Record<string, number | string | boolean> = {
    backtestVersion: BACKTEST_VERSION,
    entryAgeDays: p.entryAgeDays,
    holdDays: p.holdDays,
    initialCapitalUsd: p.initialCapitalUsd ?? 10_000,
    entryWindowDays: p.entryWindowDays ?? 1,
    costLiquidity: opts.costLiquidity ?? "estimate",
    startT,
    endT,
  };
  if (p.positionUsd !== undefined) out.positionUsd = p.positionUsd;
  else out.positionFrac = p.positionFrac ?? DEFAULT_POSITION_FRAC;
  if (p.minVolume24hUsd !== undefined) out.minVolume24hUsd = p.minVolume24hUsd;
  if (p.minReserveUsd !== undefined) out.minReserveUsd = p.minReserveUsd;
  if (p.takeProfitPct !== undefined) out.takeProfitPct = p.takeProfitPct;
  if (p.stopLossPct !== undefined) out.stopLossPct = p.stopLossPct;
  if (p.maxP7d !== undefined) out.maxP7d = p.maxP7d;
  if (opts.model) out.modelVersion = opts.model.modelVersion;
  return out;
}

interface Prepared {
  ctxs: PoolCtx[];
  byAddr: Map<string, PoolCtx>;
  startT: UnixSec;
  endT: UnixSec;
}

/**
 * Per-pool data a backtest needs (daily bars, death as of endT). Depends only on (pools, endT, deathConfig),
 * so a sweep can build it once and pass it to runVariant. Treat the pools as immutable while it is in use.
 */
export interface PreparedPools {
  readonly endT: UnixSec;
  readonly ctxs: readonly PoolCtx[];
}

function resolveEndT(pools: PoolWithHistory[], opts: BacktestOptions): UnixSec {
  let endT = opts.endT ?? Number.NEGATIVE_INFINITY;
  if (opts.endT === undefined) for (const p of pools) for (const c of p.candles) if (c.t > endT) endT = c.t;
  return Number.isFinite(endT) ? endT : 0;
}

export function preparePools(pools: PoolWithHistory[], opts: BacktestOptions = {}): PreparedPools {
  const endT = resolveEndT(pools, opts);
  const cal = opts.costModel === "constant-product" ? null : (opts.calibration ?? IMPACT_CALIBRATION);
  const ctxs: PoolCtx[] = [...pools]
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
    .map((pool) => ({
      pool,
      bars: toDailyBars(pool.candles),
      death: poolDeath(pool, { asOf: endT, config: opts.deathConfig }),
      timeline: poolDeathTimeline(pool, { asOf: endT, config: opts.deathConfig }),
      start: poolStartT(pool as PoolRecord),
      feePct: pool.feeTierPct ?? (cal ? calibratedFeePct(cal, pool.dex) : DEFAULT_FEE_PCT),
      cal,
    }))
    .filter((c) => c.bars.length > 0);
  return { endT, ctxs };
}

function prepare(pools: PoolWithHistory[], params: StrategyParams, opts: BacktestOptions, pre?: PreparedPools): Prepared {
  if (params.maxP7d !== undefined && !opts.model) throw new Error("maxP7d filter requires opts.model");
  const endT = resolveEndT(pools, opts);
  let startT = opts.startT ?? Number.NEGATIVE_INFINITY;
  if (opts.model && opts.model.trainedUntil !== null) {
    if (opts.startT === undefined) startT = opts.model.trainedUntil;
    else if (opts.startT < opts.model.trainedUntil && !opts.allowLookahead) {
      throw new Error(
        `lookahead: model trained on data until ${opts.model.trainedUntil} but backtest starts at ${opts.startT}; use timeSplit()`,
      );
    }
  }
  if (pre && pre.endT !== endT) throw new Error("preparePools() was built for a different endT");
  const ctxs = pre ? [...pre.ctxs] : preparePools(pools, { ...opts, endT }).ctxs as PoolCtx[];
  return { ctxs, byAddr: new Map(ctxs.map((c) => [c.pool.address, c])), startT, endT };
}

function runPrepared(pr: Prepared, params: StrategyParams, opts: BacktestOptions, v: Variant): PortfolioOut & { paths: TradePath[] } {
  const paths: TradePath[] = [];
  for (const ctx of pr.ctxs) {
    if (v.universe === "survivors" && ctx.death.died) continue;
    const t = tradePath(ctx, params, v, opts, pr.startT, pr.endT);
    if (t) paths.push(t);
  }
  return { ...runPortfolio(paths, pr.byAddr, params, v.costs), paths };
}

/**
 * Run the strategy under any Variant (used for the naive/honest decomposition in scripts/diagnose-backtest.ts).
 * `candidates` holds every signal that passed the entry rules, before the portfolio's cash constraint.
 * `pre` (from preparePools with the same pools, endT and deathConfig) skips the per-pool preparation.
 */
export function runVariant(
  pools: PoolWithHistory[],
  params: StrategyParams,
  opts: BacktestOptions,
  v: Variant,
  pre?: PreparedPools,
): { trades: Trade[]; summary: BacktestSummary; candidates: TradePath[] } {
  const out = runPrepared(prepare(pools, params, opts, pre), params, opts, v);
  return { trades: out.trades, summary: out.summary, candidates: out.paths };
}

/**
 * Run the strategy in both modes. Same entry signals and exit rules; they differ only in:
 * - naive: only pools that are alive at the end of data (survivorship bias), no fees, no slippage,
 *   no death exits (survivors never die).
 * - honest: every pool (graveyard included); entry and exit pay fee + constant-product impact
 *   against the estimated TVL at that time (util.liquidityEstimate); a pool that dies forces an exit
 *   at its death-day close, sold into its remaining liquidity.
 * Signals use daily bars; TP/SL fill intrabar at their levels (or at a gapped open).
 */
export function runBacktest(pools: PoolWithHistory[], params: StrategyParams, opts: BacktestOptions = {}): BacktestRun {
  const pr = prepare(pools, params, opts);
  const naive = runPrepared(pr, params, opts, NAIVE_VARIANT);
  const honest = runPrepared(pr, params, opts, HONEST_VARIANT);
  return {
    params: paramsRecord(params, opts, Number.isFinite(pr.startT) ? pr.startT : 0, pr.endT),
    naive: naive.summary,
    honest: honest.summary,
    universeVersion: dataVersion(pools),
    trades: { naive: naive.trades, honest: honest.trades },
  };
}

/**
 * Run the cash-constrained portfolio on a given list of trade paths (e.g. a bootstrap resample of runVariant's candidates).
 * `pre` supplies the price history used to mark open positions.
 */
export function portfolioFromPaths(paths: TradePath[], pre: PreparedPools, params: StrategyParams, costs: boolean): { trades: Trade[]; summary: BacktestSummary } {
  return runPortfolio(paths, new Map(pre.ctxs.map((c) => [c.pool.address, c as PoolCtx])), params, costs);
}

export type ParamGrid = Partial<Record<keyof StrategyParams, number[]>>;

/** Cartesian product of grid values over base params (keys in sorted order, deterministic). */
export function expandGrid(base: StrategyParams, grid: ParamGrid): StrategyParams[] {
  const keys = (Object.keys(grid) as (keyof StrategyParams)[]).sort();
  let out: StrategyParams[] = [{ ...base }];
  for (const k of keys) {
    const vals = grid[k] ?? [];
    if (!vals.length) continue;
    const next: StrategyParams[] = [];
    for (const o of out) for (const v of vals) next.push({ ...o, [k]: v });
    out = next;
  }
  return out;
}

/** Parameter sweep: one BacktestResult per grid point (trades omitted to keep results small). */
export function sweepBacktest(
  pools: PoolWithHistory[],
  base: StrategyParams,
  grid: ParamGrid,
  opts: BacktestOptions = {},
): BacktestResult[] {
  return expandGrid(base, grid).map((p) => {
    const { trades: _trades, ...res } = runBacktest(pools, p, opts);
    void _trades;
    return res;
  });
}

export interface TimeSplit {
  splitT: UnixSec;
  /** Pools truncated at splitT (no data after it). */
  trainPools: PoolWithHistory[];
  model: SurvivalModel;
  /** Features set to 0 in training (weight exactly 0): always POINT_IN_TIME_MASK plus the caller's. */
  maskedFeatures: (keyof PoolFeatures)[];
  /** Pass as BacktestOptions: { model, startT: splitT }. */
  backtestOptions: BacktestOptions;
}

/**
 * Out-of-time split with the shipped point-in-time recipe (the one scripts/train.ts and lib/server/split.ts makeSplit
 * use): train only on data <= splitT (pools truncated), the scheduled observations (daily for the first 14 days, weekly
 * after) with POINT-IN-TIME labels (dead by the app's rule as known at each moment, follow-up ending at splitT), and the
 * snapshot-time features masked (POINT_IN_TIME_MASK: liquidity proxy anchored at the snapshot reserve, token security read
 * at snapshot time; their weights are exactly 0) plus any extra `masked`. Backtest only entries at/after splitT.
 * If splitT is omitted it is placed at `trainFrac` (default 0.6) of the data's time range.
 */
export function timeSplit(
  pools: PoolWithHistory[],
  opts: { splitT?: UnixSec; trainFrac?: number; l2?: number; deathConfig?: Partial<DeathConfig>; masked?: readonly string[] } = {},
): TimeSplit {
  let t0 = Number.POSITIVE_INFINITY;
  let t1 = Number.NEGATIVE_INFINITY;
  for (const p of pools)
    for (const c of p.candles) {
      if (c.t < t0) t0 = c.t;
      if (c.t > t1) t1 = c.t;
    }
  const splitT = opts.splitT ?? Math.floor(t0 + (t1 - t0) * (opts.trainFrac ?? 0.6));
  const trainPools = truncatePoolsAt(pools, splitT);
  const maskedFeatures = [...new Set([...POINT_IN_TIME_MASK, ...(opts.masked ?? [])])] as (keyof PoolFeatures)[];
  const obs = maskObservations(buildScheduledObservations(trainPools, splitT, { deathConfig: opts.deathConfig, labels: "pointInTime" }), maskedFeatures);
  const model = trainSurvivalModel(obs, { ...(opts.l2 !== undefined ? { l2: opts.l2 } : {}), trainedUntil: splitT });
  return { splitT, trainPools, model, maskedFeatures, backtestOptions: { model, startT: splitT, deathConfig: opts.deathConfig } };
}
