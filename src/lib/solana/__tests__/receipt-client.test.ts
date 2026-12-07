import { describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import { buildReceiptTx, hashPayload, memoText, parseMemo } from "../receipt-client";
import { MEMO_PROGRAM_ID } from "../config";

// Offline half of the devnet round trip (scripts/receipt-roundtrip.ts does the on-chain half).
describe("receipt memo transaction", () => {
  const payload = { kind: "riskcard", params: { pool: "p", sizeUsd: 100 }, dataVersion: "d", modelVersion: "m", result: { a: 1 }, createdAt: 1700000000 };

  it("encodes the hash in a Memo instruction signed by the payer, and the memo parses back to the same hash", async () => {
    const payer = Keypair.generate();
    const hash = await hashPayload(payload);
    const tx = buildReceiptTx(payer.publicKey, payload.kind, hash);
    expect(tx.instructions).toHaveLength(1);
    const ix = tx.instructions[0];
    expect(ix.programId.toBase58()).toBe(MEMO_PROGRAM_ID);
    expect(ix.keys[0].isSigner).toBe(true);
    const memo = new TextDecoder().decode(ix.data);
    expect(memo).toBe(memoText("riskcard", hash));
    expect(memo.startsWith("actuary:v2:riskcard:")).toBe(true);
    expect(parseMemo(memo)).toEqual({ version: 2, kind: "riskcard", hash });
  });

  it("hash is key-order independent and changes when the payload is tampered", async () => {
    const reordered = { createdAt: 1700000000, result: { a: 1 }, modelVersion: "m", dataVersion: "d", params: { sizeUsd: 100, pool: "p" }, kind: "riskcard" };
    expect(await hashPayload(reordered)).toBe(await hashPayload(payload));
    expect(await hashPayload({ ...payload, result: { a: 2 } })).not.toBe(await hashPayload(payload));
  });
});
