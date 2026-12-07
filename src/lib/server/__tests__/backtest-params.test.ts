// #6: wrong types are 400s, and every snapped / defaulted / ignored sweep parameter is reported.
import { describe, expect, it } from "vitest";
import { ignoredTopLevel, parseBacktestBody, type SweepSpec } from "../backtest-live";
import { precomputedSweep, snap, snapSweep } from "../precomputed";

describe("parseBacktestBody", () => {
  it("rejects wrong types instead of defaulting them", () => {
    for (const body of [
      { holdDays: "seven" },
      { holdDays: "7" },
      { survivalFilter: "true" },
      { survivalFilter: 1 },
      { entryAgeDays: [2] },
      { sweep: [] },
      { sweep: { holdDays: 7 } },
      { sweep: { holdDays: [7, "14"] } },
      { sweep: { exits: [1] } },
      { sweep: { foo: [1] } },
    ]) {
      expect("error" in parseBacktestBody(body as Record<string, unknown>), JSON.stringify(body)).toBe(true);
    }
  });
  it("rejects out-of-range numbers", () => {
    for (const body of [{ holdDays: 0 }, { holdDays: -3 }, { survivalThreshold: 1.5 }, { positionFrac: 2 }, { slPct: 150 }, { sweep: { holdDays: [0] } }]) {
      expect("error" in parseBacktestBody(body), JSON.stringify(body)).toBe(true);
    }
  });
  it("accepts the page's body and reports unknown keys", () => {
    const r = parseBacktestBody({ minVolume24hUsd: 50000, entryAgeDays: 2, holdDays: 30, tpPct: 0, slPct: 0, survivalFilter: false, survivalThreshold: 0.9, extra: 1 });
    expect("error" in r).toBe(false);
    if (!("error" in r)) {
      expect(r.ui).toMatchObject({ holdDays: 30, survivalFilter: false });
      expect(r.unknownKeys).toEqual(["extra"]);
      expect(r.sweep).toBeNull();
    }
  });
});

describe("precomputed sweep adjustments", () => {
  const used = snap({ entryAgeDays: 2, minVolume24hUsd: 50_000, holdDays: 30, tpPct: 0, slPct: 0 }).used;
  it("the page's default 18-combination tp/sl/hold sweep reports every snap and the collapse", () => {
    const s = snapSweep(used, { tpPct: [30, 50, 100], slPct: [10, 20, 30], holdDays: [7, 14], exits: [] });
    expect(s.exits.length * s.holds.length).toBeLessThan(18);
    expect(s.adjusted).toContain(`sweep: 18 requested combinations map to ${s.exits.length * s.holds.length} distinct grid runs`);
    expect(s.adjusted.some((a) => a.startsWith("sweep tpPct/slPct 30/10 -> "))).toBe(true);
  });
  it("hold days snapped and collapsed, unknown exit ids, fallback", () => {
    const s = snapSweep(used, { tpPct: [], slPct: [], holdDays: [7, 8, 100], exits: ["none", "bogus"] });
    expect(s.holds).toEqual([7, 30]);
    expect(s.adjusted).toEqual(expect.arrayContaining(["sweep.holdDays 8 -> 7", "sweep.holdDays 100 -> 30", expect.stringMatching(/^sweep.exits "bogus" ignored/)]));
    expect(s.adjusted).toContain("sweep: 6 requested combinations map to 2 distinct grid runs");
    const f = snapSweep(used, { tpPct: [], slPct: [], holdDays: [], exits: ["bogus"] });
    expect(f.exits.map((e) => e.id)).toEqual(["none"]);
    expect(f.adjusted).toContain("sweep: no valid exit rule, using none");
  });
  it("an exact grid sweep has no adjustments", async () => {
    const r = await precomputedSweep({ entryAgeDays: 2, minVolume24hUsd: 50_000, holdDays: 30, tpPct: 0, slPct: 0 }, { tpPct: [], slPct: [], holdDays: [7, 14], exits: ["none", "tp50_sl20"] });
    expect(r.results).toHaveLength(4);
    expect(r.snapped.adjusted).toEqual([]);
  });
});

describe("ignored top-level fields (interrogate-2 #3)", () => {
  const sw = (o: Partial<SweepSpec>): SweepSpec => ({ tpPct: [], slPct: [], holdDays: [], exits: [], ...o });
  it("holdDays overridden by sweep.holdDays is reported, and no 'holdDays not given -> 30 (default)' claim", () => {
    expect(ignoredTopLevel({ holdDays: 7 }, sw({ holdDays: [14] }), "precomputed")).toEqual(["holdDays 7 ignored (sweep.holdDays given)"]);
    expect(snap({}, sw({ holdDays: [14] })).adjusted.join("|")).not.toMatch(/holdDays not given/);
    expect(snap({}).adjusted.join("|")).toMatch(/holdDays not given -> 30 \(default\)/);
  });
  it("tpPct / slPct overridden by sweep exits are reported, without a misleading snap message", () => {
    expect(ignoredTopLevel({ tpPct: 50, slPct: 20 }, sw({ exits: ["none"] }), "precomputed")).toEqual([
      "tpPct 50 ignored (sweep.exits defines the exit rules)",
      "slPct 20 ignored (sweep.exits defines the exit rules)",
    ]);
    expect(ignoredTopLevel({ slPct: 20 }, sw({ tpPct: [50] }), "precomputed")).toEqual(["slPct 20 ignored (sweep.tpPct/slPct defines the exit rules)"]);
    expect(snap({ tpPct: 33, slPct: 12 }, sw({ exits: ["none"] })).adjusted.join("|")).not.toMatch(/tpPct\/slPct 33\/12/);
    // Live mode: each sweep list replaces only its own field.
    expect(ignoredTopLevel({ tpPct: 50, slPct: 20 }, sw({ tpPct: [30] }), "live")).toEqual(["tpPct 50 ignored (sweep.tpPct given)"]);
  });
  it("survivalThreshold without the survival filter is reported", () => {
    expect(ignoredTopLevel({ survivalFilter: false, survivalThreshold: 0.95 }, null, "precomputed")).toEqual(["survivalThreshold 0.95 ignored (survivalFilter is off)"]);
    expect(ignoredTopLevel({ survivalFilter: true, survivalThreshold: 0.95 }, null, "live")).toEqual([]);
  });
  it("nothing is reported when nothing is overridden", () => {
    expect(ignoredTopLevel({ holdDays: 7, tpPct: 50 }, sw({ slPct: [] }), "live")).toEqual([]);
    expect(ignoredTopLevel({ holdDays: 7, tpPct: 50, slPct: 20 }, null, "precomputed")).toEqual([]);
  });
});
