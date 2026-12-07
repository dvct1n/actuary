// Compact view of data/models/stats-latest.json (scripts/stats.ts) for the backtest page: bootstrap intervals at the
// representative setting and the multiple-testing results over the 192-setting sweep. Null when the file is missing.
import fs from "node:fs/promises";
import path from "node:path";
import { MODEL_DIR } from "./dataset";

export interface BacktestStatsView {
  splitIso: string;
  representative: {
    params: { entryAgeDays: number; minVolume24hUsd: number; holdDays: number };
    naive: { point: number; ciPool: [number, number]; ciDay: [number, number] };
    honest: { point: number; ciPool: [number, number]; ciDay: [number, number] };
    gapCiPool: [number, number];
    /** filter - placebo median (pp) at each maxP7d: 95% CI and one-sided p (by pool / by entry day). */
    filterVsPlacebo: Record<string, { ciPool: [number, number]; pPool: number; ciDay: [number, number]; pDay: number }>;
  };
  sweep: {
    settings: number;
    primaryMaxP7d: number;
    gap: { positive: number; rawPool: number; rwPool: number; rwDay: number; rcPool: number; rcDay: number };
    filter: Record<string, { positive: number; rawPool: number; rwPool: number; rwDay: number; rcPool: number; rcDay: number; spaPool: number }>;
  };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export function statsView(j: any): BacktestStatsView | null {
  if (!j?.representative?.byPool || !j?.sweep?.byPool) return null;
  const rp = j.representative.byPool;
  const rd = j.representative.byEntryDay;
  const sp = j.sweep.byPool;
  const sd = j.sweep.byEntryDay;
  const ms = Object.keys(sp.filterBeatsPlacebo);
  return {
    splitIso: String(j.splitIso).slice(0, 10),
    representative: {
      params: j.representative.params,
      naive: { point: j.representative.point.naiveTotalReturnPct, ciPool: rp.naiveTotalReturnPct, ciDay: rd.naiveTotalReturnPct },
      honest: { point: j.representative.point.honestTotalReturnPct, ciPool: rp.honestTotalReturnPct, ciDay: rd.honestTotalReturnPct },
      gapCiPool: rp.honestMinusNaivePp,
      filterVsPlacebo: Object.fromEntries(
        ms.map((m) => [
          m,
          {
            ciPool: rp[`filterMinusPlaceboPp@${m}`].ci95,
            pPool: rp[`filterMinusPlaceboPp@${m}`].pOneSided,
            ciDay: rd[`filterMinusPlaceboPp@${m}`].ci95,
            pDay: rd[`filterMinusPlaceboPp@${m}`].pOneSided,
          },
        ]),
      ),
    },
    sweep: {
      settings: j.sweep.settings,
      primaryMaxP7d: j.sweep.primaryMaxP7d,
      gap: {
        positive: sp.honestBelowNaive.settingsWithPositiveD,
        rawPool: sp.honestBelowNaive.significantRawAt5pct,
        rwPool: sp.honestBelowNaive.significantRomanoWolfAt5pct,
        rwDay: sd.honestBelowNaive.significantRomanoWolfAt5pct,
        rcPool: sp.honestBelowNaive.whiteRealityCheckP,
        rcDay: sd.honestBelowNaive.whiteRealityCheckP,
      },
      filter: Object.fromEntries(
        ms.map((m) => [
          m,
          {
            positive: sp.filterBeatsPlacebo[m].settingsWithPositiveD,
            rawPool: sp.filterBeatsPlacebo[m].significantRawAt5pct,
            rwPool: sp.filterBeatsPlacebo[m].significantRomanoWolfAt5pct,
            rwDay: sd.filterBeatsPlacebo[m].significantRomanoWolfAt5pct,
            rcPool: sp.filterBeatsPlacebo[m].whiteRealityCheckP,
            rcDay: sd.filterBeatsPlacebo[m].whiteRealityCheckP,
            spaPool: sp.filterBeatsPlacebo[m].hansenSpaP,
          },
        ]),
      ),
    },
  };
}

let cached: Promise<BacktestStatsView | null> | null = null;
export function getBacktestStats(): Promise<BacktestStatsView | null> {
  cached ??= fs
    .readFile(path.join(MODEL_DIR, "stats-latest.json"), "utf8")
    .then((t) => statsView(JSON.parse(t)))
    .catch(() => {
      cached = null;
      return null;
    });
  return cached;
}
