import { describe, expect, it, vi } from "vitest";
import { receiptHash } from "@/lib/core";
import { parseMemo } from "@/lib/solana/receipt-client";
import { canonicalJson } from "@/lib/core";
import { decodeReceiptFragment, encodeReceiptFragment, receiptVerifyUrl, RECEIPT_FRAGMENT_KEY } from "@/lib/solana/receipt-draft";
import { validateReceiptPayload } from "@/lib/solana/receipt-client";
import { DEVNET_GENESIS_HASH } from "@/lib/solana/config";
import { NotDevnetError, cardSummaryText, devnetBlockhash, parseAccount, parseCardQuery, riskCardReceiptPayload } from "../blink";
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
    expect(parseCardQuery(new URL(`http://x/a?pool=${POOL}`))).toEqual({ pool: POOL, sizeUsd: 25, bankrollUsd: 1000 });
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

describe("blink POST guards", () => {
  it("parseAccount accepts only a base58 public key string (#10)", () => {
    const k = "F7p3dFrjRTbtRp8FRF6qHLomXbKRBzpvBLjtQcfcgmNe";
    const ok = parseAccount({ account: k });
    expect("account" in ok && ok.account.toBase58()).toBe(k);
    for (const b of [{ account: 123 }, { account: null }, {}, null, [], "x", { account: "0OIl".repeat(10) }, { account: "1".repeat(45) }, { account: { toString: () => k } }]) {
      expect("error" in parseAccount(b), JSON.stringify(b)).toBe(true);
    }
  });
  it("refuses an RPC whose genesis hash is not devnet before fetching a blockhash (#9)", async () => {
    const calls: string[] = [];
    const fake = (genesis: string) =>
      vi.fn(async (_url: string, init: { body: string }) => {
        const m = JSON.parse(init.body).method as string;
        calls.push(m);
        const result = m === "getGenesisHash" ? genesis : { value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 } };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      });
    vi.stubGlobal("fetch", fake("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"));
    await expect(devnetBlockhash("http://mainnet.invalid")).rejects.toBeInstanceOf(NotDevnetError);
    expect(calls).toEqual(["getGenesisHash"]);
    calls.length = 0;
    vi.stubGlobal("fetch", fake(DEVNET_GENESIS_HASH));
    await expect(devnetBlockhash("http://devnet.invalid")).resolves.toMatchObject({ blockhash: "11111111111111111111111111111111" });
    expect(calls).toEqual(["getGenesisHash", "getLatestBlockhash"]);
    vi.unstubAllGlobals();
  });
  it("Blink text names the verdict reasons and n/a death for both-major pools (#7, #8)", () => {
    const r = { ...resp, card: { ...resp.card, death: null, verdict: "caution", verdictReasons: ["CAUTION: size $100 above the empirical Kelly cap of $38"], poolState: { status: "active" } } } as unknown as RiskCardResponse;
    const t = cardSummaryText(r, 100);
    expect(t).toMatch(/^Verdict CAUTION\. CAUTION: size \$100 above the empirical Kelly cap of \$38\./);
    expect(t).toMatch(/P\(pool death\) n\/a/);
  });
  it("Blink text states the empirical sizing: $0 with no historical edge, else the half-Kelly fraction", () => {
    const sizing = { method: "empirical-kelly", status: "not-replicated", fraction: 0, text: "x" };
    const none = { ...resp, card: { ...resp.card, maxSizeUsd: 0, verdictReasons: [], poolState: { status: "active" }, sizing } } as unknown as RiskCardResponse;
    expect(cardSummaryText(none, 25)).toMatch(/Max size \$0: no positive edge found historically for pools like this; any size is speculation\.$/);
    const some = { ...resp, card: { ...resp.card, maxSizeUsd: 42, verdictReasons: [], poolState: { status: "active" }, sizing: { ...sizing, status: "replicated", fraction: 0.042 } } } as unknown as RiskCardResponse;
    expect(cardSummaryText(some, 25)).toMatch(/Max size \$42 \(empirical half-Kelly 4\.2%\)\.$/);
    const dead = { ...resp, card: { ...resp.card, verdictReasons: [], poolState: { status: "dead" }, sizing: { ...sizing, status: "dead" } } } as unknown as RiskCardResponse;
    expect(cardSummaryText(dead, 25)).not.toMatch(/Max size/);
  });
  it("Blink text for a silent both-major pool does not cite the model (interrogate-2 #5)", () => {
    const r = { ...resp, card: { ...resp.card, death: null, verdict: "caution", verdictReasons: ["CAUTION: pool silent, no day with >= $100 volume for 2 days"], poolState: { status: "silent" } } } as unknown as RiskCardResponse;
    const t = cardSummaryText(r, 25);
    expect(t).not.toMatch(/model under-predicts/);
    expect(t).toMatch(/The pool has gone quiet\./);
  });
  it("receipt payload is JSON-safe (NaN -> null) so the v2 hash never throws", () => {
    const r = { ...resp, card: { ...resp.card, features: { x: NaN } } } as unknown as RiskCardResponse;
    const p = riskCardReceiptPayload({ pool: POOL, sizeUsd: 100, bankrollUsd: 1000 }, r, 1);
    expect((p.result as { card: { features: { x: unknown } } }).card.features.x).toBeNull();
    expect(() => receiptHash(p)).not.toThrow();
  });
});
