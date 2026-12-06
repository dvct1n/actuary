import { NextResponse } from "next/server";
import { placeholderBacktest } from "@/lib/solana/placeholders";

// TODO(wire): core.runBacktest(params) on the cached graveyard dataset.
export async function POST(req: Request) {
  let params: Record<string, number | string | boolean>;
  try {
    params = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  return NextResponse.json({ placeholder: true, result: placeholderBacktest(params) });
}
