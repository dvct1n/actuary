import { NextResponse } from "next/server";
import {
  runBacktest,
  sweepBacktest,
  type BacktestOptions,
  type ParamGrid,
  type StrategyParams,
  type Trade,
} from "@/lib/core";
import { errorResponse, getDataset, getModelFile, getUniverse, type Universe } from "@/lib/server/dataset";
import { DEATH_CFG, makeSplit, type BacktestSplit } from "@/lib/server/split";
import type { BacktestResult } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_SWEEP = 36; // grid points per request
const MAX_TRADES = 150; // trades returned per ledger

/** Split-model cache: trained only on data <= splitT, so it can be reused across requests. */
let splitCache: { key: string; split: BacktestSplit } | null = null;
async function getSplit(dsVersion: string, u: Universe): Promise<BacktestSplit> {
  if (splitCache?.key === dsVersion) return splitCache.split;
  const masked = ((await getModelFile().catch(() => null))?.maskedFeatures as string[] | undefined) ?? ["logLiquidityUsd", "volToLiq"];
  const split = makeSplit(u.pools, u.asOf, masked);
  splitCache = { key: dsVersion, split };
  return split;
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
  sweep?: { tpPct?: number[]; slPct?: number[]; holdDays?: number[] };
}

/** UI params -> core StrategyParams. tp/sl <= 0 disable that exit. */
function toStrategy(u: UiParams): StrategyParams {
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
  const sw = (body.sweep ?? null) as Record<string, unknown> | null;

  try {
    const t0 = Date.now();
    const ds = await getDataset();
    const uni = await getUniverse();
    const base = toStrategy(ui);
    let opts: BacktestOptions = { endT: uni.asOf, deathConfig: DEATH_CFG };
    let split: { splitT: number; modelVersion: string; trainedOn: number; maskedFeatures: string[] } | null = null;
    if (base.maxP7d !== undefined) {
      const sp = await getSplit(ds.dataVersion, uni);
      opts = sp.options; // model trained on data <= splitT; entries only at/after splitT
      split = { splitT: sp.splitT, modelVersion: sp.model.modelVersion, trainedOn: sp.model.nObservations, maskedFeatures: sp.maskedFeatures };
    }

    const common = { dataVersion: ds.dataVersion, snapshot: ds.file, universe: { pools: uni.pools.length, excluded: uni.excluded }, asOf: uni.asOf, modelVersion: split?.modelVersion ?? null, split };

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
      const results: BacktestResult[] = sweepBacktest(uni.pools, base, grid, opts);
      // equity curves are dropped from sweep rows to keep the payload small
      const slim = results.map((r) => ({
        ...r,
        naive: { ...r.naive, equity: [] },
        honest: { ...r.honest, equity: [] },
      }));
      return NextResponse.json({ results: slim, ...common, elapsedMs: Date.now() - t0 });
    }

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
