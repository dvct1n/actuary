import fs from "node:fs/promises";
import path from "node:path";
import { MODEL_DIR, PRECOMPUTED_DIR } from "@/lib/server/dataset";

/**
 * Real numbers for the landing page, read from the same derived files the API serves (data/models/eval-latest.json is
 * what /api/survival returns; story-latest.json is scripts/graveyard-story.ts; dataset-meta.json is scripts/precompute.ts).
 * Nothing here is invented: if a file is missing the field is null and the page leaves that piece out.
 */
export interface HomeStats {
  snapshot: string | null;
  snapshotPools: number | null;
  km: {
    points: { t: number; s: number }[];
    n: number;
    events: number;
    medianDays: number | null;
    S7: number;
    S30: number;
    S90: number;
    S365: number;
  } | null;
  deaths: { inactive: number; crash: number; censored: number; died: number; modelPools: number } | null;
  story: {
    settings: number;
    naiveProfitable: number;
    honestPositive: number;
    testStart: string;
    testEnd: string;
    params: { entryAgeDays: number; minVolume24hUsd: number; holdDays: number };
    naive: Ledger;
    honest: Ledger;
  } | null;
  /** What the data does and does not support, each number read from a committed derived file. */
  findings: {
    /** Death model AUC on pools that traded on their last observed day (silence cannot help), v2 vs age only. */
    deathModel: { auc1: number; auc7: number; auc30: number; ageOnly7: number; n7: number } | null;
    /** Death filter vs a random placebo at the representative backtest setting and across the sweep. */
    filter: { maxP7d: number; filterPct: number; placeboPct: number; pOneSided: number; settings: number; significantAfterRw: number } | null;
    /** Empirical death-aware Kelly: buckets whose edge replicated after the out-of-time split. */
    kelly: { buckets: number; replicated: number } | null;
    /** Cost models vs Jupiter on clean held-out liquid tokens (median |log ratio|, lower is better). */
    cost: { tokens: number; singlePool: number; learnedDepth: number } | null;
  };
}
export interface Ledger { trades: number; totalReturnPct: number; winRatePct: number; maxDrawdownPct: number; graveyardTradesPct: number }

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function getHomeStats(): Promise<HomeStats> {
  const [ev, story, meta, stats, sizing, depth] = await Promise.all([
    readJson<any>(path.join(MODEL_DIR, "eval-latest.json")),
    readJson<any>(path.join(MODEL_DIR, "story-latest.json")),
    readJson<any>(path.join(PRECOMPUTED_DIR, "dataset-meta.json")),
    readJson<any>(path.join(MODEL_DIR, "stats-latest.json")),
    readJson<any>(path.join(MODEL_DIR, "sizing-latest.json")),
    readJson<any>(path.join(process.cwd(), "data", "benchmarks", "jupiter-depth-2026-12-07.json")),
  ]);
  const ov = ev?.km?.overall;
  const sm = ov?.summary;
  const rep = story?.representative;
  const ledger = (x: any): Ledger => ({
    trades: x.trades,
    totalReturnPct: x.totalReturnPct,
    winRatePct: x.winRatePct,
    maxDrawdownPct: x.maxDrawdownPct,
    graveyardTradesPct: x.graveyardTradesPct ?? 0,
  });
  return {
    snapshot: meta?.snapshot ?? ev?.snapshot ?? null,
    snapshotPools: meta?.pools ?? null,
    km: ov && sm
      ? {
          points: (ov.points as { t: number; s: number }[]).map((p) => ({ t: p.t, s: p.s })),
          n: sm.n,
          events: sm.events,
          medianDays: sm.medianDays ?? null,
          S7: sm.S7,
          S30: sm.S30,
          S90: sm.S90,
          S365: sm.S365,
        }
      : null,
    deaths: ev?.deaths
      ? { inactive: ev.deaths.byCause?.inactive ?? 0, crash: ev.deaths.byCause?.crash ?? 0, censored: ev.deaths.censored, died: ev.deaths.died, modelPools: ev.deaths.modelPools }
      : null,
    story: rep?.test
      ? {
          settings: story.distribution.settings,
          naiveProfitable: story.distribution.i_naiveProfitable,
          honestPositive: story.distribution.honestPositive,
          testStart: story.testWindow.startIso.slice(0, 10),
          testEnd: story.testWindow.endIso.slice(0, 10),
          params: rep.params,
          naive: ledger(rep.test.naive),
          honest: ledger(rep.test.honest),
        }
      : null,
    findings: findings(ev, stats, sizing, depth),
  };
}

function findings(ev: any, stats: any, sizing: any, depth: any): HomeStats["findings"] {
  const safe = <T>(f: () => T): T | null => {
    try {
      const v = f();
      return v && Object.values(v as object).every((x) => typeof x === "number" && Number.isFinite(x)) ? v : null;
    } catch {
      return null;
    }
  };
  const auc = (arr: any[], h: number) => arr.find((m: any) => m.horizonDays === h).auc as number;
  return {
    deathModel: safe(() => {
      const m = ev.activeOnly.metrics;
      return { auc1: auc(m.pit, 1), auc7: auc(m.pit, 7), auc30: auc(m.pit, 30), ageOnly7: auc(m["age-only"], 7), n7: m.pit.find((x: any) => x.horizonDays === 7).n as number };
    }),
    filter: safe(() => {
      const cut = stats.sweep.primaryMaxP7d as number;
      const k = String(cut);
      const pt = stats.representative.point;
      return {
        maxP7d: cut,
        filterPct: pt.filterTotalReturnPct[k],
        placeboPct: pt.placeboMedianPct[k],
        pOneSided: stats.representative.byPool[`filterMinusPlaceboPp@${k}`].pOneSided,
        settings: stats.sweep.settings,
        significantAfterRw: stats.sweep.byPool.filterBeatsPlacebo[k].significantRomanoWolfAt5pct,
      };
    }),
    kelly: safe(() => {
      const d = sizing.deployedStatus as Record<string, number>;
      return { buckets: Object.values(d).reduce((a, b) => a + b, 0), replicated: d.replicated ?? 0 };
    }),
    cost: safe(() => {
      const row = depth.heldOutClean.table.find((r: any) => /^liquid \(/.test(r.group));
      return { tokens: row.tokens, singlePool: row.singlePool.medAbsLogRatio, learnedDepth: row.learnedDepth.medAbsLogRatio };
    }),
  };
}
