import { NextResponse } from "next/server";
import { CoinGeckoError } from "@/lib/coingecko";
import { errorResponse, getModel } from "@/lib/server/dataset";
import { BadInputError, NotFoundError, usdParamError } from "@/lib/server/riskcard";
import { buildLp } from "@/lib/server/lp";
import { ResponseCache, cdnHeaders, upstreamMessage } from "@/lib/server/response-cache";

/** 2 min fresh, last good result up to 30 min when CoinGecko fails; one computation for concurrent visitors. */
const lpCache = new ResponseCache<Awaited<ReturnType<typeof buildLp>>>(120_000, 30 * 60_000);
const isOutage = (e: unknown) => !(e instanceof BadInputError || e instanceof NotFoundError);

export const runtime = "nodejs";
export const maxDuration = 30;

/** GET /api/lp?pool=<pool address>&positionUsd=1000&days=30&recovery=0 */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const pool = u.searchParams.get("pool")?.trim();
  const positionUsd = Number(u.searchParams.get("positionUsd") ?? "1000");
  const days = Number(u.searchParams.get("days") ?? "30");
  const recovery = Number(u.searchParams.get("recovery") ?? "0");
  if (!pool || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool)) return NextResponse.json({ error: "pool must be a base58 pool address" }, { status: 400 });
  const bad = usdParamError("positionUsd", positionUsd);
  if (bad) return NextResponse.json({ error: bad }, { status: 400 });
  if (!(days >= 1 && days <= 365)) return NextResponse.json({ error: "days must be in [1, 365]" }, { status: 400 });
  if (!(recovery >= 0 && recovery <= 1)) return NextResponse.json({ error: "recovery must be in [0, 1]" }, { status: 400 });
  try {
    const r = await lpCache.get(`${pool}|${positionUsd}|${days}|${recovery}`, async () => buildLp(pool, positionUsd, days, recovery, await getModel()), isOutage);
    return NextResponse.json({ ...r.value, served: { status: r.status, computedAt: r.computedAt } }, { headers: cdnHeaders(120, 600, r) });
  } catch (e) {
    if (e instanceof BadInputError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof NotFoundError) return NextResponse.json({ error: e.message }, { status: 404 });
    if (e instanceof CoinGeckoError) return NextResponse.json({ error: upstreamMessage(e.status) }, { status: 502 });
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
