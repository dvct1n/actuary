import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson, canonicalJsonV2, dataVersion, hashCanonical, receiptHash, receiptHashAsync, sha256Hex, sha256HexAsync } from "../receipt";
import type { ReceiptPayload } from "../../types";

const nodeSha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe("sha256", () => {
  it("known vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("matches node:crypto across padding boundaries and unicode", async () => {
    for (const n of [1, 55, 56, 57, 63, 64, 65, 119, 120, 1000, 100_000]) {
      const s = "x".repeat(n);
      expect(sha256Hex(s)).toBe(nodeSha(s));
    }
    const u = "Actuary 🪦 pools — ünïcödé";
    expect(sha256Hex(u)).toBe(nodeSha(u));
    expect(await sha256HexAsync(u)).toBe(nodeSha(u));
  });
});

describe("canonical JSON & receipts", () => {
  it("serializes array holes as null, like JSON.stringify (sparse arrays stay valid JSON)", () => {
    const sparse = [1, , 3];
    expect(canonicalJson(sparse)).toBe("[1,null,3]");
    expect(canonicalJson(sparse)).toBe(JSON.stringify(sparse));
    expect(canonicalJson(new Array(2))).toBe("[null,null]");
    expect(JSON.parse(canonicalJson({ a: sparse }))).toEqual({ a: [1, null, 3] });
  });

  it("sorts keys recursively, no whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2, { z: 1, y: null }], c: "x" }, u: undefined })).toBe(
      '{"a":{"c":"x","d":[1,2,{"y":null,"z":1}]},"b":1}',
    );
  });
  it("rounds numbers to 1e-10 and normalizes -0 / non-finite", () => {
    expect(canonicalJson(0.1 + 0.2)).toBe("0.3");
    expect(canonicalJson(1.23456789012345)).toBe("1.2345678901");
    expect(canonicalJson(-0)).toBe("0");
    expect(canonicalJson([NaN, Infinity])).toBe("[null,null]");
    expect(canonicalJson(1e20)).toBe("100000000000000000000");
  });
  it("receipt hash is stable across key order", async () => {
    const a: ReceiptPayload = {
      kind: "backtest",
      params: { holdDays: 7, entryAgeDays: 1, nested: { x: 0.1 + 0.2, y: [3, 2, 1] } },
      dataVersion: "d1",
      modelVersion: "m1",
      result: { totalReturnPct: -12.5, trades: 10 },
      createdAt: 1_700_000_000,
    };
    const b = {
      createdAt: 1_700_000_000,
      result: { trades: 10, totalReturnPct: -12.5 },
      modelVersion: "m1",
      dataVersion: "d1",
      params: { nested: { y: [3, 2, 1], x: 0.3 }, entryAgeDays: 1, holdDays: 7 },
      kind: "backtest",
    } as ReceiptPayload;
    // v1 (old memos): numbers rounded to 1e-10, so 0.1 + 0.2 and 0.3 hash the same.
    expect(receiptHash(a, 1)).toBe(receiptHash(b, 1));
    expect(receiptHash(a, 1)).toBe(nodeSha(canonicalJson(a)));
    expect(await receiptHashAsync(b, 1)).toBe(receiptHash(a, 1));
    expect(hashCanonical({ ...a, createdAt: 1 })).not.toBe(receiptHash(a, 1));
    // v2 (default for new memos): exact numbers, so 0.30000000000000004 != 0.3; key order still does not matter.
    expect(receiptHash(a)).not.toBe(receiptHash(b));
    const b2 = { ...b, params: { nested: { y: [3, 2, 1], x: 0.1 + 0.2 }, entryAgeDays: 1, holdDays: 7 } } as ReceiptPayload;
    expect(receiptHash(a)).toBe(receiptHash(b2));
    expect(await receiptHashAsync(b2)).toBe(receiptHash(a));
    expect(receiptHash(a)).toBe(nodeSha(canonicalJsonV2(a)));
  });
  it("dataVersion depends on addresses and last candle only, not order", () => {
    const c = (t: number) => ({ t, o: 1, h: 1, l: 1, c: 1, v: 1 });
    const p1 = { address: "A", candles: [c(1), c(5)] };
    const p2 = { address: "B", candles: [c(3)] };
    expect(dataVersion([p1, p2])).toBe(dataVersion([p2, p1]));
    expect(dataVersion([p1, p2])).not.toBe(dataVersion([p1, { address: "B", candles: [c(4)] }]));
    expect(dataVersion([p1, p2])).toMatch(/^[0-9a-f]{64}$/);
  });
});
