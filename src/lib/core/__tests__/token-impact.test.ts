import { describe, expect, it } from "vitest";
import {
  IMPACT_CALIBRATION,
  SOL_MINT_ADDR,
  USDC_MINT_ADDR,
  calibratedCost,
  optimalSplit,
  splitVenues,
  tokenVenues,
  tokenWideCost,
  tokenWideMaxSize,
  type SplitVenue,
  type TokenImpactCalibration,
  type TokenPoolInput,
} from "..";

const cal = IMPACT_CALIBRATION;
const cp: SplitVenue = { id: "a", reserveUsd: 100_000, curve: { a: 2, b: 1 }, feePct: 0.25 };
const clmm: SplitVenue = { id: "c", reserveUsd: 400_000, curve: { a: 0.34, b: 1.08 }, feePct: 0.05 };
const dlmm: SplitVenue = { id: "d", reserveUsd: 50_000, curve: { a: 0.9, b: 0.8 }, feePct: 0.15 };
const SIZES = [1, 10, 100, 1_000, 10_000, 50_000, 100_000, 1e6, 1e7];

describe("optimalSplit", () => {
  it("two identical pools behave as one pool with double depth", () => {
    for (const v of [cp, clmm, dlmm]) {
      for (const s of SIZES) {
        const two = optimalSplit(s, [{ ...v, id: "x" }, { ...v, id: "y" }]);
        const one = optimalSplit(s, [{ ...v, reserveUsd: 2 * v.reserveUsd }]);
        expect(two.impactPct).toBeCloseTo(one.impactPct, 6);
        expect(two.allInPct).toBeCloseTo(one.allInPct, 6);
        expect(two.alloc[0].sizeUsd).toBeCloseTo(s / 2, 4);
      }
    }
  });

  it("a single venue reproduces the single-pool calibrated model", () => {
    for (const dex of ["raydium", "orca", "meteora", "meteora-damm-v2", "pumpswap", "raydium-clmm"]) {
      for (const side of ["buy", "sell"] as const) {
        const venues = tokenVenues(
          [{ address: "P", dex, reserveUsd: 250_000, volume24hUsd: 400_000, baseMint: "T", quoteMint: SOL_MINT_ADDR }],
          "T",
          SOL_MINT_ADDR,
          cal,
        ).venues;
        for (const s of SIZES) {
          const old = calibratedCost(s, 250_000, dex, cal, { side, volume24hUsd: 400_000 });
          const r = optimalSplit(s, splitVenues(venues, cal, side));
          expect(r.impactPct).toBeCloseTo(old.impactPct, 6);
          expect(r.allInPct).toBeCloseTo(old.slippagePct, 6);
          expect(r.refCostPct).toBeCloseTo(old.feePct, 9);
        }
      }
    }
  });

  it("is monotone in size and stays within [0, 100]", () => {
    const venues = [cp, clmm, dlmm, { ...cp, id: "h", feePct: 1, hopPct: 0.25 }];
    let prev = { allIn: -1, impact: -1 };
    for (let lg = -1; lg <= 9; lg += 0.1) {
      const r = optimalSplit(10 ** lg, venues);
      expect(r.allInPct).toBeGreaterThanOrEqual(prev.allIn - 1e-9);
      expect(r.impactPct).toBeGreaterThanOrEqual(prev.impact - 1e-9);
      expect(r.impactPct).toBeLessThanOrEqual(100);
      expect(r.allInPct).toBeLessThanOrEqual(100);
      expect(r.impactPct).toBeGreaterThanOrEqual(0);
      expect(r.alloc.reduce((a, x) => a + x.sizeUsd, 0)).toBeCloseTo(10 ** lg, 6);
      prev = { allIn: r.allInPct, impact: r.impactPct };
    }
  });

  it("respects fees: a costly venue gets nothing until the cheap one's marginal cost reaches its fee", () => {
    const cheap = { ...cp, id: "cheap", feePct: 0.05 };
    const dear = { ...cp, id: "dear", feePct: 1 };
    const small = optimalSplit(100, [cheap, dear]);
    expect(small.alloc[1].sizeUsd).toBe(0);
    expect(small.refCostPct).toBeCloseTo(0.05, 9);
    const big = optimalSplit(50_000, [cheap, dear]);
    expect(big.alloc[1].sizeUsd).toBeGreaterThan(0);
    expect(big.alloc[0].sizeUsd).toBeGreaterThan(big.alloc[1].sizeUsd);
    // The hop is a cost like the fee.
    const hopped = optimalSplit(50_000, [cheap, { ...cheap, id: "hop", hopPct: 1 }]);
    expect(hopped.alloc[1].sizeUsd).toBeLessThan(hopped.alloc[0].sizeUsd);
    // More venues never cost more (the optimizer may leave a venue empty).
    for (const s of SIZES) expect(optimalSplit(s, [cheap, dear]).allInPct).toBeLessThanOrEqual(optimalSplit(s, [cheap]).allInPct + 1e-9);
  });

  it("equalizes marginal cost across the venues it uses (water-filling) and beats other splits", () => {
    const venues = [cp, clmm, dlmm];
    const s = 80_000;
    const r = optimalSplit(s, venues);
    const lossOf = (x: number[]) =>
      x.reduce((acc, xi, i) => {
        const v = venues[i];
        const u = v.curve.a * (xi / v.reserveUsd) ** v.curve.b;
        return acc + xi * (1 - (1 - v.feePct / 100) * (1 - u / (1 + u)));
      }, 0);
    const best = lossOf(r.alloc.map((a) => a.sizeUsd));
    expect(best / s).toBeCloseTo(r.allInPct / 100, 9);
    for (const x of [[s, 0, 0], [0, s, 0], [s / 3, s / 3, s / 3], [0.2 * s, 0.7 * s, 0.1 * s]]) expect(lossOf(x)).toBeGreaterThanOrEqual(best - 1e-6);
  });

  it("depth multiplier k equals scaling every reserve", () => {
    const venues = [cp, clmm, dlmm];
    for (const s of [100, 10_000, 1e6]) {
      const k = optimalSplit(s, venues, { depthMultiplier: 3 });
      const scaled = optimalSplit(s, venues.map((v) => ({ ...v, reserveUsd: 3 * v.reserveUsd })));
      expect(k.impactPct).toBeCloseTo(scaled.impactPct, 8);
      expect(optimalSplit(s, venues, { depthMultiplier: 3 }).impactPct).toBeLessThanOrEqual(optimalSplit(s, venues).impactPct);
    }
  });

  it("handles empty and zero inputs, and is deterministic", () => {
    expect(optimalSplit(100, []).impactPct).toBe(100);
    expect(optimalSplit(0, [cp]).impactPct).toBe(0);
    expect(optimalSplit(1234, [cp, clmm, dlmm])).toEqual(optimalSplit(1234, [cp, clmm, dlmm]));
    // Far beyond every venue (b > 1 curves saturate): still fills the order, impact near 100%.
    const huge = optimalSplit(1e12, [clmm]);
    expect(huge.impactPct).toBeGreaterThan(99);
    expect(huge.alloc[0].sizeUsd).toBeCloseTo(1e12, 0);
  });
});

describe("tokenVenues", () => {
  const T = "TOKEN";
  const pools: TokenPoolInput[] = [
    { address: "p1", dex: "orca", reserveUsd: 200_000, volume24hUsd: 1e5, baseMint: T, quoteMint: SOL_MINT_ADDR },
    { address: "p1", dex: "orca", reserveUsd: 200_000, volume24hUsd: 1e5, baseMint: T, quoteMint: SOL_MINT_ADDR },
    { address: "p2", dex: "raydium", reserveUsd: 50_000, volume24hUsd: 1e4, baseMint: T, quoteMint: USDC_MINT_ADDR },
    { address: "p3", dex: "meteora", reserveUsd: 500, volume24hUsd: 1e4, baseMint: T, quoteMint: SOL_MINT_ADDR },
    { address: "p4", dex: "pumpswap", reserveUsd: 80_000, volume24hUsd: 1e4, baseMint: "JUNK", quoteMint: T },
    { address: "p5", dex: "orca", reserveUsd: 30_000, volume24hUsd: 1e4, baseMint: T, quoteMint: "JUP" },
    { address: "p6", dex: "raydium", reserveUsd: 90_000, volume24hUsd: 1e4, baseMint: T, quoteMint: SOL_MINT_ADDR, fdvUsd: 10_000 },
    { address: "p7", dex: "raydium", reserveUsd: 90_000, volume24hUsd: 1e4, baseMint: "OTHER", quoteMint: SOL_MINT_ADDR },
  ];
  it("dedupes, drops dust, depth-check flags and junk pairings, and classifies hops", () => {
    const { venues, dropped } = tokenVenues(pools, T, SOL_MINT_ADDR, cal);
    expect(venues.map((v) => v.address)).toEqual(["p1", "p2", "p5"]);
    expect(venues.map((v) => v.hop)).toEqual(["none", "major", "other"]);
    expect(venues[1].hopPct).toBeGreaterThan(0);
    expect(dropped.map((d) => d.address).sort()).toEqual(["p3", "p4", "p6"]);
    expect(tokenVenues(pools, T, SOL_MINT_ADDR, cal, { otherQuote: "none" }).venues.map((v) => v.address)).toEqual(["p1", "p2"]);
    expect(tokenVenues(pools, T, SOL_MINT_ADDR, cal, { otherQuote: "all" }).venues.map((v) => v.address)).toEqual(["p1", "p4", "p2", "p5"]);
    // Paid in USDC, the USDC pool needs no hop and the SOL pool does.
    expect(tokenVenues(pools, T, USDC_MINT_ADDR, cal).venues.map((v) => v.hop)).toEqual(["major", "none", "other"]);
  });

  it("tokenWideCost: band around the estimate, split shares add up, fewer venues cost more", () => {
    const tcal: TokenImpactCalibration = {
      version: "t",
      fittedOn: "2026-12-07",
      depthMultiplier: 1,
      majorHopPct: 0.01,
      otherHopPct: 0.25,
      minReserveUsd: 1000,
      otherQuote: "base-only",
      epsPct: 0.02,
      bandLevel: 0.9,
      band: { impact: [-1, 0.5], n: 100 },
      trainTokens: 1,
      calTokens: 1,
    };
    const { venues } = tokenVenues(pools, T, SOL_MINT_ADDR, cal);
    const all = tokenWideCost(10_000, venues, cal, tcal)!;
    expect(all.venues).toBe(3);
    expect(all.impactBandPct[0]).toBeLessThanOrEqual(all.impactPct);
    expect(all.impactBandPct[1]).toBeGreaterThanOrEqual(all.impactPct);
    expect(all.split.reduce((a, x) => a + x.sharePct, 0)).toBeGreaterThan(99);
    const cap = tokenWideMaxSize(2, venues, cal, tcal);
    expect(tokenWideCost(cap, venues, cal, tcal)!.impactPct).toBeCloseTo(2, 4);
    expect(tokenWideMaxSize(2, venues, cal, { ...tcal, depthMultiplier: 2 })).toBeGreaterThan(cap);
    const one = tokenWideCost(10_000, venues.slice(0, 1), cal, tcal)!;
    expect(one.impactPct).toBeGreaterThan(all.impactPct);
    expect(tokenWideCost(10_000, [], cal, tcal)).toBeNull();
  });
});
