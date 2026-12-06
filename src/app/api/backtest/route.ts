import { NextResponse } from "next/server";
import { BACKTEST_GRID } from "@/lib/backtest-grid";
import { MAX_SWEEP, SweepTooLargeError, liveSingle, liveSweep, parseSweep, parseUi } from "@/lib/server/backtest-live";
import { errorResponse, hasRawSnapshot } from "@/lib/server/dataset";
import { precomputedDescription, precomputedSingle, precomputedSweep } from "@/lib/server/precomputed";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * GET /api/backtest: which mode the backtester runs in.
 *   live         raw snapshot on disk (local, after scripts/build-dataset.ts): any parameters, computed per request.
 *   precomputed  no raw snapshot (the hosted app): parameters snap to the grid in data/precomputed.
 */
export async function GET() {
  try {
    if (await hasRawSnapshot()) return NextResponse.json({ mode: "live", grid: BACKTEST_GRID, maxSweep: MAX_SWEEP });
    return NextResponse.json(await precomputedDescription());
  } catch (e) {
    const { status, body } = errorResponse(e);
    return NextResponse.json(body, { status });
  }
}

export async function POST(req: Request) {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return NextResponse.json({ error: "body must be a JSON object of backtest parameters" }, { status: 400 });
  }
  const body = raw as Record<string, unknown>;
  const ui = parseUi(body);
  const sw = parseSweep(body);

  try {
    const t0 = Date.now();
    let out: Record<string, unknown>;
    if (await hasRawSnapshot()) out = { mode: "live", ...(sw ? await liveSweep(ui, sw) : await liveSingle(ui)) };
    else out = sw ? await precomputedSweep(ui, sw) : await precomputedSingle(ui);
    return NextResponse.json({ ...out, elapsedMs: Date.now() - t0 });
  } catch (e) {
    if (e instanceof SweepTooLargeError) return NextResponse.json({ error: e.message }, { status: 400 });
    const { status, body: b } = errorResponse(e);
    return NextResponse.json(b, { status });
  }
}
