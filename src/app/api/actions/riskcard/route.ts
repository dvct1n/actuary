import { NextResponse } from "next/server";
import { createPostResponse, type ActionError, type ActionGetResponse, type ActionPostRequest } from "@solana/actions";
import { CoinGeckoError } from "@/lib/coingecko";
import { upstreamMessage } from "@/lib/server/response-cache";
import { BadInputError, NotFoundError } from "@/lib/server/riskcard";
import { receiptVerifyUrl } from "@/lib/solana/receipt-draft";
import { errorResponse } from "@/lib/server/dataset";
import { NotDevnetError, blinkHeaders, buildReceiptTransaction, cardSummaryText, getCardCached, parseAccount, staleNote, parseCardQuery, siteUrl } from "@/lib/server/blink";

export const runtime = "nodejs";
export const maxDuration = 30;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: blinkHeaders });
}
function fail(message: string, status: number) {
  return json({ message } satisfies ActionError, status);
}
function mapError(e: unknown) {
  if (e instanceof BadInputError) return fail(e.message, 400);
  if (e instanceof NotFoundError) return fail(e.message, 404);
  if (e instanceof NotDevnetError) return fail(e.message, 503);
  if (e instanceof CoinGeckoError) return fail(upstreamMessage(e.status), 502);
  const { status, body } = errorResponse(e);
  return fail(body.error, status);
}

/** Solana Actions: GET returns the Action metadata (Blink card). */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const q = parseCardQuery(u);
  if ("error" in q) return fail(q.error, 400);
  try {
    const cr = await getCardCached(q);
    const r = cr.value;
    const stale = staleNote(cr);
    const base = siteUrl(req);
    const enc = encodeURIComponent(q.pool);
    // Same query for the icon, the transaction and the full card, so the image shows the numbers the text describes.
    const qs = `pool=${enc}&sizeUsd=${q.sizeUsd}&bankrollUsd=${q.bankrollUsd}`;
    const sym = r.baseToken.symbol;
    const c = r.card;
    const body: ActionGetResponse = {
      type: "action",
      icon: `${base}/api/og/riskcard?${qs}`,
      title: `Actuary Risk Card: ${sym}`,
      description:
        `${stale ? `${stale} ` : ""}${cardSummaryText(r, q.sizeUsd)} ` +
        `Data ${c.dataVersion.slice(0, 12)}, model ${c.modelVersion}. Data: CoinGecko. Devnet receipt only; not financial advice.`,
      label: "Write receipt on devnet",
      links: {
        actions: [
          { type: "transaction", label: "Write receipt on devnet", href: `/api/actions/riskcard?${qs}` },
          { type: "external-link", label: "Open full risk card", href: `${base}/risk?${qs}` },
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
  let body: unknown;
  try {
    body = (await req.json()) as ActionPostRequest;
  } catch {
    return fail("Invalid request body: expected JSON {\"account\": \"<base58 public key>\"}.", 400);
  }
  const acc = parseAccount(body);
  if ("error" in acc) return fail(acc.error, 400);
  const payer = acc.account;
  try {
    const cr = await getCardCached(q);
    const r = cr.value;
    const stale = staleNote(cr);
    const { tx, memo, hash, canonical } = await buildReceiptTransaction(q, r, payer);
    const verifyUrl = receiptVerifyUrl(siteUrl(req), canonical);
    const res = await createPostResponse({
      fields: {
        type: "transaction",
        transaction: tx,
        message:
          `${stale ? `${stale} ` : ""}Devnet receipt for the ${r.baseToken.symbol} risk card (verdict ${r.card.verdict}). Memo: ${memo.slice(0, 30)}... = sha256 of the canonical card payload ` +
          `(data as of ${new Date(r.live.asOf * 1000).toISOString().slice(0, 19)}Z). Verify it with this exact payload: ${verifyUrl}`,
      },
    });
    // Extra fields (ignored by Blink clients): the exact hashed payload, so the receipt can be checked on /receipts.
    return json({ ...res, receipt: { hash, memo, payload: canonical, verifyUrl } });
  } catch (e) {
    return mapError(e);
  }
}
