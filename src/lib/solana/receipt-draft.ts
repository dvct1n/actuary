import type { ReceiptPayload } from "@/lib/types";

export const RECEIPT_DRAFT_KEY = "actuary:receipt-draft";

/** Stash a payload for /receipts to pick up (consumed once). */
export function saveReceiptDraft(p: ReceiptPayload): void {
  localStorage.setItem(RECEIPT_DRAFT_KEY, JSON.stringify(p, null, 2));
}

export function takeReceiptDraft(): string | null {
  const v = localStorage.getItem(RECEIPT_DRAFT_KEY);
  if (v !== null) localStorage.removeItem(RECEIPT_DRAFT_KEY);
  return v;
}

/** URL fragment key that carries a canonical receipt payload to /receipts (e.g. from a Blink POST response). */
export const RECEIPT_FRAGMENT_KEY = "payload";

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** base64url(UTF-8 JSON). Works on the server (Node >= 16) and in browsers. */
export function encodeReceiptFragment(json: string): string {
  return b64urlEncode(new TextEncoder().encode(json));
}

/** Inverse of encodeReceiptFragment; null if the fragment is not valid base64url UTF-8 JSON. */
export function decodeReceiptFragment(fragment: string): string | null {
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(b64urlDecode(fragment));
    JSON.parse(json);
    return json;
  } catch {
    return null;
  }
}

/** /receipts link that opens the Verify tab with `json` prefilled. */
export function receiptVerifyUrl(base: string, json: string): string {
  return `${base.replace(/\/+$/, "")}/receipts?tab=verify#${RECEIPT_FRAGMENT_KEY}=${encodeReceiptFragment(json)}`;
}
