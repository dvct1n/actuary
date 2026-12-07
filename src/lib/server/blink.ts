// Solana Actions / Blink support for the Risk Card (server only). Devnet only.
import { PublicKey, Transaction } from "@solana/web3.js";
import { createActionHeaders } from "@solana/actions";
import { canonicalJson, receiptHash } from "@/lib/core";
import type { ReceiptPayload } from "@/lib/types";
import { buildReceiptTx, memoText } from "@/lib/solana/receipt-client";
import { getDataMeta, getModel } from "./dataset";
import { DEFAULT_BANKROLL_USD, DEFAULT_SIZE_USD, buildLiveRiskCard, usdParamError, type RiskCardResponse } from "./riskcard";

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

const cache = new Map<string, { at: number; v: Promise<RiskCardResponse> }>();
const TTL_MS = 60_000;

/** Risk card with a 60s cache so GET + icon + POST of one Blink view share one set of CoinGecko calls. */
export function getCard(q: CardQuery): Promise<RiskCardResponse> {
  const key = `${q.pool}|${q.sizeUsd}|${q.bankrollUsd}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
  const v = (async () => {
    const [model, ds] = await Promise.all([getModel(), getDataMeta()]);
    return buildLiveRiskCard(q.pool, q.sizeUsd, q.bankrollUsd, model, ds.dataVersion);
  })();
  cache.set(key, { at: Date.now(), v });
  v.catch(() => cache.delete(key));
  if (cache.size > 200) cache.delete(cache.keys().next().value as string);
  return v;
}

/**
 * Same payload shape the /risk page hands to the receipts page. createdAt is injected by the caller; the Blink
 * passes the card's own data timestamp (r.live.asOf), not the wall clock at POST time, so the payload is a pure
 * function of the card and the POST response can hand back exactly what was hashed.
 */
export function riskCardReceiptPayload(q: CardQuery, r: RiskCardResponse, createdAt: number): ReceiptPayload {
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

/** Latest devnet blockhash via plain JSON-RPC over global fetch (honors the proxy env; no web3.js socket stack). */
export async function devnetBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
  const res = await fetch(DEVNET_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment: "finalized" }] }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`devnet RPC HTTP ${res.status}`);
  const j = (await res.json()) as { result?: { value?: { blockhash: string; lastValidBlockHeight: number } }; error?: { message: string } };
  const v = j.result?.value;
  if (!v) throw new Error(`devnet RPC error: ${j.error?.message ?? "no blockhash"}`);
  return v;
}

export interface ReceiptTx {
  tx: Transaction;
  memo: string;
  hash: string;
  payload: ReceiptPayload;
  /** canonicalJson(payload): the exact string whose sha256 is in the memo. */
  canonical: string;
}

export async function buildReceiptTransaction(q: CardQuery, r: RiskCardResponse, payer: PublicKey): Promise<ReceiptTx> {
  const payload = riskCardReceiptPayload(q, r, r.live.asOf);
  const canonical = canonicalJson(payload);
  const hash = receiptHash(payload);
  const tx = buildReceiptTx(payer, "riskcard", hash);
  const bh = await devnetBlockhash();
  tx.feePayer = payer;
  tx.recentBlockhash = bh.blockhash;
  tx.lastValidBlockHeight = bh.lastValidBlockHeight;
  return { tx, memo: memoText("riskcard", hash), hash, payload, canonical };
}

export const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;

/** One-line verdict + death text for the Blink and its OG image (n/a for both-major pools, reasons when not OK). */
export function cardSummaryText(r: RiskCardResponse, sizeUsd: number): string {
  const c = r.card;
  const reasons = c.verdictReasons.length ? ` ${c.verdictReasons.join("; ")}.` : "";
  const death = c.death
    ? `P(pool death) 1d ${pct(c.death.p1d)} / 7d ${pct(c.death.p7d)} / 30d ${pct(c.death.p30d)}.`
    : "P(pool death) n/a: both sides are majors/stablecoins, so the verdict uses cost and size only.";
  const silent = c.poolState.status === "silent" || c.poolState.status === "migrated"
    ? " The model under-predicts death for silent pools."
    : c.poolState.status === "dead" ? " Pool already dead: the model's probabilities do not apply." : "";
  return (
    `Verdict ${c.verdict.toUpperCase()}.${reasons} ${death}${silent} ` +
    `Slippage for $${sizeUsd.toLocaleString("en-US")}: ${c.slippagePct.toFixed(2)}% on ${c.pool.name} (${c.pool.dex}).`
  );
}
