import { NextResponse } from "next/server";
import { placeholderSurvival } from "@/lib/solana/placeholders";

// TODO(wire): replace with core Kaplan-Meier over the cached graveyard.
export async function GET() {
  return NextResponse.json({ placeholder: true, points: placeholderSurvival() });
}
