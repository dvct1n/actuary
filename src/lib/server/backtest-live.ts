// Live backtests from the raw snapshot (local only: needs data/snapshots/<date>.json[.gz]).
// Shared by /api/backtest (live mode) and scripts/precompute.ts, so the precomputed grid holds exactly what the
// live API would return for the same parameters.
import {
  runBacktest,
  sweepBacktest,
  type BacktestOptions,
  type ParamGrid,
  type StrategyParams,
  type Trade,
} from "@/lib/core";
import type { BacktestResult } from "@/lib/types";
import { getDataset, getModelFile, getUniverse, type Universe } from "./dataset";
import { DEATH_CFG, makeSplit, type BacktestSplit } from "./split";

export const MAX_SWEEP = 36; // grid points per request
export const MAX_TRADES = 150; // trades returned per ledger

export interface UiParams {
  /** Entry filter on trailing 24h volume at entry (lookahead-free). Default 50,000. */
  minVolume24hUsd?: number;
  /** Legacy entry filter on the snapshot-anchored TVL proxy (leaks the future; see docs/METHODOLOGY.md). Off unless given. */
  minReserveUsd?: number;
  entryAgeDays?: number;
  holdDays?: number;
  tpPct?: number;
  slPct?: number;
  survivalFilter?: boolean;
  /** Minimum 7-day survival probability required at entry (maxP7d = 1 - threshold). */
  survivalThreshold?: number;
  positionUsd?: number;
  /** Share of current equity per trade (default 0.1) when positionUsd is not given. */
  positionFrac?: number;
}

export interface SweepSpec {
  tpPct: number[];
  slPct: number[];
  holdDays: number[];
  /** Precomputed mode only: exit rule ids from BACKTEST_GRID.exits. */
  exits: string[];
}

type Num = number | undefined;
const num = (v: unknown): Num => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const list = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isFinite(n)) : []);

export function parseUi(body: Record<string, unknown>): UiParams {
  return {
    minVolume24hUsd: num(body.minVolume24hUsd),
    minReserveUsd: num(body.minReserveUsd),
    entryAgeDays: num(body.entryAgeDays),
    holdDays: num(body.holdDays),
    tpPct: num(body.tpPct),
    slPct: num(body.slPct),
    survivalFilter: body.survivalFilter === true,
    survivalThreshold: num(body.survivalThreshold),
    positionUsd: num(body.positionUsd),
    positionFrac: num(body.positionFrac),
  };
}

export function parseSweep(body: Record<string, unknown>): SweepSpec | null {
  const sw = (body.sweep ?? null) as Record<string, unknown> | null;
  if (!sw || typeof sw !== "object") return null;
  return {
    tpPct: list(sw.tpPct),
    slPct: list(sw.slPct),
    holdDays: list(sw.holdDays),
    exits: Array.isArray(sw.exits) ? sw.exits.map(String) : [],
  };
}

/** UI params -> core StrategyParams. tp/sl <= 0 disable that exit. */
export function toStrategy(u: UiParams): StrategyParams {
  const s: StrategyParams = {
    entryAgeDays: u.entryAgeDays ?? 2,
    holdDays: u.holdDays ?? 30,
  };
  if (u.minReserveUsd !== undefined && u.minReserveUsd > 0) s.minReserveUsd = u.minReserveUsd;
  if (u.minVolume24hUsd !== undefined) {
    if (u.minVolume24hUsd > 0) s.minVolume24hUsd = u.minVolume24hUsd;
  } else if (s.minReserveUsd === undefined) s.minVolume24hUsd = 50_000;
  if (u.tpPct !== undefined && u.tpPct > 0) s.takeProfitPct = u.tpPct;
  if (u.slPct !== undefined && u.slPct > 0) s.stopLossPct = u.slPct;
  if (u.positionUsd !== undefined && u.positionUsd > 0) s.positionUsd = u.positionUsd;
  else if (u.positionFrac !== undefined && u.positionFrac > 0 && u.positionFrac <= 1) s.positionFrac = u.positionFrac;
  if (u.survivalFilter) {
    const thr = Math.min(1, Math.max(0, u.survivalThreshold ?? 0.8));
    s.maxP7d = Math.round((1 - thr) * 1e6) / 1e6;
  }
  return s;
}

export function trimTrades<T extends { returnPct: number }>(t: T[]): { total: number; shown: T[] } {
  // Worst trades first matter most for an honest read; keep the 75 worst + 75 best.
  if (t.length <= MAX_TRADES) return { total: t.length, shown: t };
  const sorted = [...t].sort((a, b) => a.returnPct - b.returnPct);
  const h = MAX_TRADES / 2;
  return { total: t.length, shown: [...sorted.slice(0, h), ...sorted.slice(-h)] };
}

/** Split-model cache: trained only on data <= splitT, so it can be reused across requests. */
let splitCache: { key: string; split: BacktestSplit } | null = null;
export async function getSplit(dsVersion: string, u: Universe): Promise<BacktestSplit> {
  if (splitCache?.key === dsVersion) return splitCache.split;
  const masked = ((await getModelFile().catch(() => null))?.maskedFeatures as string[] | undefined) ?? ["logLiquidityUsd", "volToLiq"];
  const split = makeSplit(u.pools, u.asOf, masked);
  splitCache = { key: dsVersion, split };
  return split;
}

export interface SplitInfo {
  splitT: number;
  modelVersion: string;
  trainedOn: number;
  maskedFeatures: string[];
}

export interface Common {
  dataVersion: string;
  snapshot: string;
  universe: { pools: number; excluded: Record<string, number> };
  asOf: number;
  modelVersion: string | null;
  split: SplitInfo | null;
}

async function setup(ui: UiParams) {
  const ds = await getDataset();
  const uni = await getUniverse();
  const base = toStrategy(ui);
  let opts: BacktestOptions = { endT: uni.asOf, deathConfig: DEATH_CFG };
  let split: SplitInfo | null = null;
  if (base.maxP7d !== undefined) {
    const sp = await getSplit(ds.dataVersion, uni);
    opts = sp.options; // model trained on data <= splitT; entries only at/after splitT
    split = { splitT: sp.splitT, modelVersion: sp.model.modelVersion, trainedOn: sp.model.nObservations, maskedFeatures: sp.maskedFeatures };
  }
  const common: Common = {
    dataVersion: ds.dataVersion,
    snapshot: ds.file,
    universe: { pools: uni.pools.length, excluded: uni.excluded },
    asOf: uni.asOf,
    modelVersion: split?.modelVersion ?? null,
    split,
  };
  return { uni, base, opts, common };
}

export interface SingleResponse extends Common {
  result: BacktestResult;
  baseline?: BacktestResult;
  trades: { naive: { total: number; shown: Trade[] }; honest: { total: number; shown: Trade[] } };
}

export async function liveSingle(ui: UiParams): Promise<SingleResponse> {
  const { uni, base, opts, common } = await setup(ui);
  const run = runBacktest(uni.pools, base, opts);
  const { trades, ...result } = run;
  // With the survival filter on, also run the same window unfiltered so the effect is comparable.
  let baseline: BacktestResult | undefined;
  if (base.maxP7d !== undefined) {
    const { maxP7d: _m, ...unfiltered } = base;
    void _m;
    const { trades: _t, ...b } = runBacktest(uni.pools, unfiltered, { startT: opts.startT, endT: opts.endT, deathConfig: opts.deathConfig });
    void _t;
    baseline = b;
  }
  return { result, baseline, trades: { naive: trimTrades(trades.naive), honest: trimTrades(trades.honest) }, ...common };
}

export class SweepTooLargeError extends Error {}

export async function liveSweep(ui: UiParams, sw: SweepSpec): Promise<Common & { results: BacktestResult[] }> {
  const grid: ParamGrid = {};
  if (sw.tpPct.length) grid.takeProfitPct = sw.tpPct;
  if (sw.slPct.length) grid.stopLossPct = sw.slPct;
  if (sw.holdDays.length) grid.holdDays = sw.holdDays;
  const n = (sw.tpPct.length || 1) * (sw.slPct.length || 1) * (sw.holdDays.length || 1);
  if (n > MAX_SWEEP) throw new SweepTooLargeError(`sweep too large: ${n} combinations (max ${MAX_SWEEP})`);
  const { uni, base, opts, common } = await setup(ui);
  const results: BacktestResult[] = sweepBacktest(uni.pools, base, grid, opts);
  // equity curves are dropped from sweep rows to keep the payload small
  const slim = results.map((r) => ({ ...r, naive: { ...r.naive, equity: [] }, honest: { ...r.honest, equity: [] } }));
  return { results: slim, ...common };
}
