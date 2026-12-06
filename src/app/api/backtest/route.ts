import { NextResponse } from "next/server";
import {
  runBacktest,
  sweepBacktest,
  timeSplit,
  type BacktestOptions,
  type ParamGrid,
  type StrategyParams,
  type TimeSplit,
  type Trade,
} from "@/lib/core";
import { errorResponse, getDataset } from "@/lib/server/dataset";
import type { BacktestResult } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_SWEEP = 36; // grid points per request
const MAX_TRADES = 150; // trades returned per ledger
const TRAIN_FRAC = 0.6;

/** Split-model cache: the model is trained only on data <= splitT, so it can be reused across requests. */
const splitCache = new Map<string, TimeSplit>();
function getSplit(dsVersion: string, pools: Parameters<typeof timeSplit>[0]): TimeSplit {
  const key = `${dsVersion}:${TRAIN_FRAC}`;
  let s = splitCache.get(key);
  if (!s) {
    s = timeSplit(pools, { trainFrac: TRAIN_FRAC });
    splitCache.clear();
    splitCache.set(key, s);
  }
  return s;
}

type Num = number | undefined;
const num = (v: unknown): Num => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const list = (v: unknown): number[] =>
  Array.isArray(v) ? v.map(Number).filter((n) => Number.isFinite(n)) : [];

interface UiParams {
  minReserveUsd?: number;
  entryAgeDays?: number;
  holdDays?: number;
  tpPct?: number;
  slPct?: number;
  survivalFilter?: boolean;
  /** Minimum 7-day survival probability required at entry (maxP7d = 1 - threshold). */
  survivalThreshold?: number;
  positionUsd?: number;
  sweep?: { tpPct?: number[]; slPct?: number[]; holdDays?: number[] };
}

/** UI params -> core StrategyParams. tp/sl <= 0 disable that exit. */
function toStrategy(u: UiParams): StrategyParams {
  const s: StrategyParams = {
    entryAgeDays: u.entryAgeDays ?? 7,
    minReserveUsd: u.minReserveUsd ?? 50_000,
    holdDays: u.holdDays ?? 14,
  };
  if (u.tpPct !== undefined && u.tpPct > 0) s.takeProfitPct = u.tpPct;
  if (u.slPct !== undefined && u.slPct > 0) s.stopLossPct = u.slPct;
  if (u.positionUsd !== undefined && u.positionUsd > 0) s.positionUsd = u.positionUsd;
  if (u.survivalFilter) {
    const thr = Math.min(1, Math.max(0, u.survivalThreshold ?? 0.8));
    s.maxP7d = Math.round((1 - thr) * 1e6) / 1e6;
  }
  return s;
}

function trimTrades(t: Trade[]): { total: number; shown: Trade[] } {
  // Worst trades first matter most for an honest read; keep the 75 worst + 75 best.
  if (t.length <= MAX_TRADES) return { total: t.length, shown: t };
  const sorted = [...t].sort((a, b) => a.returnPct - b.returnPct);
  const h = MAX_TRADES / 2;
  return { total: t.length, shown: [...sorted.slice(0, h), ...sorted.slice(-h)] };
}

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const ui: UiParams = {
    minReserveUsd: num(body.minReserveUsd),
    entryAgeDays: num(body.entryAgeDays),
    holdDays: num(body.holdDays),
    tpPct: num(body.tpPct),
    slPct: num(body.slPct),
    survivalFilter: body.survivalFilter === true,
    survivalThreshold: num(body.survivalThreshold),
    positionUsd: num(body.positionUsd),
  };
  const sw = (body.sweep ?? null) as Record<string, unknown> | null;

  try {
    const t0 = Date.now();
    const ds = await getDataset();
    const base = toStrategy(ui);
    let opts: BacktestOptions = {};
    let split: { splitT: number; modelVersion: string; trainedOn: number } | null = null;
    if (base.maxP7d !== undefined) {
      const sp = getSplit(ds.dataVersion, ds.pools);
      opts = sp.backtestOptions; // model trained on data <= splitT; entries only at/after splitT
      split = { splitT: sp.splitT, modelVersion: sp.model.modelVersion, trainedOn: sp.model.nObservations };
    }

    const common = { dataVersion: ds.dataVersion, snapshot: ds.file, modelVersion: split?.modelVersion ?? null, split };

    if (sw) {
      const grid: ParamGrid = {};
      const tp = list(sw.tpPct), sl = list(sw.slPct), hold = list(sw.holdDays);
      if (tp.length) grid.takeProfitPct = tp;
      if (sl.length) grid.stopLossPct = sl;
      if (hold.length) grid.holdDays = hold;
      const n = (tp.length || 1) * (sl.length || 1) * (hold.length || 1);
      if (n > MAX_SWEEP) {
        return NextResponse.json({ error: `sweep too large: ${n} combinations (max ${MAX_SWEEP})` }, { status: 400 });
      }
      const results: BacktestResult[] = sweepBacktest(ds.pools, base, grid, opts);
      // equity curves are dropped from sweep rows to keep the payload small
      const slim = results.map((r) => ({
        ...r,
        naive: { ...r.naive, equity: [] },
        honest: { ...r.honest, equity: [] },
      }));
      return NextResponse.json({ results: slim, ...common, elapsedMs: Date.now() - t0 });
    }

    const run = runBacktest(ds.pools, base, opts);
    const { trades, ...result } = run;
    // With the survival filter on, also run the same window unfiltered so the effect is comparable.
    let baseline: BacktestResult | undefined;
    if (base.maxP7d !== undefined) {
      const { maxP7d: _m, ...unfiltered } = base;
      void _m;
      const { trades: _t, ...b } = runBacktest(ds.pools, unfiltered, { startT: opts.startT, deathConfig: opts.deathConfig });
      void _t;
      baseline = b;
    }
    return NextResponse.json({
      result,
      baseline,
      trades: { naive: trimTrades(trades.naive), honest: trimTrades(trades.honest) },
      ...common,
      elapsedMs: Date.now() - t0,
    });
  } catch (e) {
    const { status, body: b } = errorResponse(e);
    return NextResponse.json(b, { status });
  }
}
