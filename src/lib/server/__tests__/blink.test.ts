import { describe, expect, it } from "vitest";
import { receiptHash } from "@/lib/core";
import { parseMemo } from "@/lib/solana/receipt-client";
import { canonicalJson } from "@/lib/core";
import { decodeReceiptFragment, encodeReceiptFragment, receiptVerifyUrl, RECEIPT_FRAGMENT_KEY } from "@/lib/solana/receipt-draft";
import { validateReceiptPayload } from "@/lib/solana/receipt-client";
import { parseCardQuery, riskCardReceiptPayload } from "../blink";
import type { RiskCardResponse } from "../riskcard";

const POOL = "3sjNoCnkkhWPVXYGDtem8rCciHSGc9jSFZuUAzKbvRVp";

const resp = {
  card: {
    pool: { address: POOL, name: "A / SOL", dex: "raydium", reserveUsd: 1000 },
    features: {},
    death: { p1d: 0.01, p7d: 0.05, p30d: 0.2 },
    slippagePct: 0.3,
    priceImpactPct: 0.2,
    feePct: 0.25,
    maxSizeUsd: 50,
    verdict: "ok",
    dataVersion: "dv",
    modelVersion: "mv",
  },
  baseToken: { address: "Tok", symbol: "A" },
  sizeUsd: 100,
  bankrollUsd: 1000,
  kelly: { fraction: 0.1, kellyUsd: 10, impactCapUsd: 20, binding: "kelly" },
  assumptions: {},
  thresholds: {},
} as unknown as RiskCardResponse;

describe("blink helpers", () => {
  it("parses and validates the query", () => {
    expect(parseCardQuery(new URL(`http://x/a?pool=${POOL}`))).toEqual({ pool: POOL, sizeUsd: 100, bankrollUsd: 1000 });
    expect("error" in parseCardQuery(new URL("http://x/a"))).toBe(true);
    expect("error" in parseCardQuery(new URL(`http://x/a?pool=${POOL}&sizeUsd=-1`))).toBe(true);
  });
  it("receipt payload is the canonical riskcard shape and its hash is deterministic", () => {
    const q = { pool: POOL, sizeUsd: 100, bankrollUsd: 1000 };
    const a = riskCardReceiptPayload(q, resp, 1_700_000_000);
    expect(a.kind).toBe("riskcard");
    expect(a.params).toMatchObject({ pool: POOL, resolvedPool: POOL, baseToken: "Tok" });
    expect(receiptHash(a)).toBe(receiptHash(riskCardReceiptPayload(q, resp, 1_700_000_000)));
    expect(receiptHash(a)).not.toBe(receiptHash(riskCardReceiptPayload(q, resp, 1_700_000_001)));
    expect(parseMemo(`actuary:v1:riskcard:${receiptHash(a)}`)?.kind).toBe("riskcard");
  });
});

describe("blink receipts are verifiable", () => {
  const q = { pool: POOL, sizeUsd: 100, bankrollUsd: 1000 };
  it("rejects non-finite and oversized amounts", () => {
    for (const bad of ["1e999", "Infinity", "NaN", "0", "-5", "1000000001"]) {
      expect("error" in parseCardQuery(new URL(`http://x/a?pool=${POOL}&sizeUsd=${bad}`))).toBe(true);
      expect("error" in parseCardQuery(new URL(`http://x/a?pool=${POOL}&bankrollUsd=${bad}`))).toBe(true);
    }
    expect(parseCardQuery(new URL(`http://x/a?pool=${POOL}&sizeUsd=1000000000`))).toMatchObject({ sizeUsd: 1e9 });
  });
  it("the canonical payload round-trips through the /receipts verify link and hashes to the memo hash", () => {
    const payload = riskCardReceiptPayload(q, resp, 1_700_000_000);
    const canonical = canonicalJson(payload);
    const url = new URL(receiptVerifyUrl("https://actuary.example/", canonical));
    expect(url.pathname).toBe("/receipts");
    expect(url.searchParams.get("tab")).toBe("verify");
    const frag = new URLSearchParams(url.hash.slice(1)).get(RECEIPT_FRAGMENT_KEY)!;
    const back = decodeReceiptFragment(frag)!;
    expect(back).toBe(canonical);
    // What /receipts recomputes from the prefilled JSON equals the hash written in the memo.
    expect(receiptHash(JSON.parse(back))).toBe(receiptHash(payload));
    expect(validateReceiptPayload(JSON.parse(back))).toBeNull();
  });
  it("fragment codec handles non-ASCII and rejects garbage", () => {
    const j = JSON.stringify({ s: "é😀 / + =" });
    expect(decodeReceiptFragment(encodeReceiptFragment(j))).toBe(j);
    expect(encodeReceiptFragment(j)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeReceiptFragment("%%%")).toBeNull();
    expect(decodeReceiptFragment(encodeReceiptFragment("not json"))).toBeNull();
  });
});
