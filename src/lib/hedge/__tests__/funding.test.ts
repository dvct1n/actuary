import { describe, expect, it } from "vitest";
import { hedgeFundingCost } from "../../core/cost";
import {
  annualizedFunding,
  annualizedFundingCompounded,
  basisPct,
  basisPctFromCoinGecko,
  fundingHedgeCost,
  lpHedgeNotional,
  median,
  perpBaseMatchesToken,
  perpBaseToTicker,
  premiumPct,
  ratePer8hFraction,
  usEquityMarketOpen,
  weightedMean,
  xStockTicker,
} from "../funding";

describe("funding units and annualization", () => {
  it("0.01% per 8h is 10.95% APR", () => {
    expect(annualizedFunding(0.01, 8)).toBeCloseTo(0.1095, 10);
  });
  it("hourly funding scales by 24x per day", () => {
    expect(annualizedFunding(0.001, 1)).toBeCloseTo(0.001 / 100 * 24 * 365, 12);
    expect(ratePer8hFraction(0.001, 1)).toBeCloseTo(0.00008, 12);
  });
  it("percent -> fraction per 8h", () => {
    expect(ratePer8hFraction(0.008, 8)).toBeCloseTo(0.00008, 12);
  });
  it("compounded APY exceeds simple APR for positive rates and equals it at zero", () => {
    expect(annualizedFundingCompounded(0.01, 8)).toBeGreaterThan(annualizedFunding(0.01, 8));
    expect(annualizedFundingCompounded(0, 8)).toBe(0);
  });
  it("negative funding annualizes negative", () => {
    expect(annualizedFunding(-0.01, 8)).toBeCloseTo(-0.1095, 10);
  });
});

describe("basis", () => {
  it("flips CoinGecko's inverted sign", () => {
    expect(basisPctFromCoinGecko(0.106)).toBeCloseTo(-0.106, 12);
    expect(basisPctFromCoinGecko(0)).toBe(0);
  });
  it("direct formula", () => {
    expect(basisPct(59.29, 59.3527)).toBeCloseTo(-0.1056, 3);
  });
});

describe("hedge cost cross-check with core", () => {
  it("short hedge at +0.01%/8h for 30d receives 0.0001*3*30*N", () => {
    const c = fundingHedgeCost(10_000, 0.01, 8, 30, "short");
    expect(c.usd).toBeCloseTo(-90, 9);
    expect(c.usd).toBeCloseTo(hedgeFundingCost(10_000, 0.0001, 30, "short"), 9);
    expect(c.pctOfNotional).toBeCloseTo(-0.9, 9);
  });
  it("matches notional * APR * days/365 for any interval", () => {
    for (const [pct, h] of [[0.008, 8], [-0.02, 8], [0.001, 1]] as const) {
      const c = fundingHedgeCost(5_000, pct, h, 45, "long");
      expect(c.usd).toBeCloseTo(5_000 * annualizedFunding(pct, h) * (45 / 365), 8);
      expect(c.annualizedPct).toBeCloseTo(annualizedFunding(pct, h) * 100, 10);
    }
  });
  it("short is the negative of long", () => {
    const s = fundingHedgeCost(1_000, 0.02, 8, 10, "short").usd;
    const l = fundingHedgeCost(1_000, 0.02, 8, 10, "long").usd;
    expect(s).toBeCloseTo(-l, 12);
  });
  it("LP hedge notional is half of the position", () => {
    expect(lpHedgeNotional(1000)).toBe(500);
    expect(lpHedgeNotional(-5)).toBe(0);
  });
});

describe("premium and helpers", () => {
  it("premium", () => {
    expect(premiumPct(101, 100)).toBeCloseTo(1, 12);
    expect(premiumPct(99, 100)).toBeCloseTo(-1, 12);
    expect(premiumPct(0, 100)).toBeNull();
    expect(premiumPct(10, 0)).toBeNull();
  });
  it("weighted mean and median", () => {
    expect(weightedMean([{ x: 1, w: 1 }, { x: 3, w: 3 }])).toBeCloseTo(2.5, 12);
    expect(weightedMean([{ x: 1, w: 0 }])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNull();
  });
  it("ticker mapping", () => {
    expect(xStockTicker("nvdax")).toBe("NVDA");
    expect(xStockTicker("spyx")).toBe("SPY");
    expect(perpBaseToTicker("IO:AAPL")).toBe("AAPL");
    expect(perpBaseToTicker("AALSTOCK")).toBe("AAL");
    expect(perpBaseToTicker("NVDA")).toBe("NVDA");
    expect(perpBaseMatchesToken("1000BONK", "BONK")).toBe(true);
    expect(perpBaseMatchesToken("kBONK", "BONK")).toBe(true);
    expect(perpBaseMatchesToken("BONKX", "BONK")).toBe(false);
  });
  it("market hours (America/New_York)", () => {
    expect(usEquityMarketOpen(new Date("2026-12-07T15:00:00Z"))).toBe(true); // Mon 10:00 ET
    expect(usEquityMarketOpen(new Date("2026-12-07T13:00:00Z"))).toBe(false); // Mon 08:00 ET
    expect(usEquityMarketOpen(new Date("2026-12-06T15:00:00Z"))).toBe(false); // Sunday
  });
});
