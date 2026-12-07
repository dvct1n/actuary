import { describe, expect, it } from "vitest";
import {
  DEPTH_FEATURES,
  IMPACT_CALIBRATION,
  LEARNED_DEPTH_CALIBRATION,
  SOL_MINT_ADDR,
  USDC_MINT_ADDR,
  calibratedCost,
  depthCurve,
  depthFeatures,
  effectiveDepthUsd,
  featureVector,
  fitDepthModel,
  learnedDepthApplies,
  learnedDepthCost,
  learnedDepthMaxSize,
  learnedImpactPct,
  relImpactPct,
  withFloor,
  type DepthFeature,
  type DepthModel,
  type DepthObs,
  type LearnedDepthCalibration,
  type TokenDepthFeatures,
  type TokenPoolInput,
} from "..";

const cal = IMPACT_CALIBRATION;
const ldc = LEARNED_DEPTH_CALIBRATION;
const TOK = "Tok1111111111111111111111111111111111111111";
const NOW = 1_796_600_000;
const rules = ldc.rules;

const pool = (address: string, dex: string, reserveUsd: number, extra: Partial<TokenPoolInput> = {}): TokenPoolInput => ({
  address,
  dex,
  reserveUsd,
  volume24hUsd: reserveUsd,
  baseMint: TOK,
  quoteMint: SOL_MINT_ADDR,
  fdvUsd: 50 * reserveUsd,
  chg24Pct: 5,
  activity: { volume1hUsd: reserveUsd / 24, buys24: 500, sells24: 400, buyers24: 100, sellers24: 90, createdAt: NOW - 100 * 86_400, chg1hPct: 1, baseListed: true, basePriceUsd: 0.01, basePriceNative: 0.0002 },
  ...extra,
});

const liquid = [pool("Orca1111111111111111111111111111111111111111", "orca", 3_000_000), pool("Dlmm1111111111111111111111111111111111111111", "meteora", 800_000, { quoteMint: USDC_MINT_ADDR }), pool("Rayd1111111111111111111111111111111111111111", "raydium", 400_000)];
const tail = [pool("Pump1111111111111111111111111111111111111111", "pumpswap", 60_000, { activity: undefined })];

describe("depthFeatures", () => {
  it("summarizes the pool list (deepest venue, reserve ratio, activity, listing, age)", () => {
    const f = depthFeatures(liquid, TOK, SOL_MINT_ADDR, cal, rules, NOW)!;
    expect(f.venues).toBe(3);
    expect(f.deepest.reserveUsd).toBe(3_000_000);
    expect(f.totalReserveUsd).toBe(4_200_000);
    expect(f.raw.logReserveRatio).toBeCloseTo(Math.log(4.2 / 3), 12);
    expect(f.raw.logVenues).toBeCloseTo(Math.log(3), 12);
    expect(f.raw.logTx24).toBeCloseTo(Math.log(1 + 3 * 900), 12);
    expect(f.raw.logAgeDays).toBeCloseTo(Math.log(101), 12);
    expect(f.raw.listed).toBe(1);
    expect(f.raw.famClmm).toBe(1);
    expect(f.raw.pegUsd).toBe(0);
    expect(f.raw.pegSol).toBe(0);
  });
  it("flags pegged prices and leaves missing activity as null (imputed later)", () => {
    const stable = depthFeatures([pool("S111", "orca", 2e6, { activity: { basePriceUsd: 1.001, basePriceNative: 0.016 } })], TOK, SOL_MINT_ADDR, cal, rules, NOW)!;
    expect(stable.raw.pegUsd).toBe(1);
    const lst = depthFeatures([pool("L111", "orca", 2e6, { activity: { basePriceUsd: 80, basePriceNative: 1.27 } })], TOK, SOL_MINT_ADDR, cal, rules, NOW)!;
    expect(lst.raw.pegSol).toBe(1);
    const none = depthFeatures(tail, TOK, SOL_MINT_ADDR, cal, rules, NOW)!;
    expect(none.raw.logTx24).toBeNull();
    expect(none.raw.listed).toBeNull();
    expect(featureVector(none, "buy", ldc.model).every(Number.isFinite)).toBe(true);
  });
  it("returns null without a venue", () => {
    expect(depthFeatures([pool("D111", "raydium", 200)], TOK, SOL_MINT_ADDR, cal, rules, NOW)).toBeNull();
    expect(depthFeatures([], TOK, SOL_MINT_ADDR, cal, rules, NOW)).toBeNull();
  });
});

/** A model with every coefficient zero: the effective depth is the deepest venue's reserve. */
function zeroModel(curve: DepthModel["curve"] = "family"): LearnedDepthCalibration {
  const p = ldc.model.features.length;
  return { ...ldc, model: { ...ldc.model, curve, coef: new Array(p).fill(0), slopeCoef: new Array(p).fill(0), intercept: 0, sizeSlope: 0, floorPct: undefined } };
}

describe("learned-depth impact", () => {
  const fl = depthFeatures(liquid, TOK, SOL_MINT_ADDR, cal, rules, NOW)!;
  const ft = depthFeatures(tail, TOK, SOL_MINT_ADDR, cal, rules, NOW)!;
  const sizes = [1, 10, 100, 1_000, 10_000, 100_000, 1e6, 1e7, 1e9];

  it("with zero coefficients it is the single-pool model on the deepest venue (turnover term included)", () => {
    for (const f of [fl, ft])
      for (const side of ["buy", "sell"] as const)
        for (const s of [100, 10_000, 100_000]) {
          const d = f.deepest;
          const single = calibratedCost(s, d.reserveUsd, d.dex, cal, { side, volume24hUsd: d.volume24hUsd }).impactPct;
          expect(learnedImpactPct(s, f, zeroModel(), cal, side)).toBeCloseTo(single, 9);
        }
  });

  it("is non-decreasing in size and at most 100%, buys and sells, shipped and extreme models", () => {
    const extreme: LearnedDepthCalibration = {
      ...ldc,
      model: { ...ldc.model, sizeSlope: 5, slopeCoef: ldc.model.features.map((_, j) => (j % 2 ? 3 : -3)), floorPct: 0.05 },
    };
    for (const c of [ldc, extreme, zeroModel("cp")])
      for (const f of [fl, ft])
        for (const side of ["buy", "sell"] as const) {
          let prev = 0;
          for (const s of sizes) {
            const x = learnedImpactPct(s, f, c, cal, side);
            expect(x).toBeGreaterThanOrEqual(prev - 1e-9);
            expect(x).toBeLessThanOrEqual(100);
            prev = x;
          }
        }
  });

  it("band contains the estimate; the cap is where impact reaches the threshold", () => {
    for (const f of [fl, ft])
      for (const s of [100, 1_000, 10_000, 100_000]) {
        const c = learnedDepthCost(s, f, ldc, cal);
        expect(c.impactBandPct[0]).toBeLessThanOrEqual(c.impactPct + 1e-12);
        expect(c.impactBandPct[1]).toBeGreaterThanOrEqual(c.impactPct - 1e-12);
        expect(c.depthUsd).toBeCloseTo(effectiveDepthUsd(s, f, ldc), 6);
        expect(c.depthMultiple).toBeCloseTo(c.depthUsd / f.deepest.reserveUsd, 12);
      }
    for (const f of [fl, ft]) {
      const cap = learnedDepthMaxSize(2, f, ldc, cal);
      expect(learnedImpactPct(cap, f, ldc, cal)).toBeCloseTo(2, 4);
    }
    expect(learnedDepthMaxSize(0, fl, ldc, cal)).toBe(0);
  });

  it("the gate: liquid tokens only", () => {
    expect(learnedDepthApplies(fl, ldc)).toBe(fl.totalReserveUsd >= (ldc.gate?.minTotalReserveUsd ?? 0));
    expect(learnedDepthApplies({ totalReserveUsd: 10 }, { gate: { minTotalReserveUsd: 1e6 } })).toBe(false);
    expect(learnedDepthApplies({ totalReserveUsd: 10 }, {})).toBe(true);
  });

  it("withFloor adds a monotone floor below 100%", () => {
    const m = { floorPct: 0.05, floorHalfUsd: 100 };
    expect(withFloor(0, 0, m)).toBe(0);
    expect(withFloor(0, 1e9, m)).toBeCloseTo(0.0005, 8);
    expect(withFloor(0.999, 1e9, m)).toBeLessThanOrEqual(1);
  });

  it("the shipped calibration is complete and finite", () => {
    expect(ldc.model.features.every((n) => (DEPTH_FEATURES as readonly string[]).includes(n))).toBe(true);
    for (const arr of [ldc.model.mean, ldc.model.sd, ldc.model.coef]) expect(arr).toHaveLength(ldc.model.features.length);
    expect([ldc.model.intercept, ldc.model.sizeSlope, ...ldc.model.coef].every(Number.isFinite)).toBe(true);
    expect(ldc.band.impact[0]).toBeLessThan(0);
    expect(ldc.band.impact[1]).toBeGreaterThan(0);
  });
});

describe("fitDepthModel", () => {
  // Synthetic data from a known model: ln(D / R) = 0.5 + 0.8 z1 - 0.4 z2 (z standardized), constant product.
  const features: DepthFeature[] = ["logReserveRatio", "logTurnover"];
  function synth(): DepthObs[] {
    const out: DepthObs[] = [];
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 300; i++) {
      const x = [rnd() * 2, rnd() * 4 - 2];
      const z = [(x[0] - 1) / Math.sqrt(1 / 3), x[1] / Math.sqrt(4 / 3)];
      const R = 1e5 * (1 + 10 * rnd());
      const D = R * Math.exp(0.5 + 0.8 * z[0] - 0.4 * z[1]);
      for (const S of [1_000, 10_000, 100_000]) {
        const u = (2 * S) / D;
        out.push({ x, sizeUsd: S, refUsd: 1, reserveUsd: R, curve: { a: 2, b: 1 }, measPct: relImpactPct(u / (1 + u), 2 / D / (1 + 2 / D)), weight: 1 });
      }
    }
    return out;
  }
  it("recovers a known depth model from noiseless impacts", () => {
    const obs = synth();
    const fit = fitDepthModel(obs, { features, lambda: 0, sizeSlope: "none", curve: "cp", iters: 3000 });
    // The fit standardizes with the sample's own mean / sd: compare predictions, not raw coefficients.
    const m: DepthModel = { ...fit, curve: "cp", impute: {} };
    let worst = 0;
    for (const o of obs) {
      const f = { deepest: { family: "cpmm", reserveUsd: o.reserveUsd }, raw: { logReserveRatio: o.x[0], logTurnover: o.x[1] } } as unknown as TokenDepthFeatures;
      const c = { ...ldc, model: m, logRatioRange: [-6, 8] as [number, number] };
      const pred = relImpactPct(learnedImpactPct(o.sizeUsd, f, c, cal) / 100, learnedImpactPct(o.refUsd, f, c, cal) / 100);
      worst = Math.max(worst, Math.abs(Math.log((pred + 0.02) / (o.measPct + 0.02))));
    }
    expect(worst).toBeLessThan(0.05);
    expect(fit.sizeSlope).toBe(0);
    expect(depthCurve({ family: "cpmm", reserveUsd: 1, volume24hUsd: 1 }, "buy", m, cal)).toEqual({ a: 2, b: 1 });
  });
  it("ridge shrinks the coefficients toward zero", () => {
    const obs = synth();
    const free = fitDepthModel(obs, { features, lambda: 0, sizeSlope: "none", curve: "cp", iters: 1500 });
    const tight = fitDepthModel(obs, { features, lambda: 10, sizeSlope: "none", curve: "cp", iters: 1500 });
    const norm = (c: number[]) => Math.hypot(...c);
    expect(norm(tight.coef)).toBeLessThan(norm(free.coef));
  });
});
