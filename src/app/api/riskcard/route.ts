import { NextResponse } from "next/server";
import { CoinGeckoError } from "@/lib/coingecko";
import { errorResponse, getDataMeta, getModel } from "@/lib/server/dataset";
import { BadInputError, DEFAULT_BANKROLL_USD, DEFAULT_SIZE_USD, NotFoundError, buildLiveRiskCard, usdParamError } from "@/lib/server/riskcard";

export const runtime = "nodejs";
export const maxDuration = 30;

/** GET /api/riskcard?pool=<pool address or token mint>&sizeUsd=25&bankrollUsd=1000 (defaults) */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const pool = u.searchParams.get("pool")?.trim();
  const sizeUsd = Number(u.searchParams.get("sizeUsd") ?? DEFAULT_SIZE_USD);
  const bankrollUsd = Number(u.searchParams.get("bankrollUsd") ?? DEFAULT_BANKROLL_USD);
  if (!pool || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool)) {
    return NextResponse.json({ error: "pool must be a base58 pool address or token mint" }, { status: 400 });
  }
  const bad = usdParamError("sizeUsd", sizeUsd) ?? usdParamError("bankrollUsd", bankrollUsd);
  if (bad) return NextResponse.json({ error: bad }, { status: 400 });
  try {
    const [model, ds] = await Promise.all([getModel(), getDataMeta()]);
    return NextResponse.json(await buildLiveRiskCard(pool, sizeUsd, bankrollUsd, model, ds.dataVersion));
  } catch (e) {
    if (e instanceof BadInputError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof NotFoundError) return NextResponse.json({ error: e.message }, { status: 404 });
    if (e instanceof CoinGeckoError) {
      // Do not echo the upstream URL/body; just status class.
      return NextResponse.json({ error: `CoinGecko request failed (HTTP ${e.status || "network"})` }, { status: 502 });
    }
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
