import { describe, expect, it } from "vitest";
import { BACKTEST_GRID, downsample, exitRuleLabel, gridKey, nearest, nearestExit } from "@/lib/backtest-grid";
import { getGrid, normalizeResult, precomputedSingle, precomputedSweep, snap } from "@/lib/server/precomputed";
import type { BacktestResult } from "@/lib/types";

describe("backtest grid helpers", () => {
  it("labels exit rules; a run without TP and SL reads 'No TP/SL', never 'off%'", () => {
    expect(exitRuleLabel({ holdDays: 7 })).toBe("No TP/SL");
    expect(exitRuleLabel({ takeProfitPct: 0, stopLossPct: 0 })).toBe("No TP/SL");
    expect(exitRuleLabel({ takeProfitPct: 50, stopLossPct: 20 })).toBe("TP 50% / SL 20%");
    expect(exitRuleLabel({ takeProfitPct: 50 })).toBe("TP 50% / no SL");
    expect(exitRuleLabel({ stopLossPct: 30 })).toBe("no TP / SL 30%");
  });

  it("snaps to the nearest grid value", () => {
    expect(nearest(BACKTEST_GRID.holdDays, 10)).toBe(7);
    expect(nearest(BACKTEST_GRID.holdDays, 30)).toBe(30);
    expect(nearest(BACKTEST_GRID.minVolume24hUsd, 60_000)).toBe(50_000);
    expect(nearestExit(0, 0).id).toBe("none");
    expect(nearestExit(90, 40).id).toBe("tp100_sl50");
    expect(nearestExit(30, 10).id).toBe("tp50_sl20");
  });

  it("downsamples keeping first and last", () => {
    const xs = Array.from({ length: 1000 }, (_, i) => i);
    const d = downsample(xs, 150);
    expect(d).toHaveLength(150);
    expect(d[0]).toBe(0);
    expect(d[149]).toBe(999);
    expect(downsample([1, 2, 3], 150)).toEqual([1, 2, 3]);
  });

  it("reports every adjustment", () => {
    const { used, adjusted } = snap({ entryAgeDays: 2, minVolume24hUsd: 50_000, holdDays: 30, tpPct: 0, slPct: 0 });
    expect(adjusted).toEqual([]);
    expect(used.exit.id).toBe("none");
    const s = snap({ entryAgeDays: 5, holdDays: 30, survivalFilter: true, survivalThreshold: 0.8, minReserveUsd: 1000 });
    expect(s.used.entryAgeDays).toBe(3);
    expect(s.used.survivalThreshold).toBe(0.9);
    // entryAgeDays snapped, minVolume24hUsd defaulted, survivalThreshold snapped, minReserveUsd ignored.
    expect(s.adjusted).toHaveLength(4);
    expect(s.adjusted.join("|")).toMatch(/minVolume24hUsd not given -> 50000 \(default\)/);
  });
});

describe("committed precomputed grid", () => {
  it("covers every grid point and carries no prices", async () => {
    const g = await getGrid();
    for (const a of BACKTEST_GRID.entryAgeDays)
      for (const v of BACKTEST_GRID.minVolume24hUsd)
        for (const h of BACKTEST_GRID.holdDays)
          for (const e of BACKTEST_GRID.exits) {
            const k = (window: "full" | "test", filter: "off" | number) => gridKey({ entryAgeDays: a, minVolume24hUsd: v, holdDays: h, exit: e.id, window, filter });
            expect(g.runs[k("full", "off")]?.trades).toBeDefined();
            expect(g.runs[k("test", "off")]?.result).toBeDefined();
            for (const t of BACKTEST_GRID.survivalThreshold) expect(g.runs[k("test", t)]?.trades).toBeDefined();
          }
    for (const r of Object.values(g.runs)) {
      expect(r.result.honest.equity.length).toBeLessThanOrEqual(g.equityPoints);
      for (const t of r.trades?.honest.shown ?? []) expect(t).toHaveLength(7);
    }
    const one = await precomputedSingle({ entryAgeDays: 2, minVolume24hUsd: 50_000, holdDays: 30 });
    expect(one.mode).toBe("precomputed");
    expect(Object.keys(one.trades.honest.shown[0]).sort()).toEqual(["address", "entryT", "exitReason", "exitT", "name", "poolDeadByEnd", "poolDied", "returnPct"]);
    const f = await precomputedSingle({ entryAgeDays: 2, minVolume24hUsd: 50_000, holdDays: 30, survivalFilter: true, survivalThreshold: 0.9 });
    expect(f.baseline).toBeDefined();
    expect(f.split?.splitT).toBe(g.split.splitT);
    const sw = await precomputedSweep({ entryAgeDays: 2, minVolume24hUsd: 50_000 }, { tpPct: [], slPct: [], holdDays: [7, 14], exits: ["none", "tp50_sl20"] });
    expect(sw.results).toHaveLength(4);
  });

  it("maps the legacy result.dataVersion (backtest universe hash) to universeVersion on load", async () => {
    const g = await getGrid();
    for (const r of Object.values(g.runs)) {
      expect(r.result.universeVersion).toMatch(/^[0-9a-f]{64}$/);
      expect("dataVersion" in r.result).toBe(false);
      // The universe hash is not the snapshot's dataVersion (different pool sets).
      expect(r.result.universeVersion).not.toBe(g.dataVersion);
    }
    const legacy = { dataVersion: "abc" } as unknown as BacktestResult;
    expect(normalizeResult(legacy)).toEqual({ universeVersion: "abc" });
  });
});
