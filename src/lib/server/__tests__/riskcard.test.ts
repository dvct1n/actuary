import { describe, expect, it } from "vitest";
import type { PoolRecord } from "@/lib/types";
import { MAJOR_QUOTE_MINTS, majorQuoteAssetMessage, pickBasePool, usdParamError, verdictFor } from "../riskcard";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOK = "3sjNoCnkkhWPVXYGDtem8rCciHSGc9jSFZuUAzKbvRVp";
const pool = (address: string, base: string, quote: string, reserveUsd: number): PoolRecord =>
  ({ address, name: address, dex: "raydium", baseToken: { address: base, symbol: "B" }, quoteToken: { address: quote, symbol: "Q" }, createdAt: 0, reserveUsd, volume24hUsd: 0, candles: [] }) as PoolRecord;

describe("token -> pool resolution", () => {
  it("only picks pools where the mint is the BASE token, deepest first", () => {
    const pools = [
      pool("junkQuotedInTok", "JUNK", TOK, 9_000_000), // the mint is the quote side: must never be picked
      pool("tokSol", TOK, SOL, 50_000),
      pool("tokUsdc", TOK, USDC, 80_000),
    ];
    expect(pickBasePool(pools, TOK)?.address).toBe("tokUsdc");
    expect(pickBasePool([pools[0]], TOK)).toBeUndefined();
  });
  it("major quote assets (wSOL, USDC, USDT) get a clear message instead of a junk pool", () => {
    for (const m of MAJOR_QUOTE_MINTS.keys()) expect(majorQuoteAssetMessage(m)).toMatch(/major quote asset/);
    expect(majorQuoteAssetMessage(SOL)).toMatch(/^SOL/);
    expect(majorQuoteAssetMessage(TOK)).toBeNull();
  });
});

describe("USD parameters", () => {
  it("rejects non-finite, non-positive and > 1e9", () => {
    for (const x of [Infinity, -Infinity, NaN, 0, -1, 1e9 + 1, Number("1e999")]) expect(usdParamError("sizeUsd", x)).not.toBeNull();
    for (const x of [0.01, 100, 1e9]) expect(usdParamError("sizeUsd", x)).toBeNull();
  });
  it("verdict is block, not caution, when impact or p7d is not a finite number", () => {
    expect(verdictFor(0.01, NaN, Infinity, 1000)).toBe("block");
    expect(verdictFor(NaN, 0.1)).toBe("block");
    expect(verdictFor(0.01, 0.1, 100, 1000)).toBe("ok");
  });
});
