import { NextResponse } from "next/server";
import { CoinGeckoError } from "@/lib/coingecko";
import { errorResponse, getModel } from "@/lib/server/dataset";
import { buildAutopsy } from "@/lib/server/autopsy";

export const runtime = "nodejs";
export const maxDuration = 60;

/** GET /api/autopsy?wallet=<solana address>&days=30 */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const wallet = u.searchParams.get("wallet")?.trim();
  const days = Math.min(30, Math.max(1, Math.floor(Number(u.searchParams.get("days") ?? "30")) || 30));
  if (!wallet || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) {
    return NextResponse.json({ error: "wallet must be a base58 Solana address" }, { status: 400 });
  }
  try {
    return NextResponse.json(await buildAutopsy(wallet, days, await getModel()));
  } catch (e) {
    if (e instanceof CoinGeckoError) {
      return NextResponse.json({ error: `CoinGecko request failed (HTTP ${e.status || "network"})` }, { status: 502 });
    }
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}
