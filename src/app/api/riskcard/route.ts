import { NextResponse } from "next/server";
import { placeholderRiskCard } from "@/lib/solana/placeholders";

// TODO(wire): coingecko pool fetch -> core.buildRiskCard(pool, sizeUsd).
export async function GET(req: Request) {
  const u = new URL(req.url);
  const pool = u.searchParams.get("pool");
  const sizeUsd = Number(u.searchParams.get("sizeUsd") ?? "100");
  if (!pool) return NextResponse.json({ error: "pool required" }, { status: 400 });
  if (!(sizeUsd > 0)) return NextResponse.json({ error: "sizeUsd must be > 0" }, { status: 400 });
  return NextResponse.json({ placeholder: true, card: placeholderRiskCard(pool, sizeUsd) });
}
