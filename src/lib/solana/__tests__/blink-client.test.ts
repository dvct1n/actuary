import { describe, expect, it } from "vitest";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import { applyActionsRules, checkReceiptTransaction, matchPathPattern, memoOf, parseBlinkInput, resolveActionUrl } from "../blink-client";
import { buildReceiptTx } from "../receipt-client";

const ORIGIN = "https://actuary-six.vercel.app";
const RULES = [
  { pathPattern: "/risk/*", apiPath: "/api/actions/riskcard?pool=$1" },
  { pathPattern: "/api/actions/**", apiPath: "/api/actions/**" },
];
const POOL = "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg";

describe("actions.json rules", () => {
  it("matches * as one segment and ** as the rest", () => {
    expect(matchPathPattern(`/risk/${POOL}`, "/risk/*")).toEqual([POOL]);
    expect(matchPathPattern("/risk", "/risk/*")).toBeNull();
    expect(matchPathPattern("/risk/a/b", "/risk/*")).toBeNull();
    expect(matchPathPattern("/api/actions/riskcard", "/api/actions/**")).toEqual(["riskcard"]);
  });

  it("maps a page URL to the Action API and keeps its query params", () => {
    const api = applyActionsRules(new URL(`${ORIGIN}/risk/${POOL}?sizeUsd=500&bankrollUsd=10000`), RULES)!;
    expect(api.pathname).toBe("/api/actions/riskcard");
    expect(api.searchParams.get("pool")).toBe(POOL);
    expect(api.searchParams.get("sizeUsd")).toBe("500");
    expect(api.searchParams.get("bankrollUsd")).toBe("10000");
  });

  it("keeps an Action URL as is and rejects unmapped pages", () => {
    const api = applyActionsRules(new URL(`${ORIGIN}/api/actions/riskcard?pool=${POOL}&sizeUsd=1`), RULES)!;
    expect(api.toString()).toBe(`${ORIGIN}/api/actions/riskcard?pool=${POOL}&sizeUsd=1`);
    expect(applyActionsRules(new URL(`${ORIGIN}/backtest`), RULES)).toBeNull();
  });
});

describe("resolveActionUrl", () => {
  it("never resolves a same-origin link to another host (a // path is not a host)", () => {
    for (const path of ["//api/actions/riskcard", "//evil.example/api/actions/x", "/api/actions//evil.example/x"]) {
      const p = parseBlinkInput(`${ORIGIN}${path}`, ORIGIN);
      if ("error" in p) continue;
      const r = resolveActionUrl(p.url, RULES, ORIGIN);
      if ("api" in r) expect(r.api.origin).toBe(ORIGIN);
    }
    const r = resolveActionUrl(new URL(`${ORIGIN}//api/actions/riskcard?pool=${POOL}`), RULES, ORIGIN);
    expect("api" in r && r.api.toString()).toBe(`${ORIGIN}/api/actions/riskcard?pool=${POOL}`);
  });

  it("refuses rules whose API path points to another site, and reports unmapped links", () => {
    const evil = [{ pathPattern: "/risk/*", apiPath: "https://evil.example/a?pool=$1" }];
    expect("error" in resolveActionUrl(new URL(`${ORIGIN}/risk/${POOL}`), evil, ORIGIN)).toBe(true);
    expect("error" in resolveActionUrl(new URL(`${ORIGIN}/backtest`), RULES, ORIGIN)).toBe(true);
    const ok = resolveActionUrl(new URL(`${ORIGIN}/risk/${POOL}?sizeUsd=5`), RULES, ORIGIN);
    expect("rule" in ok && ok.rule).toBe("/risk/*");
  });
});

describe("parseBlinkInput", () => {
  it("accepts page URLs, relative paths, solana-action: and dial.to links for this site", () => {
    const action = `${ORIGIN}/api/actions/riskcard?pool=${POOL}&sizeUsd=500`;
    for (const input of [
      `${ORIGIN}/risk/${POOL}`,
      `/risk/${POOL}`,
      `solana-action:${action}`,
      `solana-action:${encodeURIComponent(action)}`,
      `https://dial.to/?action=solana-action:${encodeURIComponent(action)}`,
    ]) {
      const r = parseBlinkInput(input, ORIGIN);
      expect("url" in r && r.url.origin).toBe(ORIGIN);
    }
  });

  it("refuses other sites, since the preview signs transactions", () => {
    const r = parseBlinkInput("https://evil.example/api/actions/x", ORIGIN);
    expect("error" in r).toBe(true);
    const d = parseBlinkInput(`https://dial.to/?action=solana-action:${encodeURIComponent("https://evil.example/a")}`, ORIGIN);
    expect("error" in d).toBe(true);
    expect("error" in parseBlinkInput("  ", ORIGIN)).toBe(true);
  });
});

describe("checkReceiptTransaction", () => {
  const payer = Keypair.generate().publicKey;
  const memoTx = () => { const t = buildReceiptTx(payer, "riskcard", "a".repeat(64)); t.feePayer = payer; return t; };

  it("accepts a memo-only transaction paid by the wallet", () => {
    const t = memoTx();
    expect(checkReceiptTransaction(t, payer)).toEqual({ ok: true });
    expect(memoOf(t)).toBe(`actuary:v2:riskcard:${"a".repeat(64)}`);
  });

  it("still accepts it after the base64 round trip an Action POST response goes through", () => {
    const t = memoTx();
    t.recentBlockhash = Keypair.generate().publicKey.toBase58();
    const b64 = t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
    const back = Transaction.from(Buffer.from(b64, "base64"));
    expect(checkReceiptTransaction(back, payer)).toEqual({ ok: true });
  });

  it("rejects another fee payer, extra programs, and foreign accounts", () => {
    const other = Keypair.generate().publicKey;
    const t1 = memoTx(); t1.feePayer = other;
    expect(checkReceiptTransaction(t1, payer).ok).toBe(false);
    const t2 = memoTx(); t2.add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: other, lamports: 1 }));
    expect(checkReceiptTransaction(t2, payer).ok).toBe(false);
    const t3 = buildReceiptTx(other, "riskcard", "b".repeat(64)); t3.feePayer = payer;
    expect(checkReceiptTransaction(t3, payer).ok).toBe(false);
    const t4 = new Transaction(); t4.feePayer = payer;
    expect(checkReceiptTransaction(t4, payer).ok).toBe(false);
  });
});

describe("wallet error helpers", () => {
  it("recognises real user rejections only", async () => {
    const { isUserRejection } = await import("../blink-client");
    expect(isUserRejection({ code: 4001, message: "x" })).toBe(true);
    expect(isUserRejection(new Error("User rejected the request."))).toBe(true);
    const wrapped = Object.assign(new Error("WalletSendTransactionError"), { error: { code: 4001, message: "User rejected the request." } });
    expect(isUserRejection(wrapped)).toBe(true);
    expect(isUserRejection(new Error("RPC node returned 403: access denied (rate limited)"))).toBe(false);
    expect(isUserRejection(new Error("Transaction cancelled by RPC timeout"))).toBe(false);
    expect(isUserRejection("User rejected")).toBe(false);
  });

  it("describes non-Error values instead of [object Object]", async () => {
    const { describeError } = await import("../blink-client");
    expect(describeError({ InstructionError: [0, { Custom: 1 }] })).toBe('{"InstructionError":[0,{"Custom":1}]}');
    expect(describeError(new Error("boom"))).toBe("boom");
    expect(describeError("plain")).toBe("plain");
  });
});
