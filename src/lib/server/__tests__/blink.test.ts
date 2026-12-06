import { describe, expect, it } from "vitest";
import { receiptHash } from "@/lib/core";
import { parseMemo } from "@/lib/solana/receipt-client";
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
