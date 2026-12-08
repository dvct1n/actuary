import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { IMPACT_CALIBRATION, LEARNED_DEPTH_CALIBRATION, depthFeatures, hash32, tokenVenues, type TokenPoolInput } from "../../core";
import {
  DAILY_MARKERS,
  DAILY_REQUEST_BUDGET,
  DAILY_SIZES_USD,
  MODEL_KEYS,
  aggregateDay,
  bandAround,
  deffDrift,
  frozenModels,
  metricOf,
  panelSizes,
  plannedRequests,
  pooledMetrics,
  predictAll,
  renderDailyMarkdown,
  replaceBetweenMarkers,
  splitHeldOut,
  validatePanel,
  type DailyObs,
  type DailyPanel,
  type DailyRecord,
  type Predictions,
} from "../daily";
import { FIT_CAL_SOURCES, contamination, fitCalIndex, type FitCalPools } from "../fitcal";

const ROOT = process.cwd();
const panel = JSON.parse(readFileSync(path.join(ROOT, "data/benchmarks/daily-panel.json"), "utf8")) as DailyPanel;
const SOL = "So11111111111111111111111111111111111111112";
const fitcal = JSON.parse(readFileSync(path.join(ROOT, "data/benchmarks/fitcal-pools.json"), "utf8")) as FitCalPools;
const readBench = <T,>(f: string) => JSON.parse(readFileSync(path.join(ROOT, "data/benchmarks", f), "utf8")) as T;

function records(): DailyRecord[] {
  const dir = path.join(ROOT, "data/benchmarks/daily");
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f));
  } catch {
    /* none yet */
  }
  const rs = files.map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")) as DailyRecord);
  // `npm run bench:daily` runs these tests against the staged (not yet committed) record and METHODOLOGY.
  if (process.env.DAILY_STAGED_RECORD) rs.push(JSON.parse(readFileSync(process.env.DAILY_STAGED_RECORD, "utf8")) as DailyRecord);
  return rs;
}

const pred = (p: number, band: [number, number] = [0, 100]) => ({ pred: p, band });
const preds = (p: number, band?: [number, number]): Predictions => ({ singlePool: pred(p, band), tokenWide: pred(p, band), learnedDepth: pred(p, band), gated: pred(p, band), gatedModel: "tokenWide" });

describe("daily panel", () => {
  it("is valid, fixed and within the Jupiter request budget", () => {
    expect(validatePanel(panel)).toEqual([]);
    expect(panel.entries.length).toBeGreaterThanOrEqual(100);
    expect(panel.plannedRequests).toBeLessThanOrEqual(DAILY_REQUEST_BUDGET);
  });
  it("holds only test-split tokens (the token benchmarks' hash), no reserves or prices", () => {
    for (const e of panel.entries) {
      expect(hash32(`tok:${e.mint}`) % 100).toBeGreaterThanOrEqual(70);
      const keys = ["buySizesUsd", "class", "family", "heldOut", "inputMint", "mint", "origin", "pools", "sellSizesUsd", "symbol", ...(e.heldOut === "in-sample" ? ["inSampleVia"] : [])];
      expect(Object.keys(e).sort()).toEqual(keys.sort());
    }
    expect(panel.entries.filter((e) => e.origin === "depth-test").length).toBeGreaterThanOrEqual(90);
  });
  it("clean held-out tokens have no pool in any model's fit / calibration set; the in-sample control tokens do", () => {
    expect(panel.fitCalVersion).toBe(fitcal.version);
    const idx = fitCalIndex(fitcal);
    const clean = panel.entries.filter((e) => e.heldOut === "clean");
    expect(clean.length).toBeGreaterThanOrEqual(50);
    for (const e of clean) {
      expect(e.pools.length).toBeGreaterThan(0);
      expect(contamination(e.pools, idx).hits).toEqual([]);
      for (const p of e.pools) for (const s of FIT_CAL_SOURCES) expect(fitcal.sources[s].pools).not.toContain(p);
    }
    for (const e of panel.entries.filter((x) => x.heldOut === "in-sample")) {
      const c = contamination(e.pools, idx);
      expect(c.clean).toBe(false);
      expect(e.inSampleVia).toEqual([...new Set(c.hits.flatMap((h) => h.sources))].sort());
    }
  });
});

describe("fit / calibration pool list", () => {
  it("holds exactly the single-pool model's train-fit / train-cal pools and the token-wide fit tokens' venues", () => {
    const r2 = readBench<{ calibration: { version: string }; pools: Array<{ address: string; split: string }> }>("jupiter-2026-12-07-run2.json");
    expect(r2.calibration.version).toBe(IMPACT_CALIBRATION.version);
    const train = new Set(r2.pools.filter((p) => p.split.startsWith("train")).map((p) => p.address));
    expect(new Set(fitcal.sources.singlePool.pools)).toEqual(train);
    const tok = readBench<{ tokens: Array<{ split: string; venueList: Array<{ address: string }> }> }>("jupiter-token-2026-12-07.json");
    expect(new Set(fitcal.sources.tokenWide.pools)).toEqual(new Set(tok.tokens.filter((t) => t.split !== "test").flatMap((t) => t.venueList.map((v) => v.address))));
    expect(fitcal.sources.learnedDepth.pools.length).toBeGreaterThan(100);
  });
  it("contamination flags any shared pool and names the models", () => {
    const idx = fitCalIndex({ ...fitcal, sources: { singlePool: { description: "", pools: ["A", "B"] }, tokenWide: { description: "", pools: ["B"] }, learnedDepth: { description: "", pools: [] } } });
    expect(contamination(["X", "Y"], idx).clean).toBe(true);
    expect(contamination(["X", "B", "B"], idx).hits).toEqual([{ pool: "B", sources: ["singlePool", "tokenWide"] }]);
  });
  it("covers every family x class cell it was built from, both classes, both sides and every size", () => {
    expect(new Set(panel.entries.map((e) => e.class))).toEqual(new Set(["liquid", "long-tail"]));
    expect(new Set(panel.entries.map((e) => e.family)).size).toBeGreaterThanOrEqual(5);
    for (const s of DAILY_SIZES_USD) {
      expect(panel.entries.some((e) => e.buySizesUsd.includes(s))).toBe(true);
      expect(panel.entries.some((e) => e.sellSizesUsd.includes(s))).toBe(true);
    }
  });
});

describe("held-out benchmark tables", () => {
  it.each(["jupiter-depth-2026-12-07.json", "jupiter-token-2026-12-07.json"])("%s: clean + in-sample tables partition the test tokens", (f) => {
    type T = { heldOut: Array<{ group: string; n: number; tokens: number }>; heldOutClean: { tokens: number; observations: number; table: T["heldOut"] }; heldOutInSample: { tokens: number; observations: number; table: T["heldOut"] } };
    const b = readBench<T>(f);
    const all = b.heldOut.find((g) => g.group === "all")!;
    expect(b.heldOutClean.observations + b.heldOutInSample.observations).toBe(all.n);
    expect(b.heldOutClean.tokens + b.heldOutInSample.tokens).toBe(all.tokens);
    expect(b.heldOutClean.table.find((g) => g.group === "all")!.n).toBe(b.heldOutClean.observations);
  });
});

describe("panelSizes / plannedRequests", () => {
  it("quotes buys up to half the reserve and sells at every other size", () => {
    const big = panelSizes("mintA", 5e6);
    expect(big.buySizesUsd).toEqual([100, 1000, 10_000, 100_000]);
    expect(big.sellSizesUsd.length).toBe(2);
    expect(big.sellSizesUsd.every((s) => big.buySizesUsd.includes(s))).toBe(true);
    expect(panelSizes("mintA", 30_000).buySizesUsd).toEqual([100, 1000, 10_000]);
    expect(panelSizes("mintA", 150).buySizesUsd).toEqual([]);
    expect(plannedRequests([big])).toBe(1 + 2 + 4 + 2);
  });
  it("flags a broken panel", () => {
    const bad: DailyPanel = { ...panel, entries: [panel.entries[0], panel.entries[0]], plannedRequests: 3 };
    expect(validatePanel(bad).join(" ")).toMatch(/duplicate mint/);
    expect(validatePanel(bad).join(" ")).toMatch(/plannedRequests/);
  });
});

describe("metrics", () => {
  it("metricOf: error, log ratio, within 2x and band coverage", () => {
    const m = metricOf([
      { meas: 1, p: pred(1, [0.5, 2]) },
      { meas: 2, p: pred(1, [0.5, 1.5]) },
      { meas: 0.5, p: pred(1, [0.6, 2]) },
    ]);
    expect(m.n).toBe(3);
    expect(m.medAbsErrPp).toBeCloseTo(0.5, 6);
    expect(m.bandCoverage).toBeCloseTo(1 / 3, 3);
    expect(m.within2x).toBeCloseTo(1, 6);
    expect(metricOf([]).n).toBe(0);
  });
  it("bandAround contains the prediction and stays in [0, 100]", () => {
    const b = bandAround(1, [-2, 2]);
    expect(b[0]).toBeLessThanOrEqual(1);
    expect(b[1]).toBeGreaterThanOrEqual(1);
    expect(bandAround(99, [-1, 3])[1]).toBe(100);
  });
  it("aggregateDay groups by class, family, size and side", () => {
    const obs: DailyObs[] = [
      { mint: "a", family: "clmm", class: "liquid", side: "buy", sizeUsd: 100, measPct: 0.1, preds: preds(0.1), clean: true },
      { mint: "a", family: "clmm", class: "liquid", side: "sell", sizeUsd: 100_000, measPct: 2, preds: preds(1), clean: true },
      { mint: "b", family: "cpmm", class: "long-tail", side: "buy", sizeUsd: 10_000, measPct: 5, preds: preds(5), clean: false },
    ];
    const g = aggregateDay(obs);
    const by = (n: string) => g.find((x) => x.group === n)!;
    expect(by("all").n).toBe(3);
    expect(by("all").tokens).toBe(2);
    expect(by("liquid").n).toBe(2);
    expect(by("family:cpmm").n).toBe(1);
    expect(by("size:$100k").n).toBe(1);
    expect(by("sells").n).toBe(1);
    expect(by("liquid $100k").models.gated.medAbsErrPp).toBeCloseTo(1, 6);
    for (const k of MODEL_KEYS) expect(by("all").models[k].n).toBe(3);
    const h = splitHeldOut(obs);
    expect(h.metrics[0].group).toBe("all");
    expect(h.metrics[0].n).toBe(2);
    expect(h.cleanTokens).toBe(1);
    expect(h.metricsInSample[0].n).toBe(1);
    expect(h.inSampleTokens).toBe(1);
    expect(splitHeldOut([]).metrics[0]).toMatchObject({ group: "all", n: 0 });
  });
  it("deffDrift: per-token log ratio vs day 1, tokens missing on either day skipped", () => {
    const d = deffDrift(new Map([["a", 200], ["b", 100], ["c", 50]]), new Map([["a", 100], ["b", 100]]));
    expect(d.tokens).toBe(2);
    expect(d.medianAbsLogRatio).toBeCloseTo(Math.log(2) / 2, 3);
    expect(deffDrift(new Map(), new Map()).tokens).toBe(0);
  });
});

describe("frozen-model predictions", () => {
  const pools = (reserve: number): TokenPoolInput[] => [
    { address: "P1", dex: "raydium-clmm", reserveUsd: reserve, volume24hUsd: reserve, baseMint: "TOK", quoteMint: SOL },
    { address: "P2", dex: "raydium", reserveUsd: reserve / 4, volume24hUsd: reserve / 10, baseMint: "TOK", quoteMint: SOL },
  ];
  const m = frozenModels(panel.singlePoolBand.impact);
  const run = (reserve: number) => {
    const f = depthFeatures(pools(reserve), "TOK", SOL, IMPACT_CALIBRATION, LEARNED_DEPTH_CALIBRATION.rules, 1_765_000_000)!;
    const tw = tokenVenues(pools(reserve), "TOK", SOL, IMPACT_CALIBRATION, { ...LEARNED_DEPTH_CALIBRATION.rules }).venues;
    return predictAll(f, tw, "buy", 10_000, 1, m);
  };
  it("gates like the Risk Card: learned depth for liquid tokens, token-wide otherwise", () => {
    const liquid = run(5e6);
    expect(liquid.gatedModel).toBe("learnedDepth");
    expect(liquid.gated).toEqual(liquid.learnedDepth);
    const thin = run(1e5);
    expect(thin.gatedModel).toBe("tokenWide");
    expect(thin.gated).toEqual(thin.tokenWide);
  });
  it("predictions are increasing in size and inside their bands", () => {
    const f = depthFeatures(pools(2e5), "TOK", SOL, IMPACT_CALIBRATION, LEARNED_DEPTH_CALIBRATION.rules, 1_765_000_000)!;
    const tw = tokenVenues(pools(2e5), "TOK", SOL, IMPACT_CALIBRATION, { ...LEARNED_DEPTH_CALIBRATION.rules }).venues;
    const a = predictAll(f, tw, "sell", 1000, 1, m);
    const b = predictAll(f, tw, "sell", 100_000, 1, m);
    for (const k of MODEL_KEYS) {
      expect(b[k]!.pred).toBeGreaterThan(a[k]!.pred);
      expect(a[k]!.band[0]).toBeLessThanOrEqual(a[k]!.pred);
      expect(a[k]!.band[1]).toBeGreaterThanOrEqual(a[k]!.pred);
    }
  });
});

describe("report", () => {
  const rec = (date: string, n: number, err: number): DailyRecord =>
    ({
      date,
      panelVersion: "p",
      solUsd: 100,
      coverage: { tokensScored: 1, panelTokens: 1, scoredQuotes: n, plannedQuotes: n, pathologicalTokens: 0, gatedLearned: 0 },
      deff: { driftVsDay1: { tokens: 0, medianLogRatio: null, medianAbsLogRatio: null, p90AbsLogRatio: null, baselineDate: null } },
      metrics: aggregateDay(Array.from({ length: n }, (_, i) => ({ mint: `m${i}`, family: "clmm", class: "liquid", side: "buy", sizeUsd: 100, measPct: 1 + err, preds: preds(1), clean: true }) as DailyObs)),
    }) as unknown as DailyRecord;
  it("pools days with quote-count weights", () => {
    const p = pooledMetrics([rec("2026-12-08", 3, 1), rec("2026-12-09", 1, 3)]);
    const all = p.find((g) => g.group === "all")!;
    expect(all.n).toBe(4);
    expect(all.models.singlePool.medAbsErrPp).toBeCloseTo((3 * 1 + 1 * 3) / 4, 6);
  });
  it("renders one row per day and replaces only the text between the markers", () => {
    const md = renderDailyMarkdown([rec("2026-12-09", 2, 0), rec("2026-12-08", 2, 0)]);
    expect(md.indexOf("| 2026-12-08 |")).toBeLessThan(md.indexOf("| 2026-12-09 |"));
    const doc = `head\n${DAILY_MARKERS.start}\nold\n${DAILY_MARKERS.end}\ntail\n`;
    const out = replaceBetweenMarkers(doc, md);
    expect(out.startsWith("head\n")).toBe(true);
    expect(out.endsWith(`${DAILY_MARKERS.end}\ntail\n`)).toBe(true);
    expect(out).not.toContain("old");
    expect(replaceBetweenMarkers(out, md)).toBe(out);
    expect(() => replaceBetweenMarkers("no markers", md)).toThrow();
  });
});

describe("committed / staged daily records", () => {
  const rs = records();
  it("METHODOLOGY has the section and the markers", () => {
    const doc = readFileSync(process.env.DAILY_STAGED_DOC ?? path.join(ROOT, "docs/METHODOLOGY.md"), "utf8");
    expect(doc).toContain("## Out-of-sample over days");
    expect(doc.indexOf(DAILY_MARKERS.start)).toBeLessThan(doc.indexOf(DAILY_MARKERS.end));
    for (const r of rs) expect(doc).toContain(`| ${r.date} |`);
  });
  it.each(rs.map((r) => [r.date, r] as const))("%s: consistent aggregates, within budget", (_d, r) => {
    expect([panel.version, ...(panel.previousVersions ?? []).map((v) => v.version)]).toContain(r.panelVersion);
    // Held-out metrics are the clean tokens'; the in-sample control group is reported apart.
    expect(r.heldOutFilter.fitCalVersion).toBe(fitcal.version);
    expect(r.metricsInSample.find((g) => g.group === "all")!.n).toBe(r.heldOutFilter.inSampleQuotes);
    expect(r.coverage.tokensScored + r.heldOutFilter.inSampleTokensScored).toBeLessThanOrEqual(r.coverage.panelTokens);
    expect(r.jupiterRequests).toBeLessThanOrEqual(DAILY_REQUEST_BUDGET);
    const c = r.coverage;
    expect(c.scoredQuotes).toBeLessThanOrEqual(c.okQuotes);
    expect(c.okQuotes).toBeLessThanOrEqual(c.plannedQuotes);
    expect(c.okQuotes).toBeGreaterThanOrEqual(0.5 * c.plannedQuotes);
    expect(c.tokensScored + c.pathologicalTokens + c.noVenueTokens + c.noRouteTokens).toBeLessThanOrEqual(c.panelTokens);
    const all = r.metrics.find((g) => g.group === "all")!;
    expect(all.n).toBe(c.scoredQuotes);
    for (const k of MODEL_KEYS) {
      const m = all.models[k];
      if (k !== "tokenWide") expect(m.n).toBe(all.n);
      for (const v of [m.within2x, m.bandCoverage]) if (v !== null) expect(v >= 0 && v <= 1).toBe(true);
    }
    // Aggregates only: no per-token fields in the committed record.
    expect(JSON.stringify(r)).not.toMatch(/"mint"|reserveUsd|deffUsd"/);
  });
});
