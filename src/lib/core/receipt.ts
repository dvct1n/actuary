// Canonical JSON + SHA-256, so receipts / model versions / data versions are reproducible.
import type { PoolRecord, ReceiptPayload } from "../types";

/** Round to 1e-10 so float noise does not change hashes. -0 -> 0; NaN/Infinity -> null (as JSON does). */
export function canonicalNumber(x: number): number | null {
  if (!Number.isFinite(x)) return null;
  const r = Math.abs(x) < 1e11 ? Number(x.toFixed(10)) : x; // above 1e11 the 1e-10 digit is below float precision anyway
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Canonical JSON: object keys sorted (by UTF-16 code unit), no whitespace,
 * numbers rounded to 1e-10. undefined / functions are dropped from objects
 * (null inside arrays), like JSON.stringify. Objects with toJSON (e.g. Date) use it.
 */
export function canonicalJson(value: unknown): string {
  return ser(value, true) ?? "null";
}

function ser(v: unknown, inArray: boolean): string | undefined {
  if (v === null) return "null";
  if (typeof v === "object" && typeof (v as { toJSON?: unknown }).toJSON === "function") {
    return ser((v as { toJSON: () => unknown }).toJSON(), inArray);
  }
  switch (typeof v) {
    case "number": {
      const n = canonicalNumber(v);
      return n === null ? "null" : JSON.stringify(n);
    }
    case "bigint":
      return JSON.stringify(v.toString());
    case "string":
    case "boolean":
      return JSON.stringify(v);
    case "undefined":
    case "function":
    case "symbol":
      return inArray ? "null" : undefined;
    case "object": {
      // Array.from visits holes too (map skips them), so [1, , 3] -> [1,null,3] like JSON.stringify.
      if (Array.isArray(v)) return "[" + Array.from(v, (x) => ser(x, true) ?? "null").join(",") + "]";
      const obj = v as Record<string, unknown>;
      const parts: string[] = [];
      for (const k of Object.keys(obj).sort()) {
        const s = ser(obj[k], false);
        if (s !== undefined) parts.push(JSON.stringify(k) + ":" + s);
      }
      return "{" + parts.join(",") + "}";
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- canonical JSON v2 (receipts)
// v1 (canonicalJson above) rounds numbers to 1e-10 and maps NaN/Infinity to null, so two payloads that differ below
// 1e-10 (or Infinity vs null) hash the same. That is fine for model/data version ids, but not for tamper-evident
// receipts. v2 writes every number exactly (JS shortest round-trip, String(n)) and refuses non-finite numbers.
// New memos are actuary:v2:...; actuary:v1:... memos still verify with the v1 rules (1e-10 resolution).

export type ReceiptVersion = 1 | 2;
/** Version used for new receipts. */
export const RECEIPT_VERSION: ReceiptVersion = 2;

export class NonFiniteNumberError extends Error {}

/**
 * Canonical JSON v2: object keys sorted (UTF-16 code units), no whitespace, numbers as the shortest string that
 * round-trips (JSON.stringify(n), = String(n) for finite n), -0 -> 0. NaN / Infinity throw NonFiniteNumberError.
 * undefined / functions are dropped from objects (null in arrays); toJSON is honoured, like canonicalJson.
 */
export function canonicalJsonV2(value: unknown): string {
  return ser2(value, true, "$") ?? "null";
}

function ser2(v: unknown, inArray: boolean, path: string): string | undefined {
  if (v === null) return "null";
  if (typeof v === "object" && typeof (v as { toJSON?: unknown }).toJSON === "function") {
    return ser2((v as { toJSON: () => unknown }).toJSON(), inArray, path);
  }
  switch (typeof v) {
    case "number":
      if (!Number.isFinite(v)) throw new NonFiniteNumberError(`${path} is ${String(v)}: receipts only hash finite numbers`);
      return Object.is(v, -0) ? "0" : JSON.stringify(v);
    case "bigint":
      return JSON.stringify(v.toString());
    case "string":
    case "boolean":
      return JSON.stringify(v);
    case "undefined":
    case "function":
    case "symbol":
      return inArray ? "null" : undefined;
    case "object": {
      if (Array.isArray(v)) return "[" + Array.from(v, (x, i) => ser2(x, true, `${path}[${i}]`) ?? "null").join(",") + "]";
      const obj = v as Record<string, unknown>;
      const parts: string[] = [];
      for (const k of Object.keys(obj).sort()) {
        const s = ser2(obj[k], false, `${path}.${k}`);
        if (s !== undefined) parts.push(JSON.stringify(k) + ":" + s);
      }
      return "{" + parts.join(",") + "}";
    }
  }
  return undefined;
}

/** Canonical receipt string for a memo version (v1: canonicalJson with 1e-10 rounding; v2: exact). */
export function canonicalReceipt(value: unknown, version: ReceiptVersion = RECEIPT_VERSION): string {
  return version === 1 ? canonicalJson(value) : canonicalJsonV2(value);
}

// ---------------------------------------------------------------- SHA-256
// Pure-TS FIPS 180-4 implementation: synchronous and isomorphic (server, edge, browser).
// Tests cross-check it against node:crypto.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

export function utf8Bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

/** SHA-256 of bytes (pure TS). */
export function sha256Bytes(msg: Uint8Array): Uint8Array {
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLen = msg.length * 8;
  const padLen = (((msg.length + 9 + 63) >> 6) << 6) as number;
  const buf = new Uint8Array(padLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(padLen - 4, bitLen >>> 0, false);
  const W = new Uint32Array(64);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = W[i - 15];
      const w2 = W[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i], false);
  return out;
}

/** Synchronous SHA-256 hex of a UTF-8 string. Works in Node, edge and browsers (pure TS). */
export function sha256Hex(s: string): string {
  return toHex(sha256Bytes(utf8Bytes(s)));
}

/** Async SHA-256 hex via Web Crypto (globalThis.crypto.subtle), falling back to the pure implementation. */
export async function sha256HexAsync(s: string): Promise<string> {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest("SHA-256", utf8Bytes(s) as BufferSource);
    return toHex(new Uint8Array(digest));
  }
  return sha256Hex(s);
}

/** sha256(canonicalJson(value)) - sync. */
export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/** sha256(canonicalJson(value)) - async (Web Crypto). Same output as hashCanonical. */
export function hashCanonicalAsync(value: unknown): Promise<string> {
  return sha256HexAsync(canonicalJson(value));
}

/** Receipt hash for the Memo program: sha256 hex of the canonical payload (v2 by default; v1 for old memos). */
export function receiptHash(payload: ReceiptPayload, version: ReceiptVersion = RECEIPT_VERSION): string {
  return sha256Hex(canonicalReceipt(payload, version));
}

export function receiptHashAsync(payload: ReceiptPayload | unknown, version: ReceiptVersion = RECEIPT_VERSION): Promise<string> {
  return sha256HexAsync(canonicalReceipt(payload, version));
}

/**
 * dataVersion = sha256 of canonical [[address, lastCandleT], ...] sorted by address.
 * lastCandleT is null for pools without candles. Order of `pools` does not matter.
 */
export function dataVersion(pools: Pick<PoolRecord, "address" | "candles">[]): string {
  const rows = pools
    .map((p) => {
      let last: number | null = null;
      for (const c of p.candles) if (last === null || c.t > last) last = c.t;
      return [p.address, last] as [string, number | null];
    })
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] ?? -1) - (b[1] ?? -1)));
  return sha256Hex(canonicalJson(rows));
}
