import { Buffer } from "buffer";
import {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import type { ReceiptPayload } from "@/lib/types";
import { hashCanonicalAsync } from "@/lib/core/receipt";
import { MEMO_PROGRAM_ID } from "./config";

// Hashing is shared with the server (src/lib/core/receipt.ts) so client and server receipts match byte for byte.
export { canonicalJson as canonicalize, sha256HexAsync as sha256Hex } from "@/lib/core/receipt";

export async function hashPayload(p: ReceiptPayload | unknown): Promise<string> {
  return hashCanonicalAsync(p);
}

export function memoText(kind: string, hash: string): string {
  return `actuary:v1:${kind}:${hash}`;
}

export function parseMemo(text: string): { kind: string; hash: string } | null {
  const m = /^actuary:v1:([a-z]+):([0-9a-f]{64})$/.exec(text.trim());
  return m ? { kind: m[1], hash: m[2] } : null;
}

export function buildMemoInstruction(payer: PublicKey, text: string): TransactionInstruction {
  return new TransactionInstruction({
    keys: [{ pubkey: payer, isSigner: true, isWritable: false }],
    programId: new PublicKey(MEMO_PROGRAM_ID),
    data: Buffer.from(new TextEncoder().encode(text)),
  });
}

export function buildReceiptTx(payer: PublicKey, kind: string, hash: string): Transaction {
  return new Transaction().add(buildMemoInstruction(payer, memoText(kind, hash)));
}

/** Fetch a tx and return its memo string (spl-memo parsed instruction or log fallback). */
export async function fetchMemo(connection: Connection, signature: string): Promise<string | null> {
  const tx = await connection.getParsedTransaction(signature, {
    maxSupportedTransactionVersion: 0,
    commitment: "confirmed",
  });
  if (!tx) return null;
  for (const ix of tx.transaction.message.instructions) {
    if ("parsed" in ix && ix.program === "spl-memo" && typeof ix.parsed === "string") return ix.parsed;
    if (!("parsed" in ix) && ix.programId.toBase58() === MEMO_PROGRAM_ID) {
      // raw instruction data is base58; fall through to logs
    }
  }
  for (const line of tx.meta?.logMessages ?? []) {
    const m = /Program log: Memo \(len \d+\): "(.*)"$/.exec(line);
    if (m) return m[1];
  }
  return null;
}

export const RECEIPT_KINDS = ["backtest", "riskcard", "autopsy"] as const;

/**
 * Basic shape check of a ReceiptPayload before it is written on-chain. Returns a user-facing error or null.
 * The memo kind must be one of RECEIPT_KINDS (parseMemo only accepts [a-z]+, so anything else could never be verified).
 */
export function validateReceiptPayload(p: unknown): string | null {
  if (p === null || typeof p !== "object" || Array.isArray(p)) return "The payload must be a JSON object.";
  const o = p as Record<string, unknown>;
  if (!(RECEIPT_KINDS as readonly unknown[]).includes(o.kind)) {
    return `"kind" must be one of ${RECEIPT_KINDS.map((k) => `"${k}"`).join(", ")}${o.kind === undefined ? " (missing)" : ` (got ${JSON.stringify(o.kind)})`}.`;
  }
  if (o.params === undefined) return `"params" is missing.`;
  if (o.result === undefined) return `"result" is missing.`;
  if (typeof o.dataVersion !== "string" || !o.dataVersion) return `"dataVersion" must be a non-empty string.`;
  if (typeof o.modelVersion !== "string" || !o.modelVersion) return `"modelVersion" must be a non-empty string.`;
  if (typeof o.createdAt !== "number" || !Number.isInteger(o.createdAt) || o.createdAt < 0) return `"createdAt" must be a Unix timestamp in seconds.`;
  return null;
}

/** A Solana transaction signature: 64 bytes in base58 (87-88 chars; allow 64-90 for leading-zero edge cases). */
export function isTxSignature(s: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s.trim());
}
