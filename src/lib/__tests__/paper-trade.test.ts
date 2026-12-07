// #4: a paper trade records what was analyzed, and any edit after Analyze is detected.
import { describe, expect, it } from "vitest";
import { inputsChanged, paperTradeFrom, type AnalyzedInputs } from "../paper-trade";

const analyzed: AnalyzedInputs = { input: "Pool1", size: "40", unit: "USD", bankroll: "1000", sizeSol: 40 / 160, sizeUsd: 40 };

describe("paper trades", () => {
  it("any change of pool, size, unit or bankroll after Analyze makes the card stale", () => {
    expect(inputsChanged(analyzed, analyzed)).toBe(false);
    expect(inputsChanged(analyzed, { ...analyzed, input: " Pool1 " })).toBe(false);
    expect(inputsChanged(analyzed, { ...analyzed, size: "50000" })).toBe(true);
    expect(inputsChanged(analyzed, { ...analyzed, unit: "SOL" })).toBe(true);
    expect(inputsChanged(analyzed, { ...analyzed, bankroll: "10" })).toBe(true);
    expect(inputsChanged(analyzed, { ...analyzed, input: "Pool2" })).toBe(true);
    expect(inputsChanged(null, analyzed)).toBe(true);
  });
  it("records the analyzed size and quote, not the live form value", () => {
    const t = paperTradeFrom(analyzed, { mint: "Mint", verdict: "ok" }, "123", false, new Date(0));
    expect(t).toEqual({ at: "1970-01-01T00:00:00.000Z", mint: "Mint", solIn: 0.25, usdIn: 40, outAmount: "123", verdict: "ok", override: false });
    expect(paperTradeFrom(analyzed, { mint: "Mint", verdict: "ok" }, null, false).outAmount).toBe("n/a");
  });
});
