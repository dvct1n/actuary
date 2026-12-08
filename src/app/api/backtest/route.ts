import { NextResponse } from "next/server";
import { BACKTEST_GRID } from "@/lib/backtest-grid";
import { MAX_SWEEP, SweepTooLargeError, ignoredTopLevel, liveSingle, liveSweep, parseBacktestBody } from "@/lib/server/backtest-live";
import { errorResponse, hasRawSnapshot } from "@/lib/server/dataset";
import { precomputedDescription, precomputedSingle, precomputedSweep } from "@/lib/server/precomputed";
import { getBacktestStats } from "@/lib/server/backtest-stats";
import { cdnHeaders } from "@/lib/server/response-cache";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * GET /api/backtest: which mode the backtester runs in.
 *   live         raw snapshot on disk (local, after scripts/build-dataset.ts): any parameters, computed per request.
 *   precomputed  no raw snapshot (the hosted app): parameters snap to the grid in data/precomputed.
 */
export async function GET() {
  try {
    // stats: bootstrap intervals and multiple-testing results from data/models/stats-latest.json (scripts/stats.ts), or null.
    const stats = await getBacktestStats();
    if (await hasRawSnapshot()) return NextResponse.json({ mode: "live", grid: BACKTEST_GRID, maxSweep: MAX_SWEEP, stats });
    return NextResponse.json({ ...(await precomputedDescription()), stats }, { headers: cdnHeaders(3600, 86_400) }); // static per deploy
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
  const parsed = parseBacktestBody(raw as Record<string, unknown>);
  if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { ui, sweep: sw, unknownKeys } = parsed;
  const ignored = unknownKeys.map((k) => `${k} ignored (not a backtest parameter)`);

  try {
    const t0 = Date.now();
    let out: Record<string, unknown>;
    const live = await hasRawSnapshot();
    ignored.push(...ignoredTopLevel(ui, sw, live ? "live" : "precomputed"));
    if (live) {
      if (sw?.exits.length) ignored.push("sweep.exits ignored in live mode (sweep tpPct / slPct instead)");
      out = { mode: "live", ...(sw ? await liveSweep(ui, sw) : await liveSingle(ui)), ...(ignored.length ? { ignored } : {}) };
    }
    else out = sw ? await precomputedSweep(ui, sw, ignored) : await precomputedSingle(ui, ignored);
    return NextResponse.json({ ...out, elapsedMs: Date.now() - t0 });
  } catch (e) {
    if (e instanceof SweepTooLargeError) return NextResponse.json({ error: e.message }, { status: 400 });
    const { status, body: b } = errorResponse(e);
    return NextResponse.json(b, { status });
  }
}
