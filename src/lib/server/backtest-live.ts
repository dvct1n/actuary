// Live backtests from the raw snapshot (local only: needs data/snapshots/<date>.json[.gz]).
// Shared by /api/backtest (live mode) and scripts/precompute.ts, so the precomputed grid holds exactly what the
// live API would return for the same parameters.
import {
  POINT_IN_TIME_MASK,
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

/** A request body that cannot be run as given (wrong type, out of range): HTTP 400. */
export interface BodyError {
  error: string;
}

const NUMERIC_KEYS = ["minVolume24hUsd", "minReserveUsd", "entryAgeDays", "holdDays", "tpPct", "slPct", "survivalThreshold", "positionUsd", "positionFrac"] as const;
const KNOWN_KEYS: ReadonlySet<string> = new Set([...NUMERIC_KEYS, "survivalFilter", "sweep"]);

/** Valid range per numeric parameter (inclusive unless noted). tp/sl 0 = off. */
const RANGES: Record<(typeof NUMERIC_KEYS)[number], { min: number; max: number; minExclusive?: boolean; integer?: boolean }> = {
  minVolume24hUsd: { min: 0, max: 1e12 },
  minReserveUsd: { min: 0, max: 1e12 },
  entryAgeDays: { min: 0, max: 365 },
  holdDays: { min: 0, max: 365, minExclusive: true },
  tpPct: { min: 0, max: 1e6 },
  slPct: { min: 0, max: 100 },
  survivalThreshold: { min: 0, max: 1 },
  positionUsd: { min: 0, max: 1e12, minExclusive: true },
  positionFrac: { min: 0, max: 1, minExclusive: true },
};

function rangeError(key: string, x: number): string | null {
  const r = RANGES[key as keyof typeof RANGES];
  if (!r) return null;
  if (x < r.min || (r.minExclusive && x === r.min) || x > r.max) {
    return `${key} must be ${r.minExclusive ? ">" : ">="} ${r.min} and <= ${r.max} (got ${x})`;
  }
  return null;
}

/** A finite JSON number, or undefined when absent / null. Anything else (strings, booleans, objects) is an error. */
function numField(body: Record<string, unknown>, key: string): number | undefined | BodyError {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) return { error: `${key} must be a finite number (got ${JSON.stringify(v)})` };
  const bad = rangeError(key, v);
  return bad ? { error: bad } : v;
}

function numList(sw: Record<string, unknown>, key: "tpPct" | "slPct" | "holdDays"): number[] | BodyError {
  const v = sw[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return { error: `sweep.${key} must be an array of numbers` };
  const out: number[] = [];
  for (const x of v) {
    if (typeof x !== "number" || !Number.isFinite(x)) return { error: `sweep.${key} must contain only finite numbers (got ${JSON.stringify(x)})` };
    const bad = rangeError(key, x);
    if (bad) return { error: `sweep.${bad}` };
    out.push(x);
  }
  return out;
}

const isErr = (x: unknown): x is BodyError => typeof x === "object" && x !== null && "error" in x;

export interface ParsedBody {
  ui: UiParams;
  sweep: SweepSpec | null;
  /** Keys that are not backtest parameters (ignored; reported to the caller). */
  unknownKeys: string[];
}

/**
 * Strict parse of a POST /api/backtest body: numbers must be JSON numbers in range, survivalFilter a boolean,
 * sweep an object of number arrays (and exits: string ids). Wrong types are errors, never silently replaced by defaults.
 */
export function parseBacktestBody(body: Record<string, unknown>): ParsedBody | BodyError {
  const ui: UiParams = {};
  for (const k of NUMERIC_KEYS) {
    const v = numField(body, k);
    if (isErr(v)) return v;
    if (v !== undefined) ui[k] = v;
  }
  const sf = body.survivalFilter;
  if (sf !== undefined && sf !== null && typeof sf !== "boolean") return { error: `survivalFilter must be true or false (got ${JSON.stringify(sf)})` };
  ui.survivalFilter = sf === true;
  let sweep: SweepSpec | null = null;
  if (body.sweep !== undefined && body.sweep !== null) {
    const sw = body.sweep;
    if (typeof sw !== "object" || Array.isArray(sw)) return { error: "sweep must be an object" };
    const o = sw as Record<string, unknown>;
    const tpPct = numList(o, "tpPct");
    if (isErr(tpPct)) return tpPct;
    const slPct = numList(o, "slPct");
    if (isErr(slPct)) return slPct;
    const holdDays = numList(o, "holdDays");
    if (isErr(holdDays)) return holdDays;
    let exits: string[] = [];
    if (o.exits !== undefined && o.exits !== null) {
      if (!Array.isArray(o.exits) || !o.exits.every((x) => typeof x === "string")) return { error: "sweep.exits must be an array of exit rule ids (strings)" };
      exits = o.exits as string[];
    }
    const unknownSweep = Object.keys(o).filter((k) => !["tpPct", "slPct", "holdDays", "exits"].includes(k));
    if (unknownSweep.length) return { error: `unknown sweep field(s): ${unknownSweep.join(", ")}` };
    sweep = { tpPct, slPct, holdDays, exits };
  }
  return { ui, sweep, unknownKeys: Object.keys(body).filter((k) => !KNOWN_KEYS.has(k)) };
}

/**
 * Top-level fields that the request gives but the run does not use: sweep dimensions override them, and
 * survivalThreshold does nothing while survivalFilter is off. In precomputed mode any sweep exit dimension
 * (exits, tpPct or slPct) replaces both top-level tpPct and slPct; in live mode each sweep list replaces its own field.
 */
export function ignoredTopLevel(ui: UiParams, sw: SweepSpec | null, mode: "live" | "precomputed"): string[] {
  const out: string[] = [];
  if (ui.survivalThreshold !== undefined && !ui.survivalFilter) out.push(`survivalThreshold ${ui.survivalThreshold} ignored (survivalFilter is off)`);
  if (!sw) return out;
  if (sw.holdDays.length && ui.holdDays !== undefined) out.push(`holdDays ${ui.holdDays} ignored (sweep.holdDays given)`);
  if (mode === "precomputed") {
    if (sw.exits.length || sw.tpPct.length || sw.slPct.length) {
      const by = sw.exits.length ? "sweep.exits" : "sweep.tpPct/slPct";
      if (ui.tpPct !== undefined) out.push(`tpPct ${ui.tpPct} ignored (${by} defines the exit rules)`);
      if (ui.slPct !== undefined) out.push(`slPct ${ui.slPct} ignored (${by} defines the exit rules)`);
    }
  } else {
    if (sw.tpPct.length && ui.tpPct !== undefined) out.push(`tpPct ${ui.tpPct} ignored (sweep.tpPct given)`);
    if (sw.slPct.length && ui.slPct !== undefined) out.push(`slPct ${ui.slPct} ignored (sweep.slPct given)`);
  }
  return out;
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
  } else if (s.minReserveUsd === undefined) s.minVolume24hUsd = 20_000; // the representative setting (data/models/story-latest.json)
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
  const masked = ((await getModelFile().catch(() => null))?.maskedFeatures as string[] | undefined) ?? [...POINT_IN_TIME_MASK];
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
