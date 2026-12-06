import { describe, expect, it } from "vitest";
import { isTxSignature, validateReceiptPayload } from "../receipt-client";
import { DEVNET_GENESIS_HASH } from "../config";
import { getQuote } from "../jupiter";

const ok = { kind: "riskcard", params: {}, dataVersion: "d", modelVersion: "m", result: {}, createdAt: 1_700_000_000 };

describe("receipt payload validation (before writing)", () => {
  it("accepts the three kinds", () => {
    for (const kind of ["backtest", "riskcard", "autopsy"]) expect(validateReceiptPayload({ ...ok, kind })).toBeNull();
  });
  it("rejects unknown or missing kinds (they could never be parsed back from the memo)", () => {
    expect(validateReceiptPayload({ ...ok, kind: "riskCard" })).toMatch(/kind/);
    expect(validateReceiptPayload({ ...ok, kind: "foo" })).toMatch(/kind/);
    const { kind: _k, ...noKind } = ok;
    void _k;
    expect(validateReceiptPayload(noKind)).toMatch(/missing/);
  });
  it("rejects non-objects and missing fields", () => {
    for (const v of [null, 1, "x", [ok]]) expect(validateReceiptPayload(v)).toMatch(/object/);
    expect(validateReceiptPayload({ ...ok, params: undefined })).toMatch(/params/);
    expect(validateReceiptPayload({ ...ok, result: undefined })).toMatch(/result/);
    expect(validateReceiptPayload({ ...ok, dataVersion: "" })).toMatch(/dataVersion/);
    expect(validateReceiptPayload({ ...ok, modelVersion: 3 })).toMatch(/modelVersion/);
    expect(validateReceiptPayload({ ...ok, createdAt: 1.5 })).toMatch(/createdAt/);
  });
  it("recognizes signatures and rejects malformed ones", () => {
    const sig = "5".repeat(88);
    expect(isTxSignature(sig)).toBe(true);
    expect(isTxSignature(` ${sig} `)).toBe(true);
    for (const s of ["", "abc", "0".repeat(88), "O".repeat(88), "5".repeat(30)]) expect(isTxSignature(s)).toBe(false);
  });
  it("devnet genesis hash constant", () => {
    expect(DEVNET_GENESIS_HASH).toBe("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
  });
});

describe("Jupiter quote", () => {
  it("never requests a circular SOL -> SOL quote", async () => {
    await expect(getQuote("So11111111111111111111111111111111111111112", 1e9)).rejects.toThrow(/both SOL/);
  });
});
