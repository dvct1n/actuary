import { NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";
import { createPostResponse, type ActionError, type ActionGetResponse, type ActionPostRequest } from "@solana/actions";
import { CoinGeckoError } from "@/lib/coingecko";
import { NotFoundError } from "@/lib/server/riskcard";
import { errorResponse } from "@/lib/server/dataset";
import { blinkHeaders, buildReceiptTransaction, getCard, parseCardQuery, pct, siteUrl } from "@/lib/server/blink";

export const runtime = "nodejs";
export const maxDuration = 30;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: blinkHeaders });
}
function fail(message: string, status: number) {
  return json({ message } satisfies ActionError, status);
}
function mapError(e: unknown) {
  if (e instanceof NotFoundError) return fail(e.message, 404);
  if (e instanceof CoinGeckoError) return fail(`CoinGecko request failed (HTTP ${e.status || "network"})`, 502);
  const { status, body } = errorResponse(e);
  return fail(body.error, status);
}

/** Solana Actions: GET returns the Action metadata (Blink card). */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const q = parseCardQuery(u);
  if ("error" in q) return fail(q.error, 400);
  try {
    const r = await getCard(q);
    const base = siteUrl(req);
    const enc = encodeURIComponent(q.pool);
    const sym = r.baseToken.symbol;
    const c = r.card;
    const body: ActionGetResponse = {
      type: "action",
      icon: `${base}/api/og/riskcard?pool=${enc}`,
      title: `Actuary Risk Card: ${sym}`,
      description:
        `Verdict ${c.verdict.toUpperCase()}. P(pool death) 1d ${pct(c.death.p1d)} / 7d ${pct(c.death.p7d)} / 30d ${pct(c.death.p30d)}. ` +
        `Slippage for $${q.sizeUsd.toLocaleString("en-US")}: ${c.slippagePct.toFixed(2)}% on ${c.pool.name} (${c.pool.dex}). ` +
        `Data ${c.dataVersion.slice(0, 12)}, model ${c.modelVersion}. Data: CoinGecko. Devnet receipt only; not financial advice.`,
      label: "Write receipt on devnet",
      links: {
        actions: [
          { type: "transaction", label: "Write receipt on devnet", href: `/api/actions/riskcard?pool=${enc}&sizeUsd=${q.sizeUsd}&bankrollUsd=${q.bankrollUsd}` },
          { type: "external-link", label: "Open full risk card", href: `${base}/risk?pool=${enc}` },
        ],
      },
    };
    return json(body);
  } catch (e) {
    return mapError(e);
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: blinkHeaders });
}

/** Solana Actions: POST builds an UNSIGNED devnet transaction with the Memo receipt; the wallet signs it. */
export async function POST(req: Request) {
  const u = new URL(req.url);
  const q = parseCardQuery(u);
  if ("error" in q) return fail(q.error, 400);
  let payer: PublicKey;
  try {
    const body = (await req.json()) as ActionPostRequest;
    payer = new PublicKey(body.account);
  } catch {
    return fail("Invalid request body: expected JSON {\"account\": \"<base58 public key>\"}.", 400);
  }
  try {
    const r = await getCard(q);
    const { tx, memo } = await buildReceiptTransaction(q, r, payer);
    const res = await createPostResponse({
      fields: {
        type: "transaction",
        transaction: tx,
        message: `Devnet receipt for the ${r.baseToken.symbol} risk card (verdict ${r.card.verdict}). Memo: ${memo.slice(0, 28)}... (sha256 of the card payload at ${new Date().toISOString().slice(0, 19)}Z).`,
      },
    });
    return json(res);
  } catch (e) {
    return mapError(e);
  }
}
