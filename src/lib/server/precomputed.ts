// Precomputed backtests (data/precomputed/backtest-grid.json.gz, written by scripts/precompute.ts).
// Used when no raw snapshot is on disk (the hosted app): requests are snapped to the nearest grid point.
// The file holds only derived numbers: summaries, downsampled equity curves and a trimmed trade list
// (pool, dates, return, exit reason, death flags). No prices, candles or volumes.
import { gunzipSync } from "node:zlib";
import { promises as fs } from "node:fs";
import path from "node:path";
import { BACKTEST_GRID, PRECOMPUTED_NOTE, gridKey, nearest, nearestExit, type GridExit } from "@/lib/backtest-grid";
import type { BacktestResult } from "@/lib/types";
import { DataUnavailableError, PRECOMPUTED_DIR } from "./dataset";
import type { Common, SplitInfo, SweepSpec, UiParams } from "./backtest-live";

export const GRID_FILE = "backtest-grid.json.gz";
export const GRID_SCHEMA = "actuary.backtest-grid/v1";

/** [poolIndex, entryT, exitT, returnPct, exitReasonIndex, poolDied 0/1, poolDeadByEnd 0/1] */
export type TradeTuple = [number, number, number, number, number, 0 | 1, 0 | 1];

export interface GridRun {
  result: BacktestResult;
  /** Absent for same-window baselines (test window, filter off), which are only shown as summaries. */
  trades?: { naive: { total: number; shown: TradeTuple[] }; honest: { total: number; shown: TradeTuple[] } };
}

export interface GridFile {
  schema: typeof GRID_SCHEMA;
  generatedAt: string;
  dataVersion: string;
  /** Shipped survival model (data/models/survival-latest.json). The filter runs use split.modelVersion. */
  modelVersion: string;
  backtestVersion: string;
  snapshot: string;
  asOf: number;
  universe: { pools: number; excluded: Record<string, number> };
  split: SplitInfo;
  grid: typeof BACKTEST_GRID;
  equityPoints: number;
  maxTradesPerLedger: number;
  pools: [address: string, name: string][];
  exitReasons: string[];
  runs: Record<string, GridRun>;
}

export interface TradeRow {
  address: string;
  name: string;
  entryT: number;
  exitT: number;
  returnPct: number;
  exitReason: string;
  poolDied: boolean;
  poolDeadByEnd: boolean;
}

/**
 * Grids written before the rename store the backtest-universe hash as result.dataVersion, which read like the
 * snapshot's dataVersion. Map it to universeVersion in place (the file itself is unchanged).
 */
export function normalizeResult(r: BacktestResult): BacktestResult {
  const legacy = r as BacktestResult & { dataVersion?: string };
  if (legacy.universeVersion === undefined && typeof legacy.dataVersion === "string") legacy.universeVersion = legacy.dataVersion;
  delete legacy.dataVersion;
  return r;
}

let gridP: Promise<GridFile> | null = null;
export function getGrid(): Promise<GridFile> {
  if (gridP) return gridP;
  gridP = (async () => {
    let raw: Buffer;
    try {
      raw = await fs.readFile(path.join(PRECOMPUTED_DIR, GRID_FILE));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        throw new DataUnavailableError(`No raw snapshot and no data/precomputed/${GRID_FILE}. Run scripts/precompute.ts.`);
      }
      throw e;
    }
    const j = JSON.parse(gunzipSync(raw).toString("utf8")) as GridFile;
    if (j.schema !== GRID_SCHEMA) throw new Error(`unexpected ${GRID_FILE} schema ${j.schema}`);
    for (const r of Object.values(j.runs)) normalizeResult(r.result);
    return j;
  })().catch((e) => {
    gridP = null;
    throw e;
  });
  return gridP;
}

export function expandTrades(g: GridFile, shown: TradeTuple[]): TradeRow[] {
  return shown.map(([pi, entryT, exitT, returnPct, ri, died, deadByEnd]) => ({
    address: g.pools[pi][0],
    name: g.pools[pi][1],
    entryT,
    exitT,
    returnPct,
    exitReason: g.exitReasons[ri],
    poolDied: died === 1,
    poolDeadByEnd: deadByEnd === 1,
  }));
}

export interface SnappedParams {
  entryAgeDays: number;
  minVolume24hUsd: number;
  holdDays: number;
  exit: GridExit;
  survivalFilter: boolean;
  survivalThreshold: number | null;
}

/**
 * Snap UI params to the grid. `adjusted` lists every change (snapped, defaulted or ignored), in words.
 * With a sweep, fields the sweep defines (hold days, exit rules) are not reported here: ignoredTopLevel reports them.
 */
export function snap(ui: UiParams, sw?: SweepSpec | null): { used: SnappedParams; adjusted: string[] } {
  const adjusted: string[] = [];
  const sweepHold = !!sw?.holdDays.length;
  const sweepExit = !!(sw && (sw.exits.length || sw.tpPct.length || sw.slPct.length));
  const pick = (label: keyof UiParams, values: readonly number[], given: number | undefined, def: number, quiet = false) => {
    const x = given ?? def;
    const v = nearest(values, x);
    if (quiet) return v;
    if (given === undefined) adjusted.push(`${label} not given -> ${v} (default)`);
    else if (v !== x) adjusted.push(`${label} ${x} -> ${v}`);
    return v;
  };
  const entryAgeDays = pick("entryAgeDays", BACKTEST_GRID.entryAgeDays, ui.entryAgeDays, 2);
  const minVolume24hUsd = pick("minVolume24hUsd", BACKTEST_GRID.minVolume24hUsd, ui.minVolume24hUsd, 50_000);
  const holdDays = pick("holdDays", BACKTEST_GRID.holdDays, ui.holdDays, 30, sweepHold);
  const tp = ui.tpPct ?? 0;
  const sl = ui.slPct ?? 0;
  const exit = nearestExit(tp, sl);
  if (!sweepExit && (exit.tpPct !== (tp > 0 ? tp : 0) || exit.slPct !== (sl > 0 ? sl : 0))) {
    adjusted.push(`tpPct/slPct ${tp}/${sl} -> ${exit.tpPct}/${exit.slPct} (${exit.id})`);
  }
  const survivalFilter = ui.survivalFilter === true;
  const survivalThreshold = survivalFilter ? pick("survivalThreshold", BACKTEST_GRID.survivalThreshold, ui.survivalThreshold, 0.8) : null;
  if (ui.minReserveUsd !== undefined && ui.minReserveUsd > 0) adjusted.push("minReserveUsd ignored (not in the grid)");
  if (ui.positionUsd !== undefined && ui.positionUsd > 0) adjusted.push("positionUsd ignored (grid uses 10% of equity per trade)");
  else if (ui.positionFrac !== undefined && ui.positionFrac !== 0.1) adjusted.push("positionFrac ignored (grid uses 0.1)");
  return { used: { entryAgeDays, minVolume24hUsd, holdDays, exit, survivalFilter, survivalThreshold }, adjusted };
}

/**
 * Sweep dimensions -> grid exits and hold days, reporting every snap, unknown id, fallback and collapsed duplicate.
 * Exported for tests.
 */
export function snapSweep(used: SnappedParams, sw: SweepSpec): { exits: GridExit[]; holds: number[]; adjusted: string[] } {
  const adjusted: string[] = [];
  const holds: number[] = [];
  for (const h of sw.holdDays) {
    const v = nearest(BACKTEST_GRID.holdDays, h);
    if (v !== h) adjusted.push(`sweep.holdDays ${h} -> ${v}`);
    if (!holds.includes(v)) holds.push(v);
  }
  if (!holds.length) holds.push(used.holdDays);

  let exits: GridExit[] = [];
  let requested = 1;
  if (sw.exits.length) {
    const known = new Set(BACKTEST_GRID.exits.map((e) => e.id));
    for (const id of sw.exits) if (!known.has(id)) adjusted.push(`sweep.exits "${id}" ignored (unknown exit rule; valid: ${[...known].join(", ")})`);
    exits = BACKTEST_GRID.exits.filter((e) => sw.exits.includes(e.id));
    requested = new Set(sw.exits).size;
    if (sw.tpPct.length || sw.slPct.length) adjusted.push("sweep.tpPct/slPct ignored (sweep.exits given)");
  } else if (sw.tpPct.length || sw.slPct.length) {
    const ids = new Set<string>();
    const tps = sw.tpPct.length ? sw.tpPct : [0];
    const sls = sw.slPct.length ? sw.slPct : [0];
    for (const tp of tps)
      for (const sl of sls) {
        const e = nearestExit(tp, sl);
        if (e.tpPct !== (tp > 0 ? tp : 0) || e.slPct !== (sl > 0 ? sl : 0)) adjusted.push(`sweep tpPct/slPct ${tp}/${sl} -> ${e.tpPct}/${e.slPct} (${e.id})`);
        ids.add(e.id);
      }
    requested = tps.length * sls.length;
    exits = BACKTEST_GRID.exits.filter((e) => ids.has(e.id));
  } else exits = [used.exit];
  if (!exits.length) {
    exits = [used.exit];
    adjusted.push(`sweep: no valid exit rule, using ${used.exit.id}`);
  }
  const reqCombos = requested * (sw.holdDays.length || 1);
  const runs = exits.length * holds.length;
  if (runs < reqCombos) adjusted.push(`sweep: ${reqCombos} requested combinations map to ${runs} distinct grid runs`);
  return { exits, holds, adjusted };
}

function keyFor(p: SnappedParams, window: "full" | "test", filter: "off" | number): string {
  return gridKey({ entryAgeDays: p.entryAgeDays, minVolume24hUsd: p.minVolume24hUsd, holdDays: p.holdDays, exit: p.exit.id, window, filter });
}

function run(g: GridFile, key: string): GridRun {
  const r = g.runs[key];
  if (!r) throw new Error(`precomputed grid has no run ${key}`);
  return r;
}

function common(g: GridFile, filterOn: boolean): Common {
  return {
    dataVersion: g.dataVersion,
    snapshot: g.snapshot,
    universe: g.universe,
    asOf: g.asOf,
    modelVersion: filterOn ? g.split.modelVersion : null,
    split: filterOn ? g.split : null,
  };
}

function precomputedInfo(used: SnappedParams, adjusted: string[]) {
  return {
    mode: "precomputed" as const,
    note: PRECOMPUTED_NOTE,
    snapped: {
      used: { ...used, exit: used.exit.id, tpPct: used.exit.tpPct, slPct: used.exit.slPct },
      adjusted,
    },
  };
}

export async function precomputedSingle(ui: UiParams, extraAdjusted: string[] = []) {
  const g = await getGrid();
  const snapped = snap(ui);
  const used = snapped.used;
  const adjusted = [...snapped.adjusted, ...extraAdjusted];
  const on = used.survivalFilter;
  const r = run(g, keyFor(used, on ? "test" : "full", on ? used.survivalThreshold! : "off"));
  const baseline = on ? run(g, keyFor(used, "test", "off")).result : undefined;
  const t = r.trades!;
  return {
    result: r.result,
    baseline,
    trades: {
      naive: { total: t.naive.total, shown: expandTrades(g, t.naive.shown) },
      honest: { total: t.honest.total, shown: expandTrades(g, t.honest.shown) },
    },
    ...common(g, on),
    ...precomputedInfo(used, adjusted),
  };
}

/** Sweep = subset of the grid: exit rules x hold days, other parameters snapped from the base request. */
export async function precomputedSweep(ui: UiParams, sw: SweepSpec, extraAdjusted: string[] = []) {
  const g = await getGrid();
  const { used, adjusted } = snap(ui, sw);
  const s = snapSweep(used, sw);
  const on = used.survivalFilter;
  const results: BacktestResult[] = [];
  for (const exit of s.exits) {
    for (const holdDays of s.holds) {
      const r = run(g, keyFor({ ...used, exit, holdDays }, on ? "test" : "full", on ? used.survivalThreshold! : "off")).result;
      results.push({ ...r, naive: { ...r.naive, equity: [] }, honest: { ...r.honest, equity: [] } });
    }
  }
  return {
    results,
    ...common(g, on),
    ...precomputedInfo(used, [...adjusted, ...s.adjusted, ...extraAdjusted]),
    sweep: { exits: s.exits.map((e) => e.id), holdDays: s.holds },
  };
}

/** What GET /api/backtest reports in precomputed mode. */
export async function precomputedDescription() {
  const g = await getGrid();
  return {
    mode: "precomputed" as const,
    note: PRECOMPUTED_NOTE,
    grid: g.grid,
    runs: Object.keys(g.runs).length,
    dataVersion: g.dataVersion,
    backtestVersion: g.backtestVersion,
    modelVersion: g.modelVersion,
    split: g.split,
    generatedAt: g.generatedAt,
  };
}
