import { describe, expect, it } from "vitest";
import {
  DEX_FAMILIES,
  IMPACT_CALIBRATION,
  calibratedCost,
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
