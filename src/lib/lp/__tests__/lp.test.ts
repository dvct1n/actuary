import { describe, expect, it } from "vitest";
import { impermanentLoss } from "../../core";
import { BREAK_EVEN_STEP_DAYS, FALLBACK_FEE_PCT, breakEvenDays, deathProbAt, defaultFeePct, expectedIL, isConcentrated, lpScenario, realizedDailyVol } from "../math";

describe("IL", () => {
  it("IL at r=4 is -20%, r=1 is 0", () => {
    expect(impermanentLoss(4)).toBeCloseTo(-0.2, 12);
    expect(impermanentLoss(1)).toBeCloseTo(0, 12);
  });
  it("expected IL is 0 at sigma 0 and ~ -s^2/8 for small s", () => {
    expect(expectedIL(0, 30)).toBe(0);
    const s = 0.05;
    expect(expectedIL(s, 1)).toBeCloseTo(-(s * s) / 8, 5);
  });
  it("expected IL grows in magnitude with sigma and horizon, stays within [-1,0]", () => {
    expect(expectedIL(0.1, 30)).toBeLessThan(expectedIL(0.05, 30));
    expect(expectedIL(0.1, 90)).toBeLessThan(expectedIL(0.1, 30));
    expect(expectedIL(0.5, 365)).toBeGreaterThan(-1);
  });
});

describe("vol", () => {
  it("constant growth has zero vol; alternating +-x log returns has known stdev", () => {
    expect(realizedDailyVol([1, 2, 4, 8])).toBe(0);
    const x = 0.1;
    const closes = [1];
    for (let i = 0; i < 100; i++) closes.push(closes[i] * Math.exp(i % 2 ? -x : x));
    expect(realizedDailyVol(closes)).toBeCloseTo(x, 2);
  });
});

describe("death horizon", () => {
  const p = { p1d: 0.01, p7d: 0.05, p30d: 0.2 };
  it("hits the model points exactly", () => {
    expect(deathProbAt(1, p)).toBeCloseTo(0.01, 9);
    expect(deathProbAt(7, p)).toBeCloseTo(0.05, 9);
    expect(deathProbAt(30, p)).toBeCloseTo(0.2, 9);
    expect(deathProbAt(0, p)).toBe(0);
  });
  it("is monotone and extrapolates beyond 30d", () => {
    expect(deathProbAt(90, p)).toBeGreaterThan(0.2);
    expect(deathProbAt(90, p)).toBeLessThan(1);
    expect(deathProbAt(20, p)).toBeGreaterThan(deathProbAt(10, p));
  });
});

describe("lpScenario", () => {
  const base = { positionUsd: 1000, tvlUsd: 999_000, dailyVolumeUsd: 500_000, feePct: 0.25, days: 10, pDeath: 0, recoveryFrac: 0 };
  it("fee share math: share 0.1%, daily fees = 500k*0.25%*0.001 = $1.25", () => {
    const r = lpScenario({ ...base, priceRatio: 1 });
    expect(r.feeShare).toBeCloseTo(0.001, 12);
    expect(r.feesUsd).toBeCloseTo(12.5, 9);
    expect(r.ilUsd).toBeCloseTo(0, 12);
    expect(r.evUsd).toBeCloseTo(12.5, 9);
    expect(r.feeAprPct).toBeCloseTo(((1.25 * 365) / 1000) * 100, 9);
  });
  it("IL at r=4 costs 20% of the position; death loss and fee haircut", () => {
    const r = lpScenario({ ...base, priceRatio: 4, pDeath: 0.5, recoveryFrac: 0.2 });
    expect(r.ilUsd).toBeCloseTo(0.5 * 1000 * -0.2, 9);
    expect(r.deathLossUsd).toBeCloseTo(0.5 * 1000 * 0.8, 9);
    expect(r.feesUsd).toBeCloseTo(12.5 * (1 - 0.25), 9);
    expect(r.evUsd).toBeCloseTo(r.feesUsd + r.ilUsd - r.deathLossUsd, 9);
  });
  it("sigma path with sigma 0 equals no-IL", () => {
    expect(lpScenario({ ...base, dailySigma: 0 }).ilUsd).toBe(0);
  });
  it("break-even: pure fees, no death, linear IL-free => found at first step; negative drift => null", () => {
    expect(breakEvenDays((d) => lpScenario({ ...base, days: d, priceRatio: 1 }))).toBe(0.25);
    expect(breakEvenDays((d) => lpScenario({ ...base, days: d, pDeath: 0.9 }), 30)).toBeNull();
  });
  it("break-even with IL: fees $1.25/day vs fixed IL -$200 (20% of $1000) at r=4 -> 160 days", () => {
    const d = breakEvenDays((x) => lpScenario({ ...base, days: x, priceRatio: 4 }));
    expect(d).toBe(160);
  });
});

describe("dex defaults", () => {
  it("fees and concentration flags", () => {
    expect(defaultFeePct("raydium")).toBe(0.25);
    expect(defaultFeePct("orca")).toBe(0.3);
    expect(defaultFeePct("unknown-dex")).toBe(0.25);
    expect(isConcentrated("orca")).toBe(true);
    expect(isConcentrated("raydium")).toBe(false);
    expect(isConcentrated("meteora")).toBe(true);
  });
});

describe("break-even floor and fee default", () => {
  it("returns the first step (the floor, shown as '< 0.25 d') when EV is positive from the start", () => {
    const always = () => ({ feeShare: 0, feesUsd: 1, ilUsd: 0, deathLossUsd: 0, evUsd: 1, evPct: 0, feeAprPct: 0, pDeath: 0 });
    expect(breakEvenDays(always)).toBe(BREAK_EVEN_STEP_DAYS);
    expect(BREAK_EVEN_STEP_DAYS).toBe(0.25);
  });
  it("LP fallback fee is the core DEFAULT_FEE_PCT (0.25%)", () => {
    expect(FALLBACK_FEE_PCT).toBe(0.25);
    expect(defaultFeePct("unknown-dex")).toBe(0.25);
  });
});
