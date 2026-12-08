/**
 * Wallet Autopsy before / after: cold timing of the previous implementation (src/lib/server/autopsy.ts at --ref) and the
 * current one on the same wallets, and an equality check of their results.
 *
 *   NODE_USE_ENV_PROXY=1 npx tsx scripts/autopsy-compare.ts --wallets=<addr>,<addr> [--ref=399713a] [--days=30] [--lag-min=15]
 *
 * Per wallet: (1) the old code, live, every CoinGecko response recorded, its window ending --lag-min minutes ago; (2) the new code, live, cold caches (timing);
 * (3) the new code replayed against the old run's window (same asOf) with the recorded responses for every URL both
 * versions request (trades, pools/multi, daily candles) and live requests for the new minute-candle windows; its result must
 * equal (1) up to float summation order. Reports timings, request counts and any difference. Prints public addresses only.
 */
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getModel } from "../src/lib/server/dataset";
import { buildAutopsy, clearAutopsyCaches } from "../src/lib/server/autopsy";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const ROOT = process.cwd();
const REF = args.ref ?? "399713a";
const DAYS = Number(args.days ?? 30);
const WALLETS = (args.wallets ?? "F7p3dFrjRTbtRp8FRF6qHLomXbKRBzpvBLjtQcfcgmNe").split(",");

type Mode = "live" | "record" | "replay";
let mode: Mode = "live";
let calls = 0;
let replayed = 0;
const recorded = new Map<string, { status: number; body: string }>();
const realFetch = globalThis.fetch;
// The old code has no asOf parameter: its run sees the clock LAG minutes in the past, so every swap it prices is old enough
// that its minute candles are final (a swap of the last minute can gain its "next" candle between the two runs otherwise).
const LAG_SEC = Number(args["lag-min"] ?? 15) * 60;
const realNow = Date.now.bind(Date);
let clockOffsetMs = 0;
Date.now = () => realNow() + clockOffsetMs;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (mode === "replay" && recorded.has(url)) {
    replayed++;
    const r = recorded.get(url)!;
    return new Response(r.body, { status: r.status, headers: { "content-type": "application/json" } });
  }
  calls++;
  const res = await realFetch(input, init);
  if (mode === "record") {
    const body = await res.clone().text();
    recorded.set(url, { status: res.status, body });
  }
  return res;
}) as typeof fetch;

/** Differences between two JSON values; numbers equal within a relative 1e-9 (summation order). */
function diff(a: unknown, b: unknown, at = "$", out: string[] = []): string[] {
  if (out.length > 20) return out;
  if (typeof a === "number" && typeof b === "number") {
    if (!(a === b || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)))) out.push(`${at}: ${a} vs ${b}`);
  } else if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${at}: length ${a.length} vs ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) diff(a[i], b[i], `${at}[${i}]`, out);
  } else if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (at === "$.coverage" && k === "timeBudgetHit") continue;
      if (!(k in (b as object))) out.push(`${at}.${k}: missing in new`);
      else if (!(k in (a as object))) continue; // superset: new fields allowed
      else diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${at}.${k}`, out);
    }
  } else if (a !== b) out.push(`${at}: ${JSON.stringify(a)?.slice(0, 80)} vs ${JSON.stringify(b)?.slice(0, 80)}`);
  return out;
}

/** Sorted copy of the result for a run-order-independent comparison (priced swaps by size, then time). */
function canon(r: Awaited<ReturnType<typeof buildAutopsy>>) {
  const key = (x: { usd: number; t: number; pool: string }) => `${x.usd}|${x.t}|${x.pool}`;
  return { ...r, trades: [...r.trades].sort((a, b) => b.usd - a.usd || a.t - b.t || key(a).localeCompare(key(b))), summary: { ...r.summary, worst: r.summary.worst } };
}

async function main() {
  const src = execFileSync("git", ["show", `${REF}:src/lib/server/autopsy.ts`], { cwd: ROOT, encoding: "utf8" })
    .replaceAll('from "@/', `from "${ROOT}/src/`)
    .replaceAll('from "./dataset"', `from "${ROOT}/src/lib/server/dataset"`);
  const oldFile = path.join(os.tmpdir(), `autopsy-ref-${REF}.ts`);
  await writeFile(oldFile, src);
  const old = (await import(oldFile)) as { buildAutopsy: (w: string, d: number, m: unknown) => ReturnType<typeof buildAutopsy> };
  const model = await getModel();
  const rows: string[] = [];
  let failures = 0;
  for (const w of WALLETS) {
    recorded.clear();
    mode = "record";
    calls = 0;
    let t = Date.now();
    clockOffsetMs = -LAG_SEC * 1000;
    const a = await old.buildAutopsy(w, DAYS, model);
    clockOffsetMs = 0;
    const tOld = Date.now() - t;
    const callsOld = calls;
    mode = "live";
    calls = 0;
    clearAutopsyCaches();
    t = Date.now();
    const live = await buildAutopsy(w, DAYS, model);
    const tNew = Date.now() - t;
    const callsNew = calls;
    mode = "replay";
    calls = 0;
    replayed = 0;
    clearAutopsyCaches();
    const b = await buildAutopsy(w, DAYS, model, { asOf: a.asOf });
    mode = "live";
    const d = diff(canon(a), canon(b));
    // Swaps priced by one run only, with their age at asOf: a swap of the last minutes can gain its "next" minute candle
    // between the two runs (live data), which is not a difference of the method.
    const k = (x: { pool: string; t: number; usd: number }) => `${x.pool}|${x.t}|${x.usd}`;
    const ka = new Set(a.trades.map(k));
    const kb = new Set(b.trades.map(k));
    for (const x of a.trades) if (!kb.has(k(x))) d.push(`priced by old only: swap ${Math.round((a.asOf - x.t) / 60)} min before asOf`);
    for (const x of b.trades) if (!ka.has(k(x))) d.push(`priced by new only: swap ${Math.round((a.asOf - x.t) / 60)} min before asOf`);
    if (d.length) failures++;
    rows.push(
      `${w}: trades fetched ${a.coverage.fetched}, priced ${a.summary.swapsAnalyzed}, pools ${a.coverage.poolsEvaluated}/${a.coverage.poolsTotal} | old ${(tOld / 1000).toFixed(1)} s, ${callsOld} requests | new ${(tNew / 1000).toFixed(1)} s, ${callsNew} requests (live; priced ${live.summary.swapsAnalyzed}) | replay: ${replayed} recorded + ${calls} live requests, ${d.length ? `${d.length} DIFFERENCES` : "identical"}`,
    );
    for (const x of d) rows.push(`    ${x}`);
    console.log(rows.slice(-1 - d.length).join("\n"));
  }
  console.log(`\n${rows.join("\n")}`);
  if (failures) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
