import { PublicKey, Transaction } from "@solana/web3.js";
import { MEMO_PROGRAM_ID } from "./config";

/** One rule of /actions.json (Solana Actions spec). */
export interface ActionsRule {
  pathPattern: string;
  apiPath: string;
}

/**
 * Match a path against an actions.json pattern: `*` is one path segment (captured as $1, $2, ...),
 * `**` is the rest of the path (any number of segments).
 */
export function matchPathPattern(pathname: string, pattern: string): string[] | null {
  const parts = pathname.split("/").filter(Boolean);
  const pat = pattern.split("/").filter(Boolean);
  const caps: string[] = [];
  for (let i = 0; i < pat.length; i++) {
    const p = pat[i];
    if (p === "**") {
      caps.push(parts.slice(i).join("/"));
      return caps;
    }
    if (i >= parts.length) return null;
    if (p === "*") caps.push(parts[i]);
    else if (p !== parts[i]) return null;
  }
  return parts.length === pat.length ? caps : null;
}

/** Apply the first matching rule. Query params of the page URL are carried over to the API URL. */
export function applyActionsRules(url: URL, rules: ActionsRule[]): URL | null {
  for (const r of rules) {
    const caps = matchPathPattern(url.pathname, r.pathPattern);
    if (!caps) continue;
    let api = r.apiPath;
    if (r.apiPath.includes("**") && r.pathPattern.includes("**")) {
      // Idempotent rule (e.g. /api/actions/** -> /api/actions/**): the path itself is the API path.
      // Rebuilt from its segments so a path like //host/x can never be read as another host.
      api = `/${url.pathname.split("/").filter(Boolean).join("/")}`;
    } else {
      caps.forEach((c, i) => { api = api.split(`$${i + 1}`).join(encodeURIComponent(c)); });
    }
    const out = new URL(api, url.origin);
    url.searchParams.forEach((v, k) => { if (!out.searchParams.has(k)) out.searchParams.set(k, v); });
    return out;
  }
  return null;
}

/**
 * Map a same-origin page URL to its Action API with the site's actions.json rules, and refuse any result
 * that is not on `origin` (the preview signs transactions, so it never talks to another site).
 */
export function resolveActionUrl(url: URL, rules: ActionsRule[], origin: string): { api: URL; rule: string } | { error: string } {
  if (url.origin !== origin) return { error: `This preview only opens Actuary's own Blinks (${origin}).` };
  for (const r of rules) {
    const api = applyActionsRules(url, [r]);
    if (!api) continue;
    if (api.origin !== origin) return { error: `This preview only opens Actuary's own Blinks (${origin}).` };
    return { api, rule: r.pathPattern };
  }
  return { error: "actions.json has no rule for that link, so it is not a Blink." };
}

/**
 * Normalise what a user pastes (a page URL, an Action URL, `solana-action:<url>`, or a dial.to link) into a URL.
 * Only URLs on `origin` are accepted: this preview signs transactions, so it never talks to another site.
 */
export function parseBlinkInput(input: string, origin: string): { url: URL } | { error: string } {
  let s = input.trim();
  if (!s) return { error: "Paste a Blink link, for example /risk/<pool>." };
  try {
    const maybeDial = new URL(s, origin);
    const inner = maybeDial.searchParams.get("action");
    if (inner && maybeDial.origin !== origin) s = inner;
  } catch { /* handled below */ }
  s = s.replace(/^solana-action:/, "");
  if (/^https?%3A/i.test(s)) { try { s = decodeURIComponent(s); } catch { /* keep as is */ } }
  let url: URL;
  try { url = new URL(s, origin); } catch { return { error: "That is not a valid link." }; }
  if (url.origin !== origin) return { error: `This preview only opens Actuary's own Blinks (${origin}).` };
  return { url };
}

export type TxCheck = { ok: true } | { ok: false; error: string };

/**
 * Before the wallet signs a transaction returned by an Action, check it is only what the Blink promises:
 * the connected wallet pays the fee, and every instruction is a Memo (no transfers, no other programs).
 */
export function checkReceiptTransaction(tx: Transaction, payer: PublicKey): TxCheck {
  if (!tx.feePayer || !tx.feePayer.equals(payer)) return { ok: false, error: "The transaction's fee payer is not your connected wallet." };
  if (!tx.instructions.length) return { ok: false, error: "The transaction has no instructions." };
  for (const ix of tx.instructions) {
    if (ix.programId.toBase58() !== MEMO_PROGRAM_ID) return { ok: false, error: `Unexpected program ${ix.programId.toBase58()}: a receipt must only use the Memo program.` };
    // Only the wallet may appear (as the memo signer). It shows as writable after a round trip because it pays the fee.
    for (const k of ix.keys) {
      if (!k.pubkey.equals(payer)) return { ok: false, error: "The memo instruction references an account other than your wallet." };
    }
  }
  return { ok: true };
}

/** The memo text of a receipt transaction (first Memo instruction). */
export function memoOf(tx: Transaction): string | null {
  const ix = tx.instructions.find((i) => i.programId.toBase58() === MEMO_PROGRAM_ID);
  return ix ? new TextDecoder().decode(ix.data) : null;
}

/** Readable text for anything thrown (Error, string, or a plain object such as an on-chain error). */
export function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try { return JSON.stringify(e) ?? String(e); } catch { return String(e); }
}

/**
 * True only when the wallet reports that the user rejected the request: EIP-1193 / wallet-standard code 4001,
 * or the wallets' own "User rejected ..." wording, on the error or its wrapped cause (wallet-adapter keeps it in `.error`).
 * A message that merely contains "denied" (e.g. an RPC "access denied") is not a cancel.
 */
export function isUserRejection(e: unknown, depth = 0): boolean {
  if (!e || typeof e !== "object" || depth > 3) return false;
  const o = e as { code?: unknown; message?: unknown; error?: unknown; cause?: unknown };
  if (o.code === 4001 || o.code === "ACTION_REJECTED") return true;
  if (typeof o.message === "string" && /\buser (rejected|denied|declined|cancell?ed|canceled)\b|\brejected the request\b|\brequest (was )?(rejected|cancell?ed) by (the )?user\b/i.test(o.message)) return true;
  return isUserRejection(o.error, depth + 1) || isUserRejection(o.cause, depth + 1);
}
