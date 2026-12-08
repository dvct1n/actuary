import { NextResponse } from "next/server";
import { CoinGeckoError } from "@/lib/coingecko";
import { UnsupportedTokenError, getPerps, getXStocks, type PerpsResponse, type XStocksResponse } from "@/lib/server/hedge";
import { ResponseCache, cdnHeaders, upstreamMessage, type CacheResult } from "@/lib/server/response-cache";

/** 60 s fresh, last good panel up to 30 min when CoinGecko fails. A perps panel with failed venues is not stored. */
const perpsCache = new ResponseCache<PerpsResponse>(60_000, 30 * 60_000);
const xstocksCache = new ResponseCache<XStocksResponse>(60_000, 30 * 60_000);
const notUnsupported = (e: unknown) => !(e instanceof UnsupportedTokenError);
const allVenues = (v: PerpsResponse) => v.coverage.venuesFailed.length === 0;

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * GET /api/hedge?panel=perps|xstocks|all&token=SOL&notionalUsd=1000&days=30&side=short
 * Perp funding/basis per venue and xStock premium/discount, live from CoinGecko.
 */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const panel = u.searchParams.get("panel") ?? "all";
  const token = (u.searchParams.get("token") ?? "SOL").trim().toUpperCase();
  const notionalUsd = Number(u.searchParams.get("notionalUsd") ?? "1000");
  const days = Number(u.searchParams.get("days") ?? "30");
  const side = u.searchParams.get("side") === "long" ? "long" : "short";
  if (!["perps", "xstocks", "all"].includes(panel)) return NextResponse.json({ error: "panel must be perps, xstocks or all" }, { status: 400 });
  if (!/^[A-Z0-9]{1,12}$/.test(token)) return NextResponse.json({ error: "invalid token" }, { status: 400 });
  if (!(Number.isFinite(notionalUsd) && notionalUsd > 0 && notionalUsd <= 1e9)) return NextResponse.json({ error: "notionalUsd must be a finite number in (0, 1e9]" }, { status: 400 });
  if (!(Number.isFinite(days) && days >= 1 && days <= 3650)) return NextResponse.json({ error: "days must be in [1, 3650]" }, { status: 400 });
  try {
    const [perps, xstocks] = await Promise.all([
      panel !== "xstocks"
        ? perpsCache.get(`${token}|${notionalUsd}|${days}|${side}`, () => getPerps(token, notionalUsd, days, side), notUnsupported, allVenues)
            .then((v) => ({ ok: true as const, v })).catch((e) => ({ ok: false as const, e }))
        : null,
      panel !== "perps" ? xstocksCache.get("all", () => getXStocks()).then((v) => ({ ok: true as const, v })).catch((e) => ({ ok: false as const, e })) : null,
    ]);
    if (perps && !perps.ok && perps.e instanceof UnsupportedTokenError) {
      return NextResponse.json({ error: perps.e.message, tokens: perps.e.tokens }, { status: 400 });
    }
    const err = (e: unknown) => (e instanceof CoinGeckoError ? upstreamMessage(e.status) : e instanceof Error ? e.message : "failed");
    // Anything less than two fresh, complete panels (an error, a stale fallback, failed venues) is not cached at the CDN.
    const results = [perps, xstocks].filter((x) => x !== null);
    const complete = results.every((x) => x.ok && x.v.status !== "stale" && x.v.stored !== false);
    const served = (x: { ok: true; v: CacheResult<unknown> }) => ({ status: x.v.status, computedAt: x.v.computedAt });
    return NextResponse.json(
      {
        perps: perps?.ok ? perps.v.value : undefined,
        perpsServed: perps?.ok ? served(perps) : undefined,
        perpsError: perps && !perps.ok ? err(perps.e) : undefined,
        xstocks: xstocks?.ok ? xstocks.v.value : undefined,
        xstocksServed: xstocks?.ok ? served(xstocks) : undefined,
        xstocksError: xstocks && !xstocks.ok ? err(xstocks.e) : undefined,
      },
      { headers: complete ? cdnHeaders(120, 600) : { "cache-control": "no-store" } },
    );
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "failed" }, { status: 500 });
  }
}
