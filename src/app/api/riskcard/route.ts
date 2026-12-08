import { NextResponse } from "next/server";
import { CoinGeckoError } from "@/lib/coingecko";
import { errorResponse } from "@/lib/server/dataset";
import { BadInputError, NotFoundError } from "@/lib/server/riskcard";
import { getCardCached, parseCardQuery } from "@/lib/server/blink";
import { cdnHeaders, upstreamMessage } from "@/lib/server/response-cache";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/riskcard?pool=<pool address or token mint>&sizeUsd=25&bankrollUsd=1000 (defaults)
 * Shares the 60 s card cache with the Blink; the CDN serves repeats for 60 s. `served` says whether the card is fresh,
 * from cache, or a stale fallback (the last good card, when a live source failed).
 */
export async function GET(req: Request) {
  const q = parseCardQuery(new URL(req.url));
  if ("error" in q) return NextResponse.json({ error: q.error }, { status: 400 });
  try {
    const r = await getCardCached(q);
    return NextResponse.json(
      { ...r.value, served: { status: r.status, computedAt: r.computedAt, ...(r.staleReason ? { staleReason: publicReason(r.staleReason) } : {}) } },
      { headers: cdnHeaders(60, 300, r) },
    );
  } catch (e) {
    if (e instanceof BadInputError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof NotFoundError) return NextResponse.json({ error: e.message }, { status: 404 });
    if (e instanceof CoinGeckoError) {
      // Do not echo the upstream URL/body; just status class.
      return NextResponse.json({ error: upstreamMessage(e.status) }, { status: 502 });
    }
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}

/** A stale card's reason without upstream URLs. */
function publicReason(msg: string): string {
  const m = /HTTP (\d{3})/.exec(msg);
  return m ? `live data request failed (HTTP ${m[1]})` : "live data request failed";
}
