// #5: strict parsing, memo kind, failed transactions, first actuary memo, non-finite numbers, v1/v2 hashing.
import { describe, expect, it } from "vitest";
import { canonicalJson, canonicalJsonV2, DuplicateKeyError, NonFiniteNumberError, parseJsonStrict, receiptHash } from "@/lib/core";
import { hashPayload, memoFromParsedTx, memoText, parseMemo, parseReceiptJson, validateReceiptPayload, verifyReceipt, type ParsedTxLike } from "../receipt-client";

const real = { kind: "riskcard", params: { pool: "X", sizeUsd: 100 }, dataVersion: "d", modelVersion: "m", result: { card: { verdict: "block", death: { p7d: 0.62 } } }, createdAt: 1765000000 };

describe("strict JSON", () => {
  it("rejects duplicate keys at any depth, with the path", () => {
    const dup = `{"a":{"b":[{"verdict":"ok","x":1,"verdict":"block"}]}}`;
    expect(() => parseJsonStrict(dup)).toThrow(DuplicateKeyError);
    expect(() => parseJsonStrict(dup)).toThrow(/"verdict" in \$\.a\.b\[0\]/);
    expect(() => parseJsonStrict(`{"a":1,"\\u0061":2}`)).toThrow(DuplicateKeyError); // escaped duplicate
    expect(parseJsonStrict(`{"a":{"k":1},"b":{"k":"\\"k\\": 2"},"c":[{"k":1},{"k":2}]}`)).toEqual({ a: { k: 1 }, b: { k: '"k": 2' }, c: [{ k: 1 }, { k: 2 }] });
    expect(() => parseJsonStrict("{")).toThrow(SyntaxError);
  });
});

describe("receipt verification", () => {
  it("a duplicate-key paste never MATCHes", async () => {
    const memo = memoText("riskcard", await hashPayload(real));
    const pasted = `{"kind":"riskcard","params":{"pool":"X","sizeUsd":100},"dataVersion":"d","modelVersion":"m","result":{"card":{"verdict":"ok","death":{"p7d":0.03},"verdict":"block","death":{"p7d":0.62}}},"createdAt":1765000000}`;
    const v = await verifyReceipt(pasted, memo);
    expect(v.ok).toBe(false);
    expect(v.text).toMatch(/Duplicate key/);
    expect((await verifyReceipt(JSON.stringify(real), memo)).ok).toBe(true);
  });
  it("memo kind must equal payload.kind and be a receipt kind", async () => {
    const h = await hashPayload(real);
    expect((await verifyReceipt(JSON.stringify(real), memoText("backtest", h))).text).toMatch(/KIND MISMATCH/);
    expect((await verifyReceipt(JSON.stringify(real), memoText("foo", h))).ok).toBe(false);
  });
  it("v2 detects edits below 1e-10; v1 memos still verify with the v1 rules and a resolution note", async () => {
    const edited = structuredClone(real);
    edited.result.card.death.p7d = 0.62 + 4e-11;
    const v2 = memoText("riskcard", await hashPayload(real));
    expect(v2.startsWith("actuary:v2:")).toBe(true);
    expect((await verifyReceipt(JSON.stringify(edited), v2)).ok).toBe(false);
    const v1 = memoText("riskcard", await hashPayload(real, 1), 1);
    const r1 = await verifyReceipt(JSON.stringify(real), v1);
    expect(r1.ok).toBe(true);
    expect(r1.version).toBe(1);
    expect(r1.text).toMatch(/1e-10/);
    // v1 hash is the old canonicalJson hash, byte for byte.
    expect(receiptHash(real as never, 1)).toBe(await hashPayload(JSON.parse(canonicalJson(real)), 1));
  });
  it("v2 canonical numbers are exact and non-finite numbers are refused", () => {
    expect(canonicalJsonV2({ x: 3.737628966619724e-16, y: -0, z: 0.1 + 0.2 })).toBe('{"x":3.737628966619724e-16,"y":0,"z":0.30000000000000004}');
    expect(canonicalJsonV2({ x: 1e-11 })).not.toBe(canonicalJsonV2({ x: 0 }));
    expect(() => canonicalJsonV2({ a: [1, NaN] })).toThrow(NonFiniteNumberError);
    expect(() => canonicalJsonV2({ a: Infinity })).toThrow(/\$\.a is Infinity/);
  });
  it("validateReceiptPayload rejects non-finite numbers (1e999 parses as Infinity)", () => {
    const p = JSON.parse(`{"kind":"backtest","params":{},"dataVersion":"d","modelVersion":"m","result":{"note":1e999},"createdAt":1}`);
    expect(validateReceiptPayload(p)).toMatch(/\$\.result\.note is not a finite number/);
    expect("error" in parseReceiptJson(JSON.stringify(real))).toBe(false);
  });
  it("parseMemo accepts v1 and v2 only", () => {
    const h = "a".repeat(64);
    expect(parseMemo(`actuary:v1:riskcard:${h}`)).toEqual({ version: 1, kind: "riskcard", hash: h });
    expect(parseMemo(`actuary:v2:backtest:${h}`)).toEqual({ version: 2, kind: "backtest", hash: h });
    expect(parseMemo(`actuary:v3:backtest:${h}`)).toBeNull();
  });
});

describe("memo lookup", () => {
  const h = "b".repeat(64);
  const tx = (err: unknown, memos: string[], logs: string[] = []): ParsedTxLike => ({
    meta: { err, logMessages: logs },
    transaction: { message: { instructions: memos.map((m) => ({ program: "spl-memo", parsed: m })) } },
  });
  it("a failed transaction (meta.err) is not a receipt", () => {
    expect(memoFromParsedTx(tx({ InstructionError: [0, { Custom: 1 }] }, [`actuary:v2:riskcard:${h}`]))).toEqual({ status: "failed", err: { InstructionError: [0, { Custom: 1 }] } });
  });
  it("picks the first actuary memo, not the first memo", () => {
    expect(memoFromParsedTx(tx(null, ["hello", `actuary:v1:riskcard:${h}`, `actuary:v2:riskcard:${"c".repeat(64)}`]))).toEqual({ status: "ok", memo: `actuary:v1:riskcard:${h}` });
    expect(memoFromParsedTx(tx(null, ["hello"]))).toEqual({ status: "ok", memo: "hello" });
    expect(memoFromParsedTx(tx(null, [], [`Program log: Memo (len 85): "actuary:v2:riskcard:${h}"`]))).toEqual({ status: "ok", memo: `actuary:v2:riskcard:${h}` });
    expect(memoFromParsedTx(null)).toEqual({ status: "not_found" });
  });
});
