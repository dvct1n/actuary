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
