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
  const [ev, story, meta] = await Promise.all([
    readJson<any>(path.join(MODEL_DIR, "eval-latest.json")),
    readJson<any>(path.join(MODEL_DIR, "story-latest.json")),
    readJson<any>(path.join(PRECOMPUTED_DIR, "dataset-meta.json")),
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
  };
}
