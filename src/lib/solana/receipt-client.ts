import { Buffer } from "buffer";
import {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import type { ReceiptPayload } from "@/lib/types";
import { MEMO_PROGRAM_ID } from "./config";

/**
 * NOTE: canonicalize() + sha256Hex() MUST produce the same output as
 * src/lib/core/receipt.ts (sorted keys, no whitespace, JSON.stringify scalars,
 * undefined object members dropped). If core changes, change this too, then
 * replace this file's hashing with a re-export from core.
 */
export function canonicalize(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map((x) => canonicalize(x)).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalize(o[k])}`)
    .join(",")}}`;
}

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s) as BufferSource);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashPayload(p: ReceiptPayload | unknown): Promise<string> {
  return sha256Hex(canonicalize(p));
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
