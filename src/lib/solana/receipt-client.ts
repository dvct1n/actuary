import { Buffer } from "buffer";
import {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import type { ReceiptPayload } from "@/lib/types";
import { RECEIPT_VERSION, receiptHashAsync, type ReceiptVersion } from "@/lib/core/receipt";
import { parseJsonStrict } from "@/lib/core/strict-json";
import { MEMO_PROGRAM_ID } from "./config";

// Hashing is shared with the server (src/lib/core/receipt.ts) so client and server receipts match byte for byte.
export { canonicalReceipt as canonicalize, sha256HexAsync as sha256Hex } from "@/lib/core/receipt";
export { RECEIPT_VERSION, type ReceiptVersion };

/** sha256 of the canonical payload for a memo version (default: the current version, v2). */
export async function hashPayload(p: ReceiptPayload | unknown, version: ReceiptVersion = RECEIPT_VERSION): Promise<string> {
  return receiptHashAsync(p, version);
}

export function memoText(kind: string, hash: string, version: ReceiptVersion = RECEIPT_VERSION): string {
  return `actuary:v${version}:${kind}:${hash}`;
}

/** actuary:v1|v2:<kind>:<sha256 hex> -> parts; null for anything else. */
export function parseMemo(text: string): { version: ReceiptVersion; kind: string; hash: string } | null {
  const m = /^actuary:v([12]):([a-z]+):([0-9a-f]{64})$/.exec(text.trim());
  return m ? { version: Number(m[1]) as ReceiptVersion, kind: m[2], hash: m[3] } : null;
}

export function buildMemoInstruction(payer: PublicKey, text: string): TransactionInstruction {
  return new TransactionInstruction({
    keys: [{ pubkey: payer, isSigner: true, isWritable: false }],
    programId: new PublicKey(MEMO_PROGRAM_ID),
    data: Buffer.from(new TextEncoder().encode(text)),
  });
}

export function buildReceiptTx(payer: PublicKey, kind: string, hash: string, version: ReceiptVersion = RECEIPT_VERSION): Transaction {
  return new Transaction().add(buildMemoInstruction(payer, memoText(kind, hash, version)));
}

/** Minimal shape of a parsed transaction that memo extraction reads (getParsedTransaction's result). */
export interface ParsedTxLike {
  meta: { err: unknown; logMessages?: string[] | null } | null;
  transaction: { message: { instructions: ({ program?: string; parsed?: unknown } | object)[] } };
}

export type MemoLookup =
  | { status: "not_found" }
  /** The transaction failed on-chain (meta.err): its memo was never written, so it is not a receipt. */
  | { status: "failed"; err: unknown }
  /** memo: the first actuary:v1/v2 memo, else the first memo of any kind (null if none). */
  | { status: "ok"; memo: string | null };

/** Memo of a parsed transaction: failed transactions are rejected; the first actuary receipt memo wins. */
export function memoFromParsedTx(tx: ParsedTxLike | null): MemoLookup {
  if (!tx) return { status: "not_found" };
  if (tx.meta?.err) return { status: "failed", err: tx.meta.err };
  const memos: string[] = [];
  for (const ix of tx.transaction.message.instructions) {
    const p = ix as { program?: string; parsed?: unknown };
    if (p.program === "spl-memo" && typeof p.parsed === "string") memos.push(p.parsed);
  }
  // Log fallback (e.g. a memo instruction the RPC did not parse).
  if (!memos.length) {
    for (const line of tx.meta?.logMessages ?? []) {
      const m = /Program log: Memo \(len \d+\): "(.*)"$/.exec(line);
      if (m) memos.push(m[1]);
    }
  }
  return { status: "ok", memo: memos.find((m) => parseMemo(m) !== null) ?? memos[0] ?? null };
}

/** Fetch a tx and return its receipt memo (see memoFromParsedTx). */
export async function fetchMemo(connection: Connection, signature: string): Promise<MemoLookup> {
  const tx = await connection.getParsedTransaction(signature, {
    maxSupportedTransactionVersion: 0,
    commitment: "confirmed",
  });
  return memoFromParsedTx(tx as ParsedTxLike | null);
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
  const bad = firstNonFinite(o, "$");
  if (bad) return `${bad} is not a finite number (e.g. 1e999 parses as Infinity); receipts only hash finite numbers.`;
  return null;
}

function firstNonFinite(v: unknown, path: string): string | null {
  if (typeof v === "number") return Number.isFinite(v) ? null : path;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const r = firstNonFinite(v[i], `${path}[${i}]`);
      if (r) return r;
    }
  } else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      const r = firstNonFinite(x, `${path}.${k}`);
      if (r) return r;
    }
  }
  return null;
}

/** Parse pasted receipt JSON: strict (duplicate keys rejected) and shape-checked. */
export function parseReceiptJson(text: string): { payload: ReceiptPayload } | { error: string } {
  let p: unknown;
  try {
    p = parseJsonStrict(text);
  } catch (e) {
    return { error: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  const bad = validateReceiptPayload(p);
  return bad ? { error: `Not a ReceiptPayload: ${bad}` } : { payload: p as ReceiptPayload };
}

export const V1_RESOLUTION_NOTE =
  "This is a v1 receipt: v1 hashes numbers rounded to 1e-10 (and NaN/Infinity as null), so edits smaller than 1e-10 are not detected. New receipts use v2, which hashes numbers exactly.";

/** Compare pasted receipt JSON with an on-chain memo. Pure: the memo is fetched by the caller. */
export async function verifyReceipt(json: string, memo: string): Promise<{ ok: boolean; text: string; version?: ReceiptVersion }> {
  const parsed = parseMemo(memo);
  if (!parsed) return { ok: false, text: `Memo is not an actuary:v1 / actuary:v2 receipt: ${memo}` };
  if (!(RECEIPT_KINDS as readonly string[]).includes(parsed.kind)) return { ok: false, text: `Memo kind "${parsed.kind}" is not a receipt kind (${RECEIPT_KINDS.join(", ")}).` };
  const r = parseReceiptJson(json);
  if ("error" in r) return { ok: false, text: r.error };
  if (r.payload.kind !== parsed.kind) {
    return { ok: false, text: `KIND MISMATCH: the memo is a "${parsed.kind}" receipt but the payload's kind is "${r.payload.kind}".` };
  }
  const hash = await hashPayload(r.payload, parsed.version);
  const note = parsed.version === 1 ? `\n${V1_RESOLUTION_NOTE}` : "";
  return hash === parsed.hash
    ? { ok: true, version: parsed.version, text: `MATCH (v${parsed.version}). on-chain ${parsed.hash}\nrecomputed ${hash}${note}` }
    : { ok: false, version: parsed.version, text: `MISMATCH (v${parsed.version}).\non-chain  ${parsed.hash}\nrecomputed ${hash}` };
}

/** A Solana transaction signature: 64 bytes in base58 (87-88 chars; allow 64-90 for leading-zero edge cases). */
export function isTxSignature(s: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s.trim());
}
