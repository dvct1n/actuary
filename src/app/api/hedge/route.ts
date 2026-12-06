import { NextResponse } from "next/server";
import { CoinGeckoError } from "@/lib/coingecko";
import { getPerps, getXStocks } from "@/lib/server/hedge";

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
  if (!(notionalUsd > 0) || notionalUsd > 1e10) return NextResponse.json({ error: "notionalUsd must be > 0" }, { status: 400 });
  if (!(days > 0) || days > 3650) return NextResponse.json({ error: "days must be in (0, 3650]" }, { status: 400 });
  try {
    const [perps, xstocks] = await Promise.all([
      panel !== "xstocks" ? getPerps(token, notionalUsd, days, side).then((v) => ({ ok: true as const, v })).catch((e) => ({ ok: false as const, e })) : null,
      panel !== "perps" ? getXStocks().then((v) => ({ ok: true as const, v })).catch((e) => ({ ok: false as const, e })) : null,
    ]);
    const err = (e: unknown) => (e instanceof CoinGeckoError ? `CoinGecko request failed (HTTP ${e.status || "network"})` : e instanceof Error ? e.message : "failed");
    return NextResponse.json({
      perps: perps?.ok ? perps.v : undefined,
      perpsError: perps && !perps.ok ? err(perps.e) : undefined,
      xstocks: xstocks?.ok ? xstocks.v : undefined,
      xstocksError: xstocks && !xstocks.ok ? err(xstocks.e) : undefined,
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "failed" }, { status: 500 });
  }
}
