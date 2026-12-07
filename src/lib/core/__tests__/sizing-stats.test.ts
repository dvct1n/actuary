import { describe, expect, it } from "vitest";
import {
  allSizingBuckets,
  buildSizingTable,
  clusterMeanPValue,
  describeSizingBucket,
  empiricalKelly,
  empiricalLogGrowth,
  replicateSizing,
  shrinkSamples,
  sizingBucket,
} from "../sizing";
import { clusterBootstrapWeights, empiricalQuantile, multipleTests, percentileCI } from "../stats";
import { mulberry32 } from "../util";

const twoPoint = (p: number, b: number) => [
  { r: b, w: p },
  { r: -1, w: 1 - p },
];

describe("empiricalKelly", () => {
  it("matches the analytic Kelly on a two-point distribution", () => {
    expect(empiricalKelly(twoPoint(0.6, 1)).fullKelly).toBeCloseTo(0.2, 8);
    expect(empiricalKelly(twoPoint(0.5, 2)).fullKelly).toBeCloseTo(0.25, 8);
    expect(empiricalKelly(twoPoint(0.3, 4)).fullKelly).toBeCloseTo((0.3 * 4 - 0.7) / 4, 8);
  });

  it("agrees with unweighted repeated samples", () => {
    const xs = [...Array(6).fill({ r: 1 }), ...Array(4).fill({ r: -1 })];
    expect(empiricalKelly(xs).fullKelly).toBeCloseTo(0.2, 8);
  });

  it("gives 0 for zero or negative edge", () => {
    expect(empiricalKelly(twoPoint(0.5, 1)).fullKelly).toBe(0);
    expect(empiricalKelly(twoPoint(0.4, 1)).fraction).toBe(0);
    const r = empiricalKelly([{ r: -0.1 }, { r: 0.05 }]);
    expect(r.edge).toBeLessThan(0);
    expect(r.fraction).toBe(0);
    expect(r.expectedLogGrowth).toBe(0);
    expect(empiricalKelly([]).fraction).toBe(0);
  });

  it("applies the multiplier and cap, and the optimum maximises log growth", () => {
    const s = twoPoint(0.6, 1);
    const half = empiricalKelly(s, { multiplier: 0.5 });
    expect(half.fraction).toBeCloseTo(0.1, 8);
    expect(empiricalKelly(s, { multiplier: 0.5, cap: 0.05 }).fraction).toBe(0.05);
    const f = empiricalKelly(s).fullKelly;
    expect(empiricalLogGrowth(s, f)).toBeGreaterThan(empiricalLogGrowth(s, f + 0.02));
    expect(empiricalLogGrowth(s, f)).toBeGreaterThan(empiricalLogGrowth(s, f - 0.02));
  });

  it("stays inside the domain when every sample wins (no leverage)", () => {
    const r = empiricalKelly([{ r: 0.1 }, { r: 0.2 }]);
    expect(r.fullKelly).toBeLessThan(1);
    expect(r.fullKelly).toBeGreaterThan(0.99);
  });
});

describe("shrinkSamples", () => {
  it("weights the bucket n/(n+k) and the parent k/(n+k)", () => {
    const w = shrinkSamples([1, 1], [-1, -1, -1, -1], 2);
    const cell = w.filter((x) => x.r === 1).reduce((a, b) => a + (b.w ?? 0), 0);
    const parent = w.filter((x) => x.r === -1).reduce((a, b) => a + (b.w ?? 0), 0);
    expect(cell).toBeCloseTo(0.5, 12);
    expect(parent).toBeCloseTo(0.5, 12);
    expect(shrinkSamples([], [0.5], 10)).toEqual([{ r: 0.5, w: 1 }]);
  });
});

describe("buckets", () => {
  it("assigns keys from fixed edges", () => {
    expect(sizingBucket({ ageDays: 3, volume24hUsd: 500, p7d: 0.01 })).toBe("age<7d|vol<1k|p7d<2%");
    expect(sizingBucket({ ageDays: 7, volume24hUsd: 10_000, p7d: 0.1 })).toBe("age7-30d|vol10k-100k|p7d>=10%");
    expect(sizingBucket({ ageDays: 400, volume24hUsd: 1e6, p7d: NaN })).toBe("age>=90d|vol>=100k|p7d>=10%");
    expect(allSizingBuckets()).toHaveLength(48);
    expect(describeSizingBucket("age7-30d|vol1k-10k|p7d<2%")).toBe("7-30 days old, 24h volume $1k-10k, P(death 7d) under 2%");
  });
});

describe("edge test and replication", () => {
  it("cluster p-value is deterministic and separates clear cases", () => {
    const pos = Array.from({ length: 40 }, (_, i) => ({ r: 0.1 + (i % 3) * 0.01, cluster: `p${i}` }));
    const neg = pos.map((x) => ({ ...x, r: -x.r }));
    expect(clusterMeanPValue(pos, 200, 1)).toBeLessThan(0.01);
    expect(clusterMeanPValue(neg, 200, 1)).toBeGreaterThan(0.99);
    const mixed = Array.from({ length: 50 }, (_, i) => ({ r: i % 2 ? 0.3 : -0.28, cluster: `c${i % 10}` }));
    expect(clusterMeanPValue(mixed, 300, 7)).toBe(clusterMeanPValue(mixed, 300, 7));
    expect(clusterMeanPValue([], 10, 1)).toBe(1);
  });

  it("sizes only buckets whose edge passes in both windows", () => {
    const mk = (r: number, n: number, ageDays: number) =>
      Array.from({ length: n }, (_, i) => ({ ageDays, volume24hUsd: 5000, p7d: 0.01, r: r + (i % 5) * 0.01, died: false, cluster: `a${ageDays}-${i}` }));
    const meta = { version: "t", description: "t", horizonDays: 7, costSizeUsd: 25, k: 10, multiplier: 0.5, cap: 1, edgeTest: { alpha: 0.1, B: 300, seed: 3 } };
    // Bucket A (age 3): positive in both windows. Bucket B (age 20): positive in training only. Bucket C (age 50): negative.
    const train = buildSizingTable([...mk(0.2, 60, 3), ...mk(0.2, 60, 20), ...mk(-0.2, 60, 50)], meta);
    const test = buildSizingTable([...mk(0.2, 60, 3), ...mk(-0.2, 60, 20), ...mk(-0.2, 60, 50)], meta);
    const t = replicateSizing(train, test, { version: "v", description: "d", alpha: 0.1, trainToIso: "x", testFromIso: "x", testToIso: "y" });
    expect(t.bucketsCarried).toBe(2);
    expect(t.alphaTest).toBeCloseTo(0.05, 12);
    const a = t.buckets["age<7d|vol1k-10k|p7d<2%"];
    expect(a.status).toBe("replicated");
    expect(a.fraction).toBeGreaterThan(0);
    expect(a.fraction).toBe(Math.min(a.train.fraction, a.test.fraction));
    expect(t.buckets["age7-30d|vol1k-10k|p7d<2%"]).toMatchObject({ status: "not-replicated", fraction: 0 });
    expect(t.buckets["age30-90d|vol1k-10k|p7d<2%"]).toMatchObject({ status: "no-edge", fraction: 0 });
    expect(t.buckets["age>=90d|vol<1k|p7d<2%"]).toMatchObject({ status: "no-edge", fraction: 0 });
  });
});

describe("bootstrap", () => {
  it("is deterministic per seed and draws n clusters", () => {
    const a = clusterBootstrapWeights(50, 20, 42);
    const b = clusterBootstrapWeights(50, 20, 42);
    const c = clusterBootstrapWeights(50, 20, 43);
    expect(a.map((w) => Array.from(w))).toEqual(b.map((w) => Array.from(w)));
    expect(a.map((w) => Array.from(w))).not.toEqual(c.map((w) => Array.from(w)));
    for (const w of a) expect(w.reduce((s, x) => s + x, 0)).toBe(50);
  });

  it("percentile interval and quantile", () => {
    const xs = Array.from({ length: 101 }, (_, i) => i);
    expect(empiricalQuantile(xs, 0.5)).toBe(50);
    const [lo, hi] = percentileCI(xs, 0.9);
    expect(lo).toBeCloseTo(5, 9);
    expect(hi).toBeCloseTo(95, 9);
  });
});

describe("multipleTests", () => {
  // Simulated per-cluster contributions for S settings; d = mean over clusters, bootstrap by clusters.
  function simulate(effects: number[], n: number, B: number, seed: number) {
    const rng = mulberry32(seed);
    const x = Array.from({ length: n }, () => {
      const common = rng() - 0.5;
      return effects.map((e) => e + common + (rng() - 0.5));
    });
    const mean = (w: Int32Array | null, s: number) => {
      let a = 0;
      let m = 0;
      for (let i = 0; i < n; i++) {
        const k = w ? w[i] : 1;
        a += k * x[i][s];
        m += k;
      }
      return a / m;
    };
    const W = clusterBootstrapWeights(n, B, seed + 1);
    return { d: effects.map((_, s) => mean(null, s)), dStar: W.map((w) => effects.map((_, s) => mean(w, s))), nClusters: n };
  }

  it("rejects clear effects and not nulls, with RW p >= raw p", () => {
    const effects = [0.3, 0.25, 0, 0, -0.2, 0];
    const r = multipleTests(simulate(effects, 300, 500, 9));
    expect(r.whiteRcP).toBeLessThan(0.01);
    expect(r.hansenSpaP).toBeLessThan(0.01);
    expect(r.romanoWolfP[0]).toBeLessThan(0.05);
    expect(r.romanoWolfP[1]).toBeLessThan(0.05);
    expect(r.romanoWolfP[4]).toBeGreaterThan(0.5);
    for (let s = 0; s < effects.length; s++) expect(r.romanoWolfP[s] + 1e-12).toBeGreaterThanOrEqual(r.rawP[s]);
  });

  it("does not reject when every setting is null or negative", () => {
    const r = multipleTests(simulate([-0.1, -0.05, -0.2], 300, 500, 11));
    expect(r.whiteRcP).toBeGreaterThan(0.1);
    expect(r.hansenSpaP).toBeGreaterThan(0.1);
    expect(Math.min(...r.romanoWolfP)).toBeGreaterThan(0.1);
  });

  it("is deterministic for the same inputs", () => {
    const a = multipleTests(simulate([0.1, 0], 100, 200, 5));
    const b = multipleTests(simulate([0.1, 0], 100, 200, 5));
    expect(a).toEqual(b);
  });
});
