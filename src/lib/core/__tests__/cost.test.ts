import { describe, expect, it } from "vitest";
import {
  hedgeFundingCost,
  impermanentLoss,
  lpExpectedValue,
  maxSizeForImpact,
  roundTripCost,
  immediateRoundTripCost,
  swapCost,
} from "../cost";

describe("impermanent loss", () => {
  it("matches hand-computed values", () => {
    // r=4: 2*sqrt(4)/(1+4) - 1 = 4/5 - 1 = -0.2
    expect(impermanentLoss(4)).toBeCloseTo(-0.2, 12);
    // r=2: 2*1.41421356/3 - 1 = 0.94280904 - 1 = -0.05719096
    expect(impermanentLoss(2)).toBeCloseTo(-0.05719096, 8);
    // symmetric in r <-> 1/r, zero at r=1
    expect(impermanentLoss(0.25)).toBeCloseTo(-0.2, 12);
    expect(impermanentLoss(1)).toBe(0);
    expect(impermanentLoss(0)).toBe(-1);
  });
});

describe("constant-product swap cost", () => {
  /*
   * Hand example: TVL $200,000 split 50/50 -> x = $100,000 quote, y = 100,000 tokens at P = $1.
   * Buy X = $10,000 with fee 0.3%: X' = 10,000 * 0.997 = 9,970.
   *   tokens out = y*X'/(x+X') = 100,000*9,970/109,970 = 9,066.10894  (worth $9,066.11 at mid)
   *   price impact (curve only) = X'/(x+X') = 9,970/109,970 = 9.066109%
   *   slippage (all-in vs mid)  = 1 - 9,066.10894/10,000 = 9.338911%
   *   marginal price after = (x+X')^2/(x*y) -> moves by 1.0997^2 - 1 = 20.934009%
   */
  it("matches the worked example", () => {
    const c = swapCost(10_000, 200_000, 0.3);
    expect(c.receivedUsd).toBeCloseTo(9066.10894, 4);
    expect(c.priceImpactPct).toBeCloseTo(9.066109, 5);
    expect(c.slippagePct).toBeCloseTo(9.338911, 5);
    expect(c.marginalPriceMovePct).toBeCloseTo(20.934009, 5);
    expect(c.feePct).toBe(0.3);
  });

  it("tiny trades cost ~ the fee, empty pools cost everything", () => {
    expect(swapCost(1, 1e9, 0.25).slippagePct).toBeCloseTo(0.25, 6);
    expect(swapCost(100, 0, 0.25).slippagePct).toBe(100);
    expect(swapCost(0, 1000, 0.25).slippagePct).toBe(0);
  });

  /*
   * Round trip, same pool, fee 0.3%:
   *   buy: tokens = 9,066.10894 (as above); the full $10,000 stays in the pool -> x1 = 110,000, y1 = 90,933.89106
   *   sell: tokens in after fee = 9,066.10894*0.997 = 9,038.91061
   *         USD out = x1*tin/(y1+tin) = 110,000*9,038.91061/99,972.80167 = 9,945.50668
   *   cost = 1 - 9,945.50668/10,000 = 0.544933%
   * With fee 0 a round trip is exactly free (x*y=k is path independent).
   */
  it("immediate round trip", () => {
    const r = immediateRoundTripCost(10_000, 200_000, 0.3);
    expect(r.returnedUsd).toBeCloseTo(9945.50668, 4);
    expect(r.roundTripCostPct).toBeCloseTo(0.544933, 5);
    expect(immediateRoundTripCost(50_000, 200_000, 0).roundTripCostPct).toBeCloseTo(0, 10);
  });

  /*
   * Round trip at an unchanged mid, x = 100,000, f = 0.3%, X = 10,000:
   *   buy: X' = 9,970; received = 9,970*100,000/109,970 = 9,066.10894 (USD at mid)
   *   sell: X' = 9,066.10894*0.997 = 9,038.91061; received = 9,038.91061*100,000/109,038.91061 = 8,289.61933
   *   cost = 1 - 8,289.61933/10,000 = 17.10381%
   */
  it("round trip (buy now, sell at the same mid later)", () => {
    const r = roundTripCost(10_000, 200_000, 0.3);
    expect(r.returnedUsd).toBeCloseTo(8289.61933, 4);
    expect(r.roundTripCostPct).toBeCloseTo(17.10381, 4);
    expect(roundTripCost(1, 1e12, 0).roundTripCostPct).toBeCloseTo(0, 6);
    expect(roundTripCost(0, 1e6).roundTripCostPct).toBe(0);
  });

  it("maxSizeForImpact inverts the impact formula", () => {
    // m = 1%, x = 100,000, f = 0.3%: X = 0.01*100,000/(0.99*0.997) = 1,013.14043
    const X = maxSizeForImpact(200_000, 1, 0.3);
    expect(X).toBeCloseTo(1013.14043, 4);
    expect(swapCost(X, 200_000, 0.3).priceImpactPct).toBeCloseTo(1, 10);
  });
});

describe("LP expected value and funding", () => {
  it("LP EV components", () => {
    // daily fee yield = 1,000,000*0.0025/500,000 = 0.5%/day -> APR 182.5%
    // fees over 10d, pDeath 0.2: 10,000*0.005*10*(1-0.1) = 450
    // IL at r=4 for survivors: 0.8*10,000*(-0.2) = -1,600
    // death loss: 0.2*10,000*(1-0.1) = 1,800; EV = 450 - 1,600 - 1,800 = -2,950
    const ev = lpExpectedValue({
      positionUsd: 10_000,
      tvlUsd: 500_000,
      volume24hUsd: 1_000_000,
      feePct: 0.25,
      days: 10,
      priceRatio: 4,
      pDeath: 0.2,
      recoveryFrac: 0.1,
    });
    expect(ev.feeAprPct).toBeCloseTo(182.5, 10);
    expect(ev.feesUsd).toBeCloseTo(450, 8);
    expect(ev.ilUsd).toBeCloseTo(-1600, 8);
    expect(ev.deathLossUsd).toBeCloseTo(1800, 8);
    expect(ev.evUsd).toBeCloseTo(-2950, 8);
    expect(ev.evPct).toBeCloseTo(-29.5, 8);
  });

  it("funding: 0.01%/8h on $10k for 30 days = $90", () => {
    expect(hedgeFundingCost(10_000, 0.0001, 30, "long")).toBeCloseTo(90, 10);
    expect(hedgeFundingCost(10_000, 0.0001, 30, "short")).toBeCloseTo(-90, 10);
    expect(hedgeFundingCost(10_000, -0.0002, 1, "short")).toBeCloseTo(6, 10);
  });
});
