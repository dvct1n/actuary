// Solana Actions / Blink support for the Risk Card (server only). Devnet only.
import { PublicKey, Transaction } from "@solana/web3.js";
import { createActionHeaders } from "@solana/actions";
import { RECEIPT_VERSION, canonicalReceipt, receiptHash } from "@/lib/core";
import type { ReceiptPayload } from "@/lib/types";
import { DEVNET_GENESIS_HASH } from "@/lib/solana/config";
import { buildReceiptTx, memoText } from "@/lib/solana/receipt-client";
import { getDataMeta, getModel } from "./dataset";
import { BadInputError, DEFAULT_BANKROLL_USD, DEFAULT_SIZE_USD, NotFoundError, buildLiveRiskCard, usdParamError, type RiskCardResponse } from "./riskcard";
import { ResponseCache, type CacheResult } from "./response-cache";

export const DEVNET_RPC = process.env.ACTIONS_DEVNET_RPC_URL || "https://api.devnet.solana.com";
export const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export { DEFAULT_BANKROLL_USD, DEFAULT_SIZE_USD } from "./riskcard";

/** Public base URL for absolute links in Action responses. */
export function siteUrl(req?: Request): string {
  const env = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (env) return env.replace(/\/+$/, "");
  if (req) return new URL(req.url).origin;
  return "http://localhost:3000";
}

/** CORS + X-Action-Version / X-Blockchain-Ids (devnet). Superset of ACTIONS_CORS_HEADERS. */
export const blinkHeaders = createActionHeaders({ chainId: "devnet", actionVersion: "2.4" });

export interface CardQuery {
  pool: string;
  sizeUsd: number;
  bankrollUsd: number;
}

export function parseCardQuery(u: URL): CardQuery | { error: string } {
  const pool = u.searchParams.get("pool")?.trim() ?? "";
  if (!BASE58_RE.test(pool)) return { error: "Missing or invalid ?pool= (a Solana pool address or token mint)." };
  const sizeUsd = Number(u.searchParams.get("sizeUsd") ?? DEFAULT_SIZE_USD);
  const bankrollUsd = Number(u.searchParams.get("bankrollUsd") ?? DEFAULT_BANKROLL_USD);
  const bad = usdParamError("sizeUsd", sizeUsd) ?? usdParamError("bankrollUsd", bankrollUsd);
  if (bad) return { error: bad };
  return { pool, sizeUsd, bankrollUsd };
}

const cardCache = new ResponseCache<RiskCardResponse>(60_000, 30 * 60_000);

/** Bad input and unknown pools are answers, not outages: never replaced by a stale card. */
export function isOutage(e: unknown): boolean {
  return !(e instanceof BadInputError || e instanceof NotFoundError);
}

/**
 * Risk card shared by /api/riskcard, the Blink (GET + icon + POST of one view) and the OG image: fresh for 60 s, one
 * computation for concurrent visitors, and the last good card (up to 30 min old, marked stale) when CoinGecko or the
 * model data fail.
 */
export function getCardCached(q: CardQuery): Promise<CacheResult<RiskCardResponse>> {
  return cardCache.get(`${q.pool}|${q.sizeUsd}|${q.bankrollUsd}`, async () => {
    const [model, ds] = await Promise.all([getModel(), getDataMeta()]);
    return buildLiveRiskCard(q.pool, q.sizeUsd, q.bankrollUsd, model, ds.dataVersion);
  }, isOutage, isCompleteCard);
}

/** A card whose token pool list failed or came late is returned but not stored: the next request fetches the list. */
export function isCompleteCard(r: RiskCardResponse): boolean {
  return !/CoinGecko's pool list for the token/.test(r.card.tokenCostUnavailableReason ?? "");
}

/** One sentence for a stale card (shown in the Blink text), or "" when the card is current. */
export function staleNote(r: Pick<CacheResult<unknown>, "status" | "computedAt">): string {
  if (r.status !== "stale") return "";
  return `Live data is temporarily unavailable: this is the last good card, computed ${new Date(r.computedAt).toISOString().slice(11, 16)} UTC.`;
}


/**
 * Same payload shape the /risk page hands to the receipts page. createdAt is injected by the caller; the Blink
 * passes the card's own data timestamp (r.live.asOf), not the wall clock at POST time, so the payload is a pure
 * function of the card and the POST response can hand back exactly what was hashed.
 */
export function riskCardReceiptPayload(q: CardQuery, r: RiskCardResponse, createdAt: number): ReceiptPayload {
  // JSON round trip: exactly what /api/riskcard would send (NaN/Infinity -> null, undefined dropped), so the hashed
  // payload has only finite numbers and equals what the POST response hands back.
  return JSON.parse(JSON.stringify(riskCardReceiptPayloadRaw(q, r, createdAt))) as ReceiptPayload;
}

function riskCardReceiptPayloadRaw(q: CardQuery, r: RiskCardResponse, createdAt: number): ReceiptPayload {
  return {
    kind: "riskcard",
    params: {
      pool: q.pool,
      sizeUsd: r.sizeUsd,
      bankrollUsd: r.bankrollUsd,
      resolvedPool: r.card.pool.address,
      baseToken: r.baseToken.address,
      assumptions: r.assumptions,
      thresholds: r.thresholds,
    },
    dataVersion: r.card.dataVersion,
    modelVersion: r.card.modelVersion,
    result: { card: r.card, kelly: r.kelly },
    createdAt,
  };
}

async function rpc<T>(url: string, method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`devnet RPC HTTP ${res.status}`);
  const j = (await res.json()) as { result?: T; error?: { message: string } };
  if (j.result === undefined || j.result === null) throw new Error(`devnet RPC error: ${j.error?.message ?? `no result for ${method}`}`);
  return j.result;
}

/** The configured RPC is not Solana devnet (e.g. ACTIONS_DEVNET_RPC_URL points at mainnet): never build a tx for it. */
export class NotDevnetError extends Error {}

/** RPC URLs whose genesis hash was checked (the genesis of a cluster never changes). */
const verifiedDevnet = new Set<string>();

/** Throws NotDevnetError unless getGenesisHash of `url` is the devnet genesis hash. */
export async function assertDevnet(url: string = DEVNET_RPC): Promise<void> {
  if (verifiedDevnet.has(url)) return;
  const genesis = await rpc<string>(url, "getGenesisHash");
  if (genesis !== DEVNET_GENESIS_HASH) {
    throw new NotDevnetError(`The configured RPC is not Solana devnet (genesis ${genesis}); refusing to build a receipt transaction.`);
  }
  verifiedDevnet.add(url);
}

/**
 * Latest devnet blockhash via plain JSON-RPC over global fetch (honors the proxy env; no web3.js socket stack).
 * Checks the RPC's genesis hash first, so a misconfigured (e.g. mainnet) RPC is refused.
 */
export async function devnetBlockhash(url: string = DEVNET_RPC): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
  await assertDevnet(url);
  const r = await rpc<{ value?: { blockhash: string; lastValidBlockHeight: number } }>(url, "getLatestBlockhash", [{ commitment: "finalized" }]);
  if (!r.value) throw new Error("devnet RPC error: no blockhash");
  return r.value;
}

/** Blink POST body: {"account": "<base58 public key>"}. Returns the key or a user-facing error. */
export function parseAccount(body: unknown): { account: PublicKey } | { error: string } {
  const err = { error: 'Invalid request body: expected JSON {"account": "<base58 public key>"}.' };
  if (body === null || typeof body !== "object" || Array.isArray(body)) return err;
  const a = (body as { account?: unknown }).account;
  if (typeof a !== "string" || !BASE58_RE.test(a)) return err;
  try {
    const k = new PublicKey(a);
    return k.toBase58() === a ? { account: k } : err;
  } catch {
    return err;
  }
}

export interface ReceiptTx {
  tx: Transaction;
  memo: string;
  hash: string;
  payload: ReceiptPayload;
  /** canonicalReceipt(payload) (v2): the exact string whose sha256 is in the memo. */
  canonical: string;
}

export async function buildReceiptTransaction(q: CardQuery, r: RiskCardResponse, payer: PublicKey): Promise<ReceiptTx> {
  const payload = riskCardReceiptPayload(q, r, r.live.asOf);
  const canonical = canonicalReceipt(payload, RECEIPT_VERSION);
  const hash = receiptHash(payload, RECEIPT_VERSION);
  const tx = buildReceiptTx(payer, "riskcard", hash, RECEIPT_VERSION);
  const bh = await devnetBlockhash();
  tx.feePayer = payer;
  tx.recentBlockhash = bh.blockhash;
  tx.lastValidBlockHeight = bh.lastValidBlockHeight;
  return { tx, memo: memoText("riskcard", hash, RECEIPT_VERSION), hash, payload, canonical };
}

export const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;

/** One-line verdict + death text for the Blink and its OG image (n/a for both-major pools, reasons when not OK). */
export function cardSummaryText(r: RiskCardResponse, sizeUsd: number): string {
  const c = r.card;
  const reasons = c.verdictReasons.length ? ` ${c.verdictReasons.join("; ")}.` : "";
  const death = c.death
    ? `P(pool death) 1d ${pct(c.death.p1d)} / 7d ${pct(c.death.p7d)} / 30d ${pct(c.death.p30d)}.`
    : "P(pool death) n/a: both sides are majors/stablecoins, so the verdict uses cost and size only.";
  const st = c.poolState.status;
  const silent = st === "silent" || st === "migrated"
    ? c.death ? ` The pool has gone quiet: silence counts toward the 14-day inactivity rule, so read P(death 30d).` : " The pool has gone quiet."
    : st === "dead" ? " Pool already dead: the model's probabilities do not apply."
    : st === "crashed" ? " Dead by the crash rule but still trading: the model's probabilities are out of sample." : "";
  return (
    `Verdict ${c.verdict.toUpperCase()}.${reasons} ${death}${silent} ` +
    `Slippage for $${sizeUsd.toLocaleString("en-US")}: ${c.slippagePct.toFixed(2)}% on ${c.pool.name} (${c.pool.dex}), ` +
    `price impact ${c.priceImpactPct.toFixed(2)}% (${c.costSource === "jupiter" ? "live Jupiter quote" : "model estimate"}` +
    `${c.modelCost && c.costSource === "jupiter" ? `; model ${c.modelCost.priceImpactPct.toFixed(2)}%` : ""}).` +
    (c.sizing && c.sizing.status !== "dead" && c.sizing.status !== "not-applicable"
      ? c.sizing.fraction && c.sizing.fraction > 0
        ? ` Max size $${Math.round(c.maxSizeUsd).toLocaleString("en-US")} (empirical half-Kelly ${(c.sizing.fraction * 100).toFixed(1)}%).`
        : " Max size $0: no positive edge found historically for pools like this; any size is speculation."
      : "")
  );
}
