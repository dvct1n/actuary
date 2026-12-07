import { describe, expect, it } from "vitest";
import {
  DEX_FAMILIES,
  IMPACT_CALIBRATION,
  PUMP_CURVE_DEFAULT,
  anchoredImpactPct,
  bandFor,
  calibratedCost,
  calibratedRoundTripCost,
  conformalQuantiles,
  conformalize,
  depthCheck,
  pickAnchor,
  pumpCurveImpact,
  shareKey,
  calibratedFeePct,
  calibratedMaxSizeForImpact,
  dexFamily,
  dexFamilyFromCoinGecko,
  evaluateImpactModel,
  fitImpactModel,
  fitPowerLaw,
  isTrainPool,
  maxSizeFromAnchor,
  powerLawImpact,
  quantile,
  spearman,
  swapCost,
  type BenchPoint,
  type ImpactCalibration,
} from "@/lib/core";

const fam = (a: number, b: number, feePct = 0.25) => ({
  buy: { a, b },
  sell: { a: a * 1.5, b },
  feePct,
  band: { impact: [-0.5, 0.7] as [number, number], allIn: [-0.3, 0.4] as [number, number] },
  nPools: 10,
  nPoints: 50,
});
const CAL: ImpactCalibration = {
  version: "test",
  fittedOn: "2026-01-01",
  epsPct: 0.02,
  bandLevel: 0.9,
  trainPools: 20,
  families: { clmm: fam(0.5, 0.8, 0.3) },
  global: fam(2, 1),
  feeByDex: { orca: 0.31 },
};

describe("dex families", () => {
  it("maps Jupiter labels and CoinGecko ids", () => {
    expect(dexFamily("Raydium")).toBe("cpmm");
    expect(dexFamily("Raydium CP")).toBe("cpmm");
    expect(dexFamily("Pump.fun Amm")).toBe("cpmm");
    expect(dexFamily("Raydium CLMM")).toBe("clmm");
    expect(dexFamily("Whirlpool")).toBe("clmm");
    expect(dexFamily("Meteora DLMM")).toBe("dlmm");
    expect(dexFamily("Meteora DAMM v2")).toBe("damm");
    expect(dexFamily("Pump.fun")).toBe("bonding");
    expect(dexFamily("something-new")).toBe("other");
    // CoinGecko "meteora" is DLMM, the Jupiter label "Meteora" is DAMM v1.
    expect(dexFamilyFromCoinGecko("meteora")).toBe("dlmm");
    expect(dexFamily("Meteora")).toBe("damm");
    expect(dexFamilyFromCoinGecko("orca")).toBe("clmm");
    expect(dexFamilyFromCoinGecko("pumpswap")).toBe("cpmm");
  });
  it("train/test split is deterministic and about 70/30", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `pool${i}x${(i * 7919) % 1000}`);
    const share = ids.filter(isTrainPool).length / ids.length;
    expect(share).toBeGreaterThan(0.65);
    expect(share).toBeLessThan(0.75);
    expect(isTrainPool("abc")).toBe(isTrainPool("abc"));
  });
});

describe("calibrated cost", () => {
  it("power law saturates like x*y=k and is 0 at size 0", () => {
    expect(powerLawImpact(0, { a: 2, b: 1 })).toBe(0);
    expect(powerLawImpact(Infinity, { a: 2, b: 1 })).toBe(1);
    // a=2, b=1 is constant product on reserve/2 without fee: X/(x+X) with x = R/2.
    expect(powerLawImpact(0.01, { a: 2, b: 1 })).toBeCloseTo(swapCost(100, 10_000, 0).priceImpactPct / 100, 12);
  });
  it("uses the family fit, the per-dex fee, and a band that contains the estimate", () => {
    const c = calibratedCost(1000, 1e6, "orca", CAL);
    expect(c.family).toBe("clmm");
    expect(c.familyFit).toBe(true);
    expect(c.feePct).toBe(0.31);
    expect(c.impactPct).toBeCloseTo(100 * (0.5 * 1e-3 ** 0.8) / (1 + 0.5 * 1e-3 ** 0.8), 10);
    expect(c.slippagePct).toBeCloseTo(100 * (1 - (1 - 0.0031) * (1 - c.impactPct / 100)), 10);
    expect(c.impactBandPct[0]).toBeLessThanOrEqual(c.impactPct);
    expect(c.impactBandPct[1]).toBeGreaterThanOrEqual(c.impactPct);
    expect(c.slippageBandPct[0]).toBeLessThanOrEqual(c.slippagePct);
    // Unknown family -> global fit; fee override wins.
    const g = calibratedCost(1000, 1e6, "raydium", CAL, { feePct: 1 });
    expect(g.familyFit).toBe(false);
    expect(g.feePct).toBe(1);
    expect(calibratedFeePct(CAL, "raydium")).toBe(0.25);
    // Sell uses the sell curve.
    expect(calibratedCost(1000, 1e6, "orca", CAL, { side: "sell" }).impactPct).toBeGreaterThan(c.impactPct);
    expect(calibratedCost(0, 1e6, "orca", CAL).slippagePct).toBe(0);
    expect(calibratedCost(10, 0, "orca", CAL).impactPct).toBe(100);
  });
  it("max size inverts the buy curve; the anchor scaling passes through the anchor", () => {
    const cap = calibratedMaxSizeForImpact(1e6, 2, "orca", CAL);
    expect(calibratedCost(cap, 1e6, "orca", CAL).impactPct).toBeCloseTo(2, 8);
    expect(calibratedMaxSizeForImpact(0, 2, "orca", CAL)).toBe(0);
    expect(maxSizeFromAnchor(1000, 2, 2, 0.8)).toBeCloseTo(1000, 8);
    // Doubling with b = 1 in u-space: u(2%) / u(1%) = (0.02/0.98)/(0.01/0.99).
    expect(maxSizeFromAnchor(1000, 1, 2, 1)).toBeCloseTo(1000 * (0.02 / 0.98) / (0.01 / 0.99), 6);
    expect(maxSizeFromAnchor(1000, 0, 2, 1)).toBeNaN();
  });
  it("the shipped calibration is monotone in size with bands around the estimate", () => {
    for (const dex of ["raydium", "orca", "raydium-clmm", "meteora", "meteora-damm-v2", "pumpswap", "pump-fun", "unknown"]) {
      let prev = -1;
      for (const s of [10, 100, 1e3, 1e4, 1e5]) {
        const c = calibratedCost(s, 1e6, dex, IMPACT_CALIBRATION);
        expect(c.impactPct).toBeGreaterThan(prev);
        expect(c.impactBandPct[0]).toBeLessThanOrEqual(c.impactPct + 1e-12);
        expect(c.impactBandPct[1]).toBeGreaterThanOrEqual(c.impactPct - 1e-12);
        prev = c.impactPct;
      }
    }
    for (const f of Object.keys(IMPACT_CALIBRATION.families)) expect(DEX_FAMILIES).toContain(f);
  });

  it("large sizes: monotone and <= 100% up to $10M, both sides, every depth model", () => {
    for (const dex of ["raydium", "orca", "raydium-clmm", "meteora", "meteora-damm-v2", "pumpswap", "pump-fun", "byreal", "unknown"]) {
      for (const side of ["buy", "sell"] as const) {
        for (const opts of [{}, { volume24hUsd: 1 }, { volume24hUsd: 1e9 }, { tokenPriceUsd: 1e-4 }, { anchor: { sizeUsd: 1e4, impactPct: 1 } }, { feePct: 2 }]) {
          let prev = -1;
          for (const s of [10, 1e3, 1e5, 1e6, 3e6, 1e7]) {
            const c = calibratedCost(s, 2e6, dex, IMPACT_CALIBRATION, { side, ...opts });
            expect(c.impactPct).toBeGreaterThanOrEqual(prev);
            expect(c.impactPct).toBeLessThanOrEqual(100);
            expect(c.slippagePct).toBeLessThanOrEqual(100);
            expect(c.impactBandPct[1]).toBeLessThanOrEqual(100);
            prev = c.impactPct;
          }
        }
      }
    }
  });
});

describe("fitting and evaluation", () => {
  it("recovers a known power law", () => {
    const pts: Array<[number, number]> = [];
    for (const s of [1e-5, 1e-4, 1e-3, 3e-3, 1e-2, 3e-2]) pts.push([s, powerLawImpact(s, { a: 0.7, b: 0.85 }) * 100]);
    const f = fitPowerLaw(pts);
    expect(f.b).toBeCloseTo(0.85, 1);
    expect(f.a).toBeGreaterThan(0.5);
    expect(f.a).toBeLessThan(1);
  });
  it("quantile and spearman", () => {
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1, 12);
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 12);
    expect(spearman([1, 2], [1, 2])).toBeNaN();
  });
  it("fit + evaluate on synthetic points: the calibrated model beats constant product when depth differs", () => {
    const pts: BenchPoint[] = [];
    for (let k = 0; k < 30; k++) {
      const reserve = 1e5 * (1 + k);
      for (const size of [10, 100, 1000, 10_000]) {
        const s = size / reserve;
        const imp = powerLawImpact(s, { a: 0.4, b: 0.9 }) * 100 * (1 + 0.1 * Math.sin(k));
        const fee = 0.3;
        pts.push({ pool: `p${k}`, dex: "orca", label: "Whirlpool", family: "clmm", reserveUsd: reserve, sizeUsd: size, side: "buy", route: "direct", impactPct: imp, allInPct: (1 - (1 - fee / 100) * (1 - imp / 100)) * 100, feeEstPct: fee, jupImpactPct: imp, hops: 1 });
      }
    }
    const cal = fitImpactModel(pts, { fittedOn: "t", trainPools: 30 });
    expect(cal.families.clmm).toBeDefined();
    expect(cal.feeByDex.orca).toBeCloseTo(0.3, 6);
    const ev = evaluateImpactModel(pts, cal, (s, r) => swapCost(s, r, 0.25));
    const all = ev.impact.find((r) => r.group === "all")!;
    expect(all.new.medAbsLogRatio).toBeLessThan(all.old.medAbsLogRatio);
    expect(all.bandCoverage).toBeGreaterThan(0.8);
    expect(ev.jupiterImpactField.direct.n).toBe(pts.length);
  });
});

describe("model extensions (bonding curve, pool anchor, measured fee, conformal bands, round trip, depth check)", () => {
  it("pump.fun curve: constant product on the virtual depth, 100% past the real reserve", () => {
    // reserve $70k at price $0.0001 -> depth = 70,000 + 279.9e6 * 1e-4 = $97,990; buy $1,000 at 1.25%: X' = 987.5
    const imp = pumpCurveImpact(1_000, 70_000, 1e-4);
    expect(imp).toBeCloseTo((987.5 / (97_990 + 987.5)) * 100, 9);
    expect(pumpCurveImpact(0, 70_000, 1e-4)).toBe(0);
    expect(pumpCurveImpact(100, 70_000, 0)).toBeNaN();
    // A buy worth more than the real token reserve cannot fill.
    expect(pumpCurveImpact(1e7, 70_000, 1e-4)).toBe(100);
    // calibratedCost uses it for pump-fun with a token price and the protocol fee.
    const c = calibratedCost(1_000, 70_000, "pump-fun", { ...CAL, pumpCurve: PUMP_CURVE_DEFAULT }, { tokenPriceUsd: 1e-4 });
    expect(c.depthModel).toBe("pump-curve");
    expect(c.impactPct).toBeCloseTo(imp, 12);
    expect(c.feePct).toBe(1.25);
    expect(calibratedCost(1_000, 70_000, "pump-fun", CAL, { tokenPriceUsd: 1e-4 }).depthModel).toBe("family-curve");
  });

  it("pool anchor: passes through the anchor, monotone, below 100%; ignored at noise-level impact", () => {
    const a = { sizeUsd: 1_000, impactPct: 0.5 };
    expect(anchoredImpactPct(1_000, a, 0.9)).toBeCloseTo(0.5, 12);
    const xs = [10, 100, 1e4, 1e6, 1e9].map((s) => anchoredImpactPct(s, a, 0.9));
    for (let i = 1; i < xs.length; i++) expect(xs[i]).toBeGreaterThan(xs[i - 1]);
    expect(xs[xs.length - 1]).toBeLessThanOrEqual(100);
    expect(anchoredImpactPct(100, { sizeUsd: 1_000, impactPct: 0 }, 1)).toBeNaN();
    const cal = { ...CAL, families: { clmm: { ...CAL.families.clmm!, anchoredBand: { impact: [-0.2, 0.3] as [number, number], n: 40 } } } };
    const c = calibratedCost(5_000, 1e6, "orca", cal, { anchor: a });
    expect(c.depthModel).toBe("pool-anchored");
    expect(c.impactPct).toBeCloseTo(anchoredImpactPct(5_000, a, 0.8), 12);
    expect(c.impactBandPct[0]).toBeLessThanOrEqual(c.impactPct);
    expect(c.impactBandPct[1]).toBeGreaterThanOrEqual(c.impactPct);
    expect(calibratedCost(5_000, 1e6, "orca", cal, { anchor: { sizeUsd: 1_000, impactPct: 0.001 } }).depthModel).toBe("family-curve");
  });

  it("measured fee: all-in band = impact band plus that fee", () => {
    const c = calibratedCost(10_000, 1e6, "orca", CAL, { feePct: 1 });
    expect(c.feeMeasured).toBe(true);
    const allIn = (i: number) => (1 - 0.99 * (1 - i / 100)) * 100;
    expect(c.slippageBandPct[0]).toBeCloseTo(allIn(c.impactBandPct[0]), 9);
    expect(c.slippageBandPct[1]).toBeCloseTo(allIn(c.impactBandPct[1]), 9);
  });

  it("split-conformal quantiles and the anchor choice", () => {
    const r = Array.from({ length: 99 }, (_, i) => i + 1); // 1..99
    // n = 99: floor(100 * 0.05) = 5th and ceil(100 * 0.95) = 95th order statistics
    expect(conformalQuantiles(r)).toEqual([5, 95]);
    expect(conformalQuantiles([3, 1, 2])).toEqual([1, 3]);
    const pts = [10, 100, 1_000, 10_000].map((s) => ({ sizeUsd: s, reserveUsd: 100_000, impactPct: s / 1000 }));
    expect(pickAnchor(pts)!.sizeUsd).toBe(1_000);
    expect(pickAnchor(pts.map((p) => ({ ...p, impactPct: 0 })))).toBeUndefined();
  });

  it("legacy '>= 1%' band serves the new upper buckets", () => {
    const band = { impact: [-1, 1] as [number, number], allIn: [-1, 1] as [number, number], byShare: { ge1pct: { impact: [-2, 2] as [number, number], allIn: [-2, 2] as [number, number], n: 30 } } };
    expect(shareKey(0.05)).toBe("1to10pct");
    expect(shareKey(0.5)).toBe("ge10pct");
    expect(bandFor(band, "1to10pct").impact).toEqual([-2, 2]);
    expect(bandFor(band, "ge10pct").impact).toEqual([-2, 2]);
    expect(bandFor(band, "lt0.1pct").impact).toEqual([-1, 1]);
  });

  it("conformalize sets bands from calibration residuals and pools thin cells", () => {
    const mk = (pool: string, s: number, factor: number): BenchPoint => {
      const imp = powerLawImpact(s, { a: 0.5, b: 0.8 }) * 100 * factor;
      return { pool, dex: "orca", label: "Whirlpool", family: "clmm", reserveUsd: 1e6, sizeUsd: s * 1e6, side: "buy", route: "direct", allInPct: imp + 0.3, impactPct: imp, feeEstPct: 0.3, jupImpactPct: NaN, hops: 1 };
    };
    const pts: BenchPoint[] = [];
    for (let i = 0; i < 40; i++) for (const s of [1e-4, 1e-3, 1e-2]) pts.push(mk(`p${i}`, s, 0.5 + (i % 10) / 10));
    const cal: ImpactCalibration = JSON.parse(JSON.stringify(CAL));
    conformalize(cal, pts, 30);
    const b = cal.families.clmm!.band;
    expect(b.n).toBe(120);
    // Measured / predicted ranges over 0.5..1.4: the band spans both sides of 0 in log space.
    expect(b.impact[0]).toBeLessThan(0);
    expect(b.impact[1]).toBeGreaterThan(0);
    expect(b.byShare!["ge10pct"]!.pooled).toBe("family");
    expect(cal.families.clmm!.anchoredBand!.n).toBeGreaterThan(0);
  });

  it("round trips: buy now and sell at the same mid later", () => {
    const rt = calibratedRoundTripCost(10_000, 1e6, "orca", CAL, { feePct: 0.3 });
    expect(rt.roundTripCostPct).toBeCloseTo((1 - (1 - rt.buy.slippagePct / 100) * (1 - rt.sell.slippagePct / 100)) * 100, 12);
    expect(rt.sell.sizeUsd).toBeCloseTo(10_000 * (1 - rt.buy.slippagePct / 100), 9);
    expect(calibratedRoundTripCost(0, 1e6, "orca", CAL).roundTripCostPct).toBe(0);
  });

  it("depth check from CoinGecko fields", () => {
    expect(depthCheck({ reserveUsd: 100_000, volume24hUsd: 50_000, fdvUsd: 5e6, chg24: 3 }).suspect).toBe(false);
    const d = depthCheck({ reserveUsd: 100_000, volume24hUsd: 50_000, fdvUsd: 10_000, chg24: 3 });
    expect(d.suspect).toBe(true);
    expect(d.reasons[0]).toMatch(/fully diluted/);
    expect(depthCheck({ reserveUsd: 100_000, volume24hUsd: 1, fdvUsd: null, chg24: -99 }).suspect).toBe(true);
    // Turnover + pump: full-range pools only.
    expect(depthCheck({ reserveUsd: 20_000, volume24hUsd: 800_000, dex: "pumpswap", chg24: 150 }).suspect).toBe(true);
    expect(depthCheck({ reserveUsd: 20_000, volume24hUsd: 800_000, dex: "orca", chg24: 150 }).suspect).toBe(false);
    expect(depthCheck({ reserveUsd: 20_000, volume24hUsd: 800_000, dex: "pumpswap", chg24: 50 }).suspect).toBe(false);
    // Idle pool holding about the whole FDV after a jump.
    expect(depthCheck({ reserveUsd: 770_000, volume24hUsd: 5_000, dex: "fluxbeam", fdvUsd: 780_000, chg24: 900 }).suspect).toBe(true);
    expect(depthCheck({ reserveUsd: 770_000, volume24hUsd: 5_000, dex: "fluxbeam", fdvUsd: 780_000, chg24: 2 }).suspect).toBe(false);
  });
});
