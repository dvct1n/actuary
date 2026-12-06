// Event-driven backtester contrasting the usual survivorship-biased backtest ("naive")
// with one that includes the graveyard and realistic AMM costs ("honest").
import type { BacktestResult, BacktestSummary, Candle, PoolRecord, UnixSec } from "../types";
import { DEFAULT_FEE_PCT, swapCost } from "./cost";
import { poolDeath, type DeathConfig, type DeathResult } from "./death";
import { computeFeatures } from "./features";
import { dataVersion } from "./receipt";
import { historicalVarCvar, maxDrawdown } from "./risk";
import { buildTrainingSet, predictDeath, trainSurvivalModel, truncatePoolsAt, type SurvivalModel } from "./survival";
import { DAY, lastIndexAtOrBefore, poolStartT, reserveAt, toDailyBars, type PoolWithHistory } from "./util";

export interface StrategyParams {
  /** Buy at the first daily bar where pool age >= entryAgeDays (and < entryAgeDays + entryWindowDays). */
  entryAgeDays: number;
  /** Only buy if pool TVL at entry >= this (USD). */
  minReserveUsd: number;
  /** Max holding period, days. */
  holdDays: number;
  /** Exit when close >= entry * (1 + TP/100). Omit to disable. */
  takeProfitPct?: number;
  /** Exit when close <= entry * (1 - SL/100). Omit to disable. */
  stopLossPct?: number;
  /** Skip the trade if the survival model's p7d at entry exceeds this. Requires opts.model. */
  maxP7d?: number;
  /** USD per trade (default 1,000). */
  positionUsd?: number;
  /** Starting cash (default 10,000). A trade is skipped if cash < positionUsd. */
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
  /** Mid-price value of the tokens received at entry (entryUsd minus entry costs; = entryUsd in naive mode). */
  entryValueUsd: number;
  /** Cash received at exit (after exit slippage in honest mode). */
  exitUsd: number;
  returnPct: number;
  entryCostPct: number;
  exitCostPct: number;
  exitReason: ExitReason;
  /** The pool died at or before exitT ("stuck in a dead pool"). */
  poolDied: boolean;
  p7d?: number;
}

export interface BacktestRun extends BacktestResult {
  trades: { naive: Trade[]; honest: Trade[] };
}

type Mode = "naive" | "honest";

interface PoolCtx {
  pool: PoolWithHistory;
  bars: Candle[];
  death: DeathResult;
  start: UnixSec;
  fee: number;
}

function simulateTrade(ctx: PoolCtx, p: StrategyParams, mode: Mode, opts: BacktestOptions, startT: UnixSec, endT: UnixSec): Trade | null {
  const { pool, bars, death, start } = ctx;
  const A = p.entryAgeDays;
  const w = p.entryWindowDays ?? 1;
  const ei = bars.findIndex((b) => b.t - start >= A * DAY);
  if (ei < 0) return null;
  const entryBar = bars[ei];
  if (entryBar.t - start >= (A + w) * DAY) return null;
  if (entryBar.t < startT || entryBar.t > endT) return null;
  const entryReserve = reserveAt(pool, entryBar.t);
  if (entryReserve < p.minReserveUsd) return null;
  let p7d: number | undefined;
  if (p.maxP7d !== undefined && opts.model) {
    p7d = predictDeath(opts.model, computeFeatures(pool, entryBar.t)).p7d;
    if (p7d > p.maxP7d) return null;
  }
  const positionUsd = p.positionUsd ?? 1_000;
  const entryPrice = entryBar.c;
  const honest = mode === "honest";
  const entry = honest ? swapCost(positionUsd, entryReserve, ctx.fee) : null;
  const entryValueUsd = entry ? entry.receivedUsd : positionUsd;

  const horizonT = entryBar.t + p.holdDays * DAY;
  const deathT = honest ? death.deathT : null;
  let exitBar: Candle | null = null;
  let reason: ExitReason | null = null;
  let lastSeen = entryBar;
  let fillPx: number | null = null;
  for (let j = ei + 1; j < bars.length && bars[j].t <= horizonT; j++) {
    const b = bars[j];
    lastSeen = b;
    if (deathT !== null && b.t >= deathT) {
      exitBar = b;
      reason = "death";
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
  } else if (deathT !== null && deathT <= horizonT) {
    // Died without a later bar (e.g. trading stopped): exit at death, at the last traded price.
    reason = "death";
    exitT = deathT;
    exitPrice = death.deathPrice ?? lastSeen.c;
  } else {
    // Held for the full period (exit at the last close within it), or data ran out first.
    reason = horizonT <= endT ? "time" : "endOfData";
    exitT = lastSeen.t;
    exitPrice = lastSeen.c;
  }
  const valueAtMid = entryValueUsd * (exitPrice / entryPrice);
  let exitUsd = valueAtMid;
  let exitCostPct = 0;
  if (honest) {
    const exitReserve = reserveAt(pool, exitT);
    const c = swapCost(valueAtMid, exitReserve, ctx.fee);
    exitUsd = c.receivedUsd;
    exitCostPct = c.slippagePct;
  }
  return {
    address: pool.address,
    name: pool.name,
    entryT: entryBar.t,
    exitT,
    entryPrice,
    exitPrice,
    entryUsd: positionUsd,
    entryValueUsd,
    exitUsd,
    returnPct: (exitUsd / positionUsd - 1) * 100,
    entryCostPct: entry ? entry.slippagePct : 0,
    exitCostPct,
    exitReason: reason,
    poolDied: death.deathT !== null && death.deathT <= exitT,
    p7d,
  };
}

interface PortfolioOut {
  trades: Trade[];
  summary: BacktestSummary;
}

/** Cash-constrained portfolio: process entries chronologically, release cash at exits. */
function runPortfolio(cands: Trade[], ctxByAddr: Map<string, PoolCtx>, p: StrategyParams): PortfolioOut {
  const initial = p.initialCapitalUsd ?? 10_000;
  const sorted = [...cands].sort((a, b) => a.entryT - b.entryT || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  let cash = initial;
  const open: Trade[] = [];
  const taken: Trade[] = [];
  for (const tr of sorted) {
    // Release positions that exited at or before this entry.
    for (let k = open.length - 1; k >= 0; k--) {
      if (open[k].exitT <= tr.entryT) {
        cash += open[k].exitUsd;
        open.splice(k, 1);
      }
    }
    if (cash + 1e-9 < tr.entryUsd) continue;
    cash -= tr.entryUsd;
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
        else {
          const ctx = ctxByAddr.get(tr.address)!;
          const i = lastIndexAtOrBefore(ctx.bars, t);
          const px = i >= 0 ? ctx.bars[i].c : tr.entryPrice;
          v += tr.entryValueUsd * (px / tr.entryPrice); // marked to the latest (possibly crashed) close
        }
      }
      equity.push({ t, v });
    }
  }
  const finalV = equity[equity.length - 1].v;
  const spanDays = (equity[equity.length - 1].t - equity[0].t) / DAY;
  const rets = taken.map((t) => t.returnPct / 100);
  const summary: BacktestSummary = {
    trades: taken.length,
    totalReturnPct: (finalV / initial - 1) * 100,
    cagrPct: spanDays >= 90 && finalV > 0 ? (Math.pow(finalV / initial, 365 / spanDays) - 1) * 100 : undefined,
    maxDrawdownPct: maxDrawdown(equity.map((e) => e.v)).maxDrawdownPct,
    cvar95Pct: taken.length ? historicalVarCvar(rets, 0.95).cvar * 100 : 0,
    winRatePct: taken.length ? (taken.filter((t) => t.exitUsd > t.entryUsd).length / taken.length) * 100 : 0,
    deadTradesPct: taken.length ? (taken.filter((t) => t.poolDied).length / taken.length) * 100 : 0,
    equity,
  };
  if (summary.cagrPct === undefined) delete summary.cagrPct;
  return { trades: taken, summary };
}

function paramsRecord(p: StrategyParams, opts: BacktestOptions, startT: UnixSec, endT: UnixSec): Record<string, number | string | boolean> {
  const out: Record<string, number | string | boolean> = {
    entryAgeDays: p.entryAgeDays,
    minReserveUsd: p.minReserveUsd,
    holdDays: p.holdDays,
    positionUsd: p.positionUsd ?? 1_000,
    initialCapitalUsd: p.initialCapitalUsd ?? 10_000,
    entryWindowDays: p.entryWindowDays ?? 1,
    startT,
    endT,
  };
  if (p.takeProfitPct !== undefined) out.takeProfitPct = p.takeProfitPct;
  if (p.stopLossPct !== undefined) out.stopLossPct = p.stopLossPct;
  if (p.maxP7d !== undefined) out.maxP7d = p.maxP7d;
  if (opts.model) out.modelVersion = opts.model.modelVersion;
  return out;
}

/**
 * Run the strategy in both modes.
 * - naive: only pools that are alive at the end of data (survivorship bias), no fees, no slippage.
 * - honest: every pool (graveyard included); entry and exit pay fee + constant-product impact
 *   against the pool's TVL at that time; a pool that dies forces an exit at its crashed close,
 *   sold into its (tiny) remaining liquidity.
 * Trade signals use daily closes; TP/SL are checked on closes (no intraday fills).
 */
export function runBacktest(pools: PoolWithHistory[], params: StrategyParams, opts: BacktestOptions = {}): BacktestRun {
  if (params.maxP7d !== undefined && !opts.model) throw new Error("maxP7d filter requires opts.model");
  let endT = opts.endT ?? Number.NEGATIVE_INFINITY;
  if (opts.endT === undefined) for (const p of pools) for (const c of p.candles) if (c.t > endT) endT = c.t;
  if (!Number.isFinite(endT)) endT = 0;
  let startT = opts.startT ?? Number.NEGATIVE_INFINITY;
  if (opts.model && opts.model.trainedUntil !== null) {
    if (opts.startT === undefined) startT = opts.model.trainedUntil;
    else if (opts.startT < opts.model.trainedUntil && !opts.allowLookahead) {
      throw new Error(
        `lookahead: model trained on data until ${opts.model.trainedUntil} but backtest starts at ${opts.startT}; use timeSplit()`,
      );
    }
  }
  const ctxs: PoolCtx[] = [...pools]
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
    .map((pool) => ({
      pool,
      bars: toDailyBars(pool.candles),
      death: poolDeath(pool, { asOf: endT, config: opts.deathConfig }),
      start: poolStartT(pool as PoolRecord),
      fee: pool.feeTierPct ?? DEFAULT_FEE_PCT,
    }))
    .filter((c) => c.bars.length > 0);
  const byAddr = new Map(ctxs.map((c) => [c.pool.address, c]));
  const st = Number.isFinite(startT) ? startT : Number.NEGATIVE_INFINITY;

  const naiveCands: Trade[] = [];
  const honestCands: Trade[] = [];
  for (const ctx of ctxs) {
    if (!ctx.death.died) {
      const t = simulateTrade(ctx, params, "naive", opts, st, endT);
      if (t) naiveCands.push(t);
    }
    const h = simulateTrade(ctx, params, "honest", opts, st, endT);
    if (h) honestCands.push(h);
  }
  const naive = runPortfolio(naiveCands, byAddr, params);
  const honest = runPortfolio(honestCands, byAddr, params);
  return {
    params: paramsRecord(params, opts, Number.isFinite(startT) ? startT : 0, endT),
    naive: naive.summary,
    honest: honest.summary,
    dataVersion: dataVersion(pools),
    trades: { naive: naive.trades, honest: honest.trades },
  };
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
  /** Pass as BacktestOptions: { model, startT: splitT }. */
  backtestOptions: BacktestOptions;
}

/**
 * Out-of-time split: train the survival model only on data <= splitT (pools truncated,
 * death detected with asOf = splitT), and backtest only entries at/after splitT.
 * If splitT is omitted it is placed at `trainFrac` (default 0.6) of the data's time range.
 */
export function timeSplit(
  pools: PoolWithHistory[],
  opts: { splitT?: UnixSec; trainFrac?: number; observationStepDays?: number; l2?: number; deathConfig?: Partial<DeathConfig> } = {},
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
  const obs = buildTrainingSet(trainPools, opts.observationStepDays ?? 3, { asOf: splitT, deathConfig: opts.deathConfig });
  const model = trainSurvivalModel(obs, { l2: opts.l2, trainedUntil: splitT });
  return { splitT, trainPools, model, backtestOptions: { model, startT: splitT, deathConfig: opts.deathConfig } };
}
