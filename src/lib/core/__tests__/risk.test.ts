import { describe, expect, it } from "vitest";
import { deathAwareKelly, deathAwareKellySize, expectedLogGrowth, historicalVarCvar, maxDrawdown, riskOfRuin } from "../risk";
import { maxSizeForImpact } from "../cost";

describe("max drawdown", () => {
  it("small equity curve", () => {
    // peaks: 100 -> 120 (idx 1); trough 60 (idx 4): (120-60)/120 = 50%.
    // later 130 -> 117 is only 10%.
    const r = maxDrawdown([100, 120, 90, 110, 60, 130, 117]);
    expect(r.maxDrawdownPct).toBeCloseTo(50, 12);
    expect(r.peakIndex).toBe(1);
    expect(r.troughIndex).toBe(4);
    expect(maxDrawdown([1, 2, 3]).maxDrawdownPct).toBe(0);
  });
});

describe("historical VaR / CVaR", () => {
  const rets = [-0.1, -0.05, 0.02, 0.03, -0.2, 0.01, 0.04, -0.01, 0.0, 0.06];
  it("integer tail: alpha=0.8, n=10 -> tail of 2 worst losses {0.20, 0.10}", () => {
    const r = historicalVarCvar(rets, 0.8);
    expect(r.var).toBeCloseTo(0.1, 12);
    expect(r.cvar).toBeCloseTo(0.15, 12); // (0.20 + 0.10)/2
  });
  it("fractional tail: alpha=0.75 -> m=2.5", () => {
    // VaR = 3rd worst = 0.05; CVaR = (0.20 + 0.10 + 0.5*0.05)/2.5 = 0.13
    const r = historicalVarCvar(rets, 0.75);
    expect(r.var).toBeCloseTo(0.05, 12);
    expect(r.cvar).toBeCloseTo(0.13, 12);
  });
  it("tail smaller than one observation -> worst loss", () => {
    const r = historicalVarCvar(rets, 0.95);
    expect(r.var).toBeCloseTo(0.2, 12);
    expect(r.cvar).toBeCloseTo(0.2, 12);
  });
});

describe("death-aware Kelly", () => {
  it("reduces to classic (p*b - q)/b when d = 0", () => {
    expect(deathAwareKelly({ p: 0.6, b: 1, d: 0 }).fullKelly).toBeCloseTo(0.2, 9);
    expect(deathAwareKelly({ p: 0.5, b: 2, d: 0 }).fullKelly).toBeCloseTo(0.25, 9);
    expect(deathAwareKelly({ p: 0.3, b: 4, d: 0 }).fullKelly).toBeCloseTo((0.3 * 4 - 0.7) / 4, 9);
  });

  it("no edge -> 0", () => {
    expect(deathAwareKelly({ p: 0.5, b: 1, d: 0 }).fraction).toBeCloseTo(0, 9);
    expect(deathAwareKelly({ p: 0.4, b: 1, d: 0 }).fraction).toBe(0);
  });

  it("shrinks monotonically as death probability rises, reaching 0", () => {
    const ds = [0, 0.02, 0.05, 0.1, 0.2, 0.4];
    const fs = ds.map((d) => deathAwareKelly({ p: 0.55, b: 2, d }).fullKelly);
    for (let i = 1; i < fs.length; i++) expect(fs[i]).toBeLessThan(fs[i - 1] + 1e-12);
    expect(fs[0]).toBeGreaterThan(fs[2]);
    expect(fs[fs.length - 1]).toBe(0);
  });

  it("is the argmax of expected log growth", () => {
    const inp = { p: 0.55, b: 2, d: 0.05, recoveryFrac: 0.1, lossFrac: 0.5 };
    const k = deathAwareKelly(inp);
    let bestF = 0;
    let bestG = -Infinity;
    for (let f = 0; f < 1; f += 0.0005) {
      const g = expectedLogGrowth(inp, f);
      if (g > bestG) {
        bestG = g;
        bestF = f;
      }
    }
    expect(Math.abs(k.fullKelly - bestF)).toBeLessThan(0.001);
  });

  it("full recovery on death just scales the bet (same fraction as d=0)", () => {
    const a = deathAwareKelly({ p: 0.6, b: 1, d: 0.3, recoveryFrac: 1 }).fullKelly;
    expect(a).toBeCloseTo(0.2, 9);
  });

  it("cap, multiplier and price-impact cap", () => {
    expect(deathAwareKelly({ p: 0.9, b: 1, d: 0, cap: 0.25 }).fraction).toBeCloseTo(0.25, 12);
    expect(deathAwareKelly({ p: 0.6, b: 1, d: 0, multiplier: 0.5 }).fraction).toBeCloseTo(0.1, 9);
    const s = deathAwareKellySize({ p: 0.6, b: 1, d: 0, bankrollUsd: 100_000, reserveUsd: 200_000, feePct: 0.3, maxImpactPct: 1 });
    expect(s.kellyUsd).toBeCloseTo(20_000, 4);
    expect(s.impactCapUsd).toBeCloseTo(maxSizeForImpact(200_000, 1, 0.3), 9);
    expect(s.maxSizeUsd).toBeCloseTo(1013.14043, 4);
    expect(s.binding).toBe("impact");
  });
});

describe("risk of ruin", () => {
  it("deterministic per seed and sensible", () => {
    const base = { p: 0.55, b: 1, d: 0.05, fraction: 0.2, nTrades: 50, nSims: 2000, seed: 7 };
    const a = riskOfRuin(base);
    const b = riskOfRuin(base);
    expect(a).toEqual(b);
    expect(riskOfRuin({ ...base, fraction: 0 }).probRuin).toBe(0);
    expect(riskOfRuin({ ...base, fraction: 0.5 }).probRuin).toBeGreaterThan(a.probRuin);
    expect(riskOfRuin({ ...base, d: 0.2 }).probRuin).toBeGreaterThan(a.probRuin);
  });
});
