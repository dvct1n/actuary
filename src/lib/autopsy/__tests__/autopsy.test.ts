import { describe, expect, it } from "vitest";
import { USDC, WSOL, executionCostPct, executionCostUsd, normalizeTrade, type Swap } from "../swaps";
import { coverageNote, deadPoolCapital, weightedP7d, worstTrades, type PricedSwap } from "../aggregate";

const base = { pool_address: "P1", pool_dex: "raydium", block_timestamp: "2026-12-01T00:00:00Z", tx_hash: "tx" };

describe("normalizeTrade", () => {
  it("buy: SOL in, token out", () => {
    const s = normalizeTrade({ ...base, kind: "buy", from_token_address: WSOL, to_token_address: "TOK", from_token_amount: "1", to_token_amount: "1000", price_from_in_usd: "60", price_to_in_usd: "0.06", volume_in_usd: "60" }) as Swap;
    expect(s.side).toBe("buy");
    expect(s.token).toBe("TOK");
    expect(s.tokenAmount).toBe(1000);
    expect(s.execPriceUsd).toBeCloseTo(0.06);
    expect(s.t).toBe(Date.parse("2026-12-01T00:00:00Z") / 1000);
  });
  it("sell: token in, USDC out; falls back to amount x price when volume missing", () => {
    const s = normalizeTrade({ ...base, kind: "sell", from_token_address: "TOK", to_token_address: USDC, from_token_amount: "500", to_token_amount: "25", price_from_in_usd: "0.05", price_to_in_usd: "1" }) as Swap;
    expect(s.side).toBe("sell");
    expect(s.usd).toBeCloseTo(25);
    expect(s.counterToken).toBe(USDC);
  });
  it("skips major pairs, anomalies and bad rows", () => {
    expect(normalizeTrade({ ...base, from_token_address: WSOL, to_token_address: USDC, from_token_amount: 1, to_token_amount: 60 })).toBe("major_pair");
    expect(normalizeTrade({ ...base, is_anomalous: true, from_token_address: WSOL, to_token_address: "T", from_token_amount: 1, to_token_amount: 1 })).toBe("anomalous");
    expect(normalizeTrade({ ...base, from_token_address: WSOL, to_token_address: "T", from_token_amount: 0, to_token_amount: 1 })).toBe("bad_row");
  });
});

describe("execution cost", () => {
  it("buy above market loses, sell below market loses", () => {
    expect(executionCostUsd("buy", 1000, 1.02, 1)).toBeCloseTo(20);
    expect(executionCostUsd("sell", 1000, 0.98, 1)).toBeCloseTo(20);
  });
  it("sign flips when execution beats market", () => {
    expect(executionCostUsd("buy", 1000, 0.99, 1)).toBeCloseTo(-10);
    expect(executionCostUsd("sell", 1000, 1.01, 1)).toBeCloseTo(-10);
  });
  it("pct", () => {
    expect(executionCostPct("buy", 1.02, 1)).toBeCloseTo(2);
    expect(executionCostPct("sell", 0.97, 1)).toBeCloseTo(3);
  });
});

describe("aggregation", () => {
  it("counts only buys made before death as dead-pool capital", () => {
    const r = deadPoolCapital(
      [{ usd: 100, t: 10, pool: "A" }, { usd: 50, t: 30, pool: "A" }, { usd: 200, t: 5, pool: "B" }],
      new Map([["A", 20], ["B", null]]),
    );
    expect(r).toEqual({ boughtUsd: 350, deadUsd: 100 });
  });
  it("weights p7d by open value", () => {
    expect(weightedP7d([{ openValueUsd: 100, p7d: 0.1 }, { openValueUsd: 300, p7d: 0.5 }, { openValueUsd: 50, p7d: null }])).toBeCloseTo(0.4);
    expect(weightedP7d([])).toBeNull();
  });
  it("worst trades sorted by cost", () => {
    const mk = (c: number) => ({ costUsd: c }) as PricedSwap;
    expect(worstTrades([mk(1), mk(9), mk(-3), mk(5)], 2).map((x) => x.costUsd)).toEqual([9, 5]);
  });
});

describe("coverage note", () => {
  it("states plainly when the window has no swaps (no 'Analyzed 0 of 0; 0 skipped: .')", () => {
    expect(coverageNote(0, 0, false, {})).toBe("No swaps found in this window.");
  });
  it("lists only non-zero skip reasons and omits the colon when there are none", () => {
    expect(coverageNote(3, 3, false, {})).toBe("Analyzed 3 of 3 swaps; 0 skipped.");
    expect(coverageNote(3, 3, false, { no_price_data: 0 })).toBe("Analyzed 3 of 3 swaps; 0 skipped.");
    expect(coverageNote(2, 5, true, { no_price_data: 2, not_a_swap: 1, x: 0 })).toBe(
      "Analyzed 2 of 5 swaps (wallet has more; only the newest were fetched); 3 skipped: 2 no price data, 1 not a swap.",
    );
  });
});
