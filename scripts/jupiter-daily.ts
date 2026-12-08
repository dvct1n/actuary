/**
 * Daily out-of-sample benchmark: re-quote a FIXED panel of held-out tokens on Jupiter's best route and score the CURRENT
 * frozen cost models against today's quotes (src/lib/bench/daily.ts). Usually run through `npm run bench:daily`
 * (scripts/bench-daily.ts), which stages the output and only touches the repo when every step passed.
 *
 *   NODE_USE_ENV_PROXY=1 npx tsx scripts/jupiter-daily.ts [--date=YYYY-MM-DD] [--out-dir=<staging dir>] [--scratch=<dir>]
 *   One-off panel build (2026-12-08, from the 2026-12-07 depth benchmark and its scratch CoinGecko cache):
 *   npx tsx scripts/jupiter-daily.ts --build-panel=1 --cg-cache=/tmp/quantB/cg-cache \
 *       --candidates=/tmp/quantB/tokens.json,/tmp/quantB/tokens-r2.json,/tmp/tok/tokens.json --single-band=-2.928657,2.470151
 *
 *       (plus --fresh=1 --cg-cache=/tmp/m3/panel-cg: a copy of that cache, topped up with fresh test-split tokens)
 *   Clean held-out flags (2026-12-08, offline from the cached pool lists; data/benchmarks/fitcal-pools.json):
 *   npx tsx scripts/jupiter-daily.ts --mark-panel=1 --cg-cache=/tmp/m3/panel-cg,/tmp/quantB/cg-cache,/tmp/m3/daily-2026-12-08/cg-cache \
 *       [--replace=<clean test-split mint>,...]
 *   Re-score a committed record with the clean filter from its run's scratch observations (no quote, no refit):
 *   npx tsx scripts/jupiter-daily.ts --rescore=/tmp/m3/daily-2026-12-08 --date=2026-12-08 --cg-cache=/tmp/m3/panel-cg,/tmp/quantB/cg-cache
 *
 * Held-out metrics score clean panel tokens only (no pool in a shipped model's fit / calibration set, on the panel's frozen
 * lists and on the day's list); the in-sample control tokens are scored apart (record.metricsInSample).
 *
 * Run: for each panel token, the CoinGecko token -> pools list (features of the learned-depth model, venues of the token-wide
 * model, deepest venue of the single-pool model), then Jupiter lite-api best-route quotes (quotes only, ~1 req/s): a $1 buy
 * and the matching $1 sell (references), and the panel's buy / sell sizes. Measured impact = 1 - rate / rate of the $1 quote
 * on the same side, as in scripts/jupiter-depth-benchmark.ts. Writes <out-dir>/<date>.json (aggregates only: metrics by
 * group and model, coverage, D_eff drift) and, on the first run, <out-dir>/deff-day1.json (per-token effective depth, kept
 * outside git in data/cache/daily/: it is derived from CoinGecko reserves). Raw quotes and pool lists stay in --scratch.
 *
 * Fails (exit 1, nothing written to --out-dir) when Jupiter keeps refusing after backoff (JupiterAbort), the request budget
 * is exhausted, CoinGecko fails for more than 20% of the panel, or fewer than half of the planned quotes came back.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CoinGeckoClient } from "../src/lib/coingecko";
import { getTokenPools, tokenPoolInputs, type TokenPoolsResponse } from "../src/lib/coingecko/token-pools";
import { indexIncluded, mapPool } from "../src/lib/coingecko";
import { IMPACT_CALIBRATION, LEARNED_DEPTH_CALIBRATION, TOKEN_IMPACT_CALIBRATION, depthFeatures, hash32, quantile, tokenVenues, type TokenDepthFeatures, type TokenVenue } from "../src/lib/core";
import {
  DAILY_REQUEST_BUDGET,
  PATHOLOGICAL_ROUND_TRIP,
  aggregateDay,
  deffAt10k,
  deffDrift,
  frozenModels,
  panelSizes,
  plannedQuotes,
  plannedRequests,
  predictAll,
  splitHeldOut,
  validatePanel,
  type DailyObs,
  type DailyPanel,
  type DailyRecord,
  type PanelEntry,
  type TokenClass,
} from "../src/lib/bench/daily";
import { JupiterAbort, JupiterQuoter, type RawQuote } from "../src/lib/bench/jupiter-quoter";
import { contamination, fitCalIndex, type FitCalPools, type FitCalSource } from "../src/lib/bench/fitcal";
import { cachedPoolAddresses, cachedTokenPools, poolAddresses } from "./lib/cg-cache";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const ROOT = process.cwd();
const DATE = args.date ?? new Date().toISOString().slice(0, 10);
const SCRATCH = args.scratch ?? path.join(os.tmpdir(), "actuary-daily", DATE);
const OUT_DIR = args["out-dir"] ?? path.join(ROOT, "data", "benchmarks", "daily");
const PANEL_FILE = path.join(ROOT, "data", "benchmarks", "daily-panel.json");
const BASELINE_FILE = path.join(ROOT, "data", "cache", "daily", "deff-day1.json");
const FITCAL_FILE = path.join(ROOT, "data", "benchmarks", "fitcal-pools.json");
const loadFitCal = async () => JSON.parse(await readFile(FITCAL_FILE, "utf8")) as FitCalPools;
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const cal = IMPACT_CALIBRATION;
const tcal = TOKEN_IMPACT_CALIBRATION;
const ldc = LEARNED_DEPTH_CALIBRATION;

const log = (m: string) => console.log(`[daily ${new Date().toISOString().slice(11, 19)}] ${m}`);

/** The token benchmark's split (scripts/jupiter-depth-benchmark.ts tokenSplit). */
const isTestToken = (mint: string) => hash32(`tok:${mint}`) % 100 >= 70;

function symbolOf(r: TokenPoolsResponse, mint: string): string {
  const idx = indexIncluded(r.included);
  for (const raw of r.data ?? []) {
    const p = mapPool(raw, "solana", idx);
    if (p.baseToken.address === mint) return p.baseToken.symbol;
    if (p.quoteToken.address === mint) return p.quoteToken.symbol;
  }
  return "";
}

/** Learned-depth features and token-wide venues from a token -> pools list (the live Risk Card's rules). */
function featuresOf(r: TokenPoolsResponse, mint: string, inputMint: string, nowSec: number): { f: TokenDepthFeatures | null; tw: TokenVenue[]; pools: string[] } {
  const pools = tokenPoolInputs(r, "solana");
  const f = depthFeatures(pools, mint, inputMint, cal, ldc.rules, nowSec);
  const tw = tokenVenues(pools, mint, inputMint, cal, {
    minReserveUsd: tcal.minReserveUsd,
    majorHopPct: tcal.majorHopPct,
    otherHopPct: tcal.otherHopPct,
    otherQuote: tcal.otherQuote,
    ...(tcal.minShareOfDeepest !== undefined ? { minShareOfDeepest: tcal.minShareOfDeepest } : {}),
  }).venues;
  return { f, tw, pools: poolAddresses(r) };
}

async function mapLimit<T, R>(xs: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, xs.length) }, async () => {
      while (next < xs.length) {
        const i = next++;
        out[i] = await fn(xs[i], i);
      }
    }),
  );
  return out;
}

// ---------------------------------------------------------------- panel build (one-off)

async function buildPanel() {
  const depth = JSON.parse(await readFile(path.join(ROOT, "data/benchmarks/jupiter-depth-2026-12-07.json"), "utf8")) as { tokens: Array<{ mint: string; split: string }> };
  const labelled = new Set(depth.tokens.map((t) => t.mint));
  const testMints = depth.tokens.filter((t) => t.split === "test").map((t) => t.mint);
  const cands: Array<{ mint: string; venues: number; totalReserveUsd: number; source: string }> = [];
  for (const f of (args.candidates ?? "").split(",").filter(Boolean)) cands.push(...(JSON.parse(await readFile(f, "utf8")) as typeof cands));
  // Hash-test candidates never quoted: in the test split, with a venue, not a fake single-venue megafilter listing.
  const extra = [...new Map(cands.filter((c) => isTestToken(c.mint) && !labelled.has(c.mint) && c.venues > 0 && !(c.source === "megafilter" && c.venues === 1 && c.totalReserveUsd > 1e7)).map((c) => [c.mint, c])).keys()];
  const cg = new CoinGeckoClient({ cacheDir: args["cg-cache"] ?? path.join(SCRATCH, "cg-cache"), cacheTtlSec: 60 * 86_400, maxRequestsPerMinute: 120 });
  // Fresh test-split tokens (never quoted, never fitted): base / quote tokens of today's megafilter pages, by volume and
  // transactions overall and for the DEX families the panel is thin in.
  if (args.fresh) {
    const seen = new Set([...labelled, ...extra, ...cands.map((c) => c.mint)]);
    const queries: Array<Record<string, string | number>> = [
      ...[1, 2, 3].map((page) => ({ sort: "h24_volume_usd_desc", page })),
      ...[1, 2].map((page) => ({ sort: "h24_tx_count_desc", page })),
      ...["meteora-damm-v2", "meteora", "pump-fun", "raydium-clmm", "orca"].flatMap((dexes) => [1, 2].map((page) => ({ dexes, sort: "h24_volume_usd_desc", page }))),
      // Liquid tokens (>= $1M in one pool) on the DLMM / DAMM v2 families.
      ...["meteora-damm-v2", "meteora"].flatMap((dexes) => [1, 2, 3].map((page) => ({ dexes, sort: "h24_volume_usd_desc", page, reserve_in_usd_min: 1_000_000 }))),
    ];
    for (const q of queries) {
      try {
        const resp = await cg.megafilter({ networks: "solana", reserve_in_usd_min: 20_000, h24_volume_usd_min: 1000, include: "base_token,quote_token,dex", ...q } as never, { ttlSec: 7 * 86_400 });
        const inc = indexIncluded(resp.included);
        for (const raw of resp.data ?? []) {
          const p = mapPool(raw, "solana", inc);
          for (const t of [p.baseToken.address, p.quoteToken.address])
            if (t !== SOL && t !== USDC && t !== "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" && isTestToken(t) && !seen.has(t)) {
              seen.add(t);
              extra.push(t);
            }
        }
      } catch (e) {
        log(`megafilter ${JSON.stringify(q)}: ${String(e).slice(0, 100)}`);
      }
    }
    log(`fresh test-split candidates: ${extra.length}`);
  }
  const fitcal = await loadFitCal();
  const fcIdx = fitCalIndex(fitcal);
  const describe = async (mint: string, origin: PanelEntry["origin"]): Promise<(PanelEntry & { total: number }) | null> => {
    const inputMint = mint === SOL ? USDC : SOL;
    const r = await getTokenPools(cg, "solana", mint, { ttlSec: 60 * 86_400 });
    const { f, pools } = featuresOf(r, mint, inputMint, Math.floor(Date.parse("2026-12-07T12:00:00Z") / 1000));
    if (!f) return null;
    // A fake listing (one venue holding more than $10M against a token of its own) is not a panel token.
    if (origin === "hash-test" && f.venues === 1 && f.totalReserveUsd > 1e7) return null;
    const c = contamination(pools, fcIdx);
    return {
      mint,
      symbol: symbolOf(r, mint),
      inputMint,
      family: f.deepest.family,
      class: f.totalReserveUsd >= 1e6 ? "liquid" : "long-tail",
      origin,
      ...panelSizes(mint, f.totalReserveUsd),
      pools: [...new Set(pools)].sort(),
      heldOut: c.clean ? "clean" : "in-sample",
      ...(c.clean ? {} : { inSampleVia: [...new Set(c.hits.flatMap((h) => h.sources))].sort() }),
      total: f.totalReserveUsd,
    };
  };
  const base = (await mapLimit(testMints, 4, (m) => describe(m, "depth-test"))).filter((x): x is NonNullable<typeof x> => !!x && x.buySizesUsd.length > 0);
  const pool = (await mapLimit(extra, 4, (m) => describe(m, "hash-test").catch(() => null))).filter((x): x is NonNullable<typeof x> => !!x && x.buySizesUsd.length > 0);
  // Top-up: round robin over (family, class) cells, the thinnest cell first, hash order inside a cell, up to the target.
  const TARGET = Number(args.target ?? 120);
  const PLAN_CAP = Number(args["plan-cap"] ?? 880);
  const entries = [...base];
  const cellOf = (e: PanelEntry) => `${e.family}|${e.class}`;
  const byCell = new Map<string, typeof pool>();
  for (const e of pool.sort((a, b) => hash32(`daily:${a.mint}`) - hash32(`daily:${b.mint}`))) byCell.set(cellOf(e), [...(byCell.get(cellOf(e)) ?? []), e]);
  while (entries.length < TARGET) {
    const counts = (c: string) => entries.filter((e) => cellOf(e) === c).length;
    const open = [...byCell.entries()].filter(([, xs]) => xs.length).sort((a, b) => counts(a[0]) - counts(b[0]) || a[0].localeCompare(b[0]));
    if (!open.length) break;
    const e = open[0][1].shift()!;
    if (plannedRequests([...entries, e]) > PLAN_CAP) continue;
    entries.push(e);
  }
  const band = (args["single-band"] ?? "").split(",").map(Number) as [number, number];
  if (band.length !== 2 || !band.every(Number.isFinite)) throw new Error("--single-band=lo,hi required");
  const cells: Record<string, number> = {};
  for (const e of entries) cells[cellOf(e)] = (cells[cellOf(e)] ?? 0) + 1;
  const panel: DailyPanel = {
    version: "daily-panel-2026-12-08",
    builtOn: "2026-12-08",
    description:
      "Fixed panel of held-out Solana tokens re-quoted daily on Jupiter's best route (scripts/jupiter-daily.ts). Family = DEX family of the deepest venue and class = liquid (total venue reserve >= $1M) or long-tail, both frozen from the CoinGecko pool lists of 2026-12-07 so the groups stay fixed.",
    selection: {
      depthTest: `all ${base.length} test tokens of data/benchmarks/jupiter-depth-2026-12-07.json with a venue (token split: test)`,
      hashTest: `${entries.length - base.length} more tokens of the same test split (hash of the mint), never quoted or fitted: candidates of the 2026-12-07 benchmarks${args.fresh ? " and base / quote tokens of the 2026-12-08 CoinGecko megafilter pages (by volume and transactions, and per DEX for the thin families)" : ""}, round robin over (family, class) cells, thinnest cell first, until ${TARGET} tokens or ${PLAN_CAP} planned requests`,
      sizes: "buys at $100 / $1k / $10k / $100k up to half the total venue reserve; sells at every other of those sizes (alternating by a hash of the mint)",
      cells,
    },
    singlePoolBand: { impact: band, provenance: "split-conformal 5% / 95% log-ratio quantiles of the single-pool model on the depth benchmark's calibration tokens (2026-12-07), as used in its held-out table" },
    sizesUsd: [100, 1000, 10_000, 100_000],
    plannedRequests: plannedRequests(entries),
    fitCalVersion: fitcal.version,
    entries: entries.map(({ total: _t, ...e }) => (void _t, e)),
  };
  const errs = validatePanel(panel);
  if (errs.length) throw new Error(`panel invalid: ${errs.join("; ")}`);
  await writeFile(PANEL_FILE, JSON.stringify(panel, null, 1) + "\n");
  log(`panel: ${entries.length} tokens (${base.length} depth-test + ${entries.length - base.length} hash-test), ${panel.plannedRequests} planned requests; cells ${JSON.stringify(cells)}`);
}

// ---------------------------------------------------------------- clean held-out flags (one-off, 2026-12-08)

/**
 * --mark-panel=1 --cg-cache=<dirs> [--replace=<mint>,...]: flag every panel token clean / in-sample against
 * data/benchmarks/fitcal-pools.json, from its cached pool lists (build day and first run; no request), and replace in-sample
 * tokens by the given clean test-split tokens (same family x class cell, no more planned requests than the token replaced).
 */
async function markPanel() {
  const dirs = (args["cg-cache"] ?? "").split(",").filter(Boolean);
  if (!dirs.length) throw new Error("--cg-cache=<dir>,... required");
  const panel = JSON.parse(await readFile(PANEL_FILE, "utf8")) as DailyPanel;
  const fitcal = await loadFitCal();
  const idx = fitCalIndex(fitcal);
  const flag = (pools: string[]) => {
    const c = contamination(pools, idx);
    return c.clean ? { heldOut: "clean" as const } : { heldOut: "in-sample" as const, inSampleVia: [...new Set(c.hits.flatMap((h) => h.sources))].sort() as FitCalSource[] };
  };
  const entries: PanelEntry[] = [];
  for (const e of panel.entries) {
    const pools = await cachedPoolAddresses(dirs, e.mint);
    if (!pools.length) throw new Error(`no cached pool list for ${e.symbol || e.mint}`);
    const rest: Omit<PanelEntry, "pools" | "heldOut" | "inSampleVia"> & Partial<PanelEntry> = { ...e };
    delete rest.pools;
    delete rest.heldOut;
    delete rest.inSampleVia;
    entries.push({ ...rest, pools, ...flag(pools) });
  }
  const replaced: string[] = [];
  for (const mint of (args.replace ?? "").split(",").filter(Boolean)) {
    if (!isTestToken(mint)) throw new Error(`${mint}: not in the test split`);
    if (entries.some((e) => e.mint === mint)) throw new Error(`${mint}: already in the panel`);
    const c = await cachedTokenPools(dirs, mint);
    if (!c) throw new Error(`${mint}: no cached pool list`);
    const inputMint = mint === SOL ? USDC : SOL;
    const { f } = featuresOf(c.r, mint, inputMint, Math.floor(Date.parse("2026-12-07T12:00:00Z") / 1000));
    const pools = await cachedPoolAddresses(dirs, mint);
    const fl = flag(pools);
    if (!f || fl.heldOut !== "clean") throw new Error(`${mint}: no venue or not clean`);
    const e: PanelEntry = { mint, symbol: symbolOf(c.r, mint), inputMint, family: f.deepest.family, class: f.totalReserveUsd >= 1e6 ? "liquid" : "long-tail", origin: "hash-test", ...panelSizes(mint, f.totalReserveUsd), pools, ...fl };
    const victims = entries
      .map((x, i) => [x, i] as const)
      .filter(([x]) => x.heldOut === "in-sample" && x.family === e.family && x.class === e.class && plannedQuotes(x) >= plannedQuotes(e))
      .sort((a, b) => hash32(`daily:${a[0].mint}`) - hash32(`daily:${b[0].mint}`));
    if (!victims.length) throw new Error(`${mint}: no in-sample token to replace in ${e.family}|${e.class}`);
    const [v, i] = victims[0];
    replaced.push(`${v.symbol || v.mint} -> ${e.symbol || e.mint} (${e.family}|${e.class})`);
    entries[i] = e;
  }
  const clean = entries.filter((e) => e.heldOut === "clean").length;
  const next: DailyPanel = {
    ...panel,
    ...(replaced.length ? { version: `${panel.version}-r2`, previousVersions: [...(panel.previousVersions ?? []), { version: panel.version, change: `replaced in the next version: ${replaced.join("; ")}` }] } : {}),
    selection: {
      ...panel.selection,
      cleanFilter: `${clean} clean tokens (no pool of the token's CoinGecko lists of 2026-12-07 / 2026-12-08 in any shipped model's fit / calibration set, ${fitcal.version}) are the held-out panel; ${entries.length - clean} in-sample tokens are kept as an in-sample control group, scored separately.${replaced.length ? ` Replaced (2026-12-08, clean test-split candidates with a plausible venue among the cached candidates): ${replaced.join("; ")}.` : ""}`,
    },
    plannedRequests: plannedRequests(entries),
    fitCalVersion: fitcal.version,
    entries,
  };
  const errs = validatePanel(next);
  if (errs.length) throw new Error(`panel invalid: ${errs.join("; ")}`);
  await writeFile(PANEL_FILE, JSON.stringify(next, null, 1) + "\n");
  log(`panel ${next.version}: ${clean} clean, ${entries.length - clean} in-sample; ${next.plannedRequests} planned requests${replaced.length ? `; replaced ${replaced.join("; ")}` : ""}`);
}

/**
 * --rescore=<scratch dir of a past run> --date=<its date> [--cg-cache=<dirs>]: apply the clean held-out filter to a committed
 * record from that run's own scored observations (obs.json) and pool lists (cg-cache, offline): no quote, no refit. Checks
 * first that the observations reproduce the committed all-token metrics exactly.
 */
async function rescore() {
  const dir = args.rescore;
  const out = path.join(OUT_DIR, `${DATE}.json`);
  const rec = JSON.parse(await readFile(out, "utf8")) as DailyRecord;
  const obs = JSON.parse(await readFile(path.join(dir, "obs.json"), "utf8")) as DailyObs[];
  const before = rec.heldOutFilter ? null : rec.metrics;
  if (before && JSON.stringify(aggregateDay(obs)) !== JSON.stringify(before)) throw new Error("obs.json does not reproduce the committed metrics");
  const panel = JSON.parse(await readFile(PANEL_FILE, "utf8")) as DailyPanel;
  if (panel.version !== rec.panelVersion) throw new Error(`record ${rec.panelVersion} vs panel ${panel.version}: rescore before changing the panel`);
  const fitcal = await loadFitCal();
  const idx = fitCalIndex(fitcal);
  const dirs = [path.join(dir, "cg-cache"), ...(args["cg-cache"] ?? "").split(",").filter(Boolean)];
  const cleanOf = new Map<string, boolean>();
  let inSampleToday = 0;
  for (const m of new Set(obs.map((o) => o.mint))) {
    const e = panel.entries.find((x) => x.mint === m);
    const today = await cachedPoolAddresses([path.join(dir, "cg-cache")], m);
    const pools = [...(e?.pools ?? (await cachedPoolAddresses(dirs, m))), ...today];
    const clean = contamination(pools, idx).clean;
    if (e?.heldOut === "clean" && !contamination(today, idx).clean) inSampleToday++;
    cleanOf.set(m, clean);
  }
  const held = splitHeldOut(obs.map((o) => ({ ...o, clean: cleanOf.get(o.mint)! })));
  const next: DailyRecord = {
    ...rec,
    coverage: { ...rec.coverage, tokensScored: held.cleanTokens, scoredQuotes: held.metrics[0].n },
    heldOutFilter: {
      fitCalVersion: fitcal.version,
      cleanPanelTokens: panel.entries.filter((e) => e.heldOut === "clean").length,
      inSamplePanelTokens: panel.entries.filter((e) => e.heldOut !== "clean").length,
      inSampleToday,
      inSampleTokensScored: held.inSampleTokens,
      inSampleQuotes: held.metricsInSample[0].n,
      rescored: `filter applied on ${new Date().toISOString().slice(0, 10)}, after the run, from its ${obs.length} scored quotes on ${cleanOf.size} tokens (the original record scored all of them as held-out)`,
    },
    metrics: held.metrics,
    metricsInSample: held.metricsInSample,
  };
  await writeFile(`${out}.tmp`, JSON.stringify(next, null, 1) + "\n");
  await rename(`${out}.tmp`, out);
  log(`rescored ${out}: clean ${held.cleanTokens} tokens / ${held.metrics[0].n} quotes, in-sample ${held.inSampleTokens} / ${held.metricsInSample[0].n}`);
}

// ---------------------------------------------------------------- daily run

interface TokenRun {
  mint: string;
  tinyBuy: RawQuote;
  tinySell?: RawQuote;
  points: Array<{ side: "buy" | "sell"; sizeUsd: number; q: RawQuote }>;
}

async function run() {
  const t0 = Date.now();
  const panel = JSON.parse(await readFile(PANEL_FILE, "utf8")) as DailyPanel;
  const errs = validatePanel(panel);
  if (errs.length) throw new Error(`panel invalid: ${errs.join("; ")}`);
  await mkdir(SCRATCH, { recursive: true });
  log(`${DATE}: panel ${panel.version}, ${panel.entries.length} tokens, ${panel.plannedRequests} planned Jupiter requests; scratch ${SCRATCH}`);

  // 1. CoinGecko token -> pools lists (own limiter, a few in flight).
  const cg = new CoinGeckoClient({ cacheDir: path.join(SCRATCH, "cg-cache"), cacheTtlSec: 12 * 3600, maxRequestsPerMinute: Number(process.env.COINGECKO_MAX_RPM ?? 120) });
  const feats = await mapLimit(panel.entries, 4, async (e) => {
    try {
      const r = await getTokenPools(cg, "solana", e.mint, { ttlSec: 12 * 3600 });
      return featuresOf(r, e.mint, e.inputMint, Math.floor(Date.now() / 1000));
    } catch (err) {
      log(`CoinGecko ${e.symbol || e.mint}: ${String(err).slice(0, 120)}`);
      return null;
    }
  });
  const cgFailed = feats.filter((x) => x === null).length;
  if (cgFailed > 0.2 * panel.entries.length) throw new Error(`CoinGecko failed for ${cgFailed} of ${panel.entries.length} tokens`);
  log(`CoinGecko: ${panel.entries.length - cgFailed} pool lists (${cg.requestCount} requests)`);

  // 2. Jupiter quotes.
  const jq = new JupiterQuoter({ budget: DAILY_REQUEST_BUDGET, cacheDir: path.join(SCRATCH, "jup-cache"), log });
  const solUsd = await jq.usdPrice(SOL, `daily-${DATE}`);
  const runs: TokenRun[] = [];
  for (const [i, e] of panel.entries.entries()) {
    const [inUsd, inDec] = e.inputMint === SOL ? [solUsd, 9] : [1, 6];
    const amt = (usd: number) => (usd / inUsd) * 10 ** inDec;
    const tinyBuy = await jq.quote(e.inputMint, e.mint, amt(1));
    const r: TokenRun = { mint: e.mint, tinyBuy, points: [] };
    if (tinyBuy.ok) {
      const tokPerUsd = tinyBuy.outAmount! / ((tinyBuy.inAmount! / 10 ** inDec) * inUsd);
      r.tinySell = await jq.quote(e.mint, e.inputMint, tinyBuy.outAmount!);
      for (const s of e.buySizesUsd) {
        r.points.push({ side: "buy", sizeUsd: s, q: await jq.quote(e.inputMint, e.mint, amt(s)) });
        if (r.tinySell.ok && e.sellSizesUsd.includes(s)) r.points.push({ side: "sell", sizeUsd: s, q: await jq.quote(e.mint, e.inputMint, s * tokPerUsd) });
      }
    }
    runs.push(r);
    if ((i + 1) % 10 === 0 || i === panel.entries.length - 1) log(`[${i + 1}/${panel.entries.length}] Jupiter requests ${jq.requests}`);
  }
  await writeFile(path.join(SCRATCH, "runs.json"), JSON.stringify({ date: DATE, solUsd, runs }));

  // 3. Score (clean held-out tokens and the in-sample control group separately).
  const fitcal = await loadFitCal();
  if (fitcal.version !== panel.fitCalVersion) throw new Error(`panel flags were computed against ${panel.fitCalVersion}, fit / calibration list is ${fitcal.version}`);
  const fcIdx = fitCalIndex(fitcal);
  let inSampleToday = 0;
  const models = frozenModels(panel.singlePoolBand.impact);
  const obs: DailyObs[] = [];
  let pathological = 0;
  let noVenue = 0;
  let noRoute = 0;
  let okQuotes = 0;
  let gatedLearned = 0;
  let classChanged = 0;
  const deffToday = new Map<string, number>();
  const byClass: Record<TokenClass, Array<{ deffUsd: number; multiple: number }>> = { liquid: [], "long-tail": [] };
  const rate = (q: RawQuote) => q.outAmount! / q.inAmount!;
  for (const [i, e] of panel.entries.entries()) {
    const r = runs[i];
    const ft = feats[i];
    okQuotes += [r.tinyBuy, r.tinySell, ...r.points.map((p) => p.q)].filter((q) => q?.ok).length;
    if (!ft?.f) {
      noVenue++;
      continue;
    }
    const { f, tw } = ft;
    const todayClean = contamination(ft.pools, fcIdx).clean;
    if (e.heldOut === "clean" && !todayClean) inSampleToday++;
    const clean = e.heldOut === "clean" && todayClean;
    const d = deffAt10k(f);
    deffToday.set(e.mint, d.deffUsd);
    byClass[e.class].push(d);
    if (!r.tinyBuy.ok) {
      noRoute++;
      continue;
    }
    if (r.tinySell?.ok && r.tinySell.outAmount! / r.tinyBuy.inAmount! < PATHOLOGICAL_ROUND_TRIP) {
      pathological++;
      continue;
    }
    const liveLiquid = f.totalReserveUsd >= (ldc.gate?.minTotalReserveUsd ?? 0);
    if (liveLiquid) gatedLearned++;
    if (liveLiquid !== (e.class === "liquid")) classChanged++;
    for (const p of r.points) {
      if (!p.q.ok) continue;
      const ref = p.side === "buy" ? r.tinyBuy : r.tinySell;
      if (!ref?.ok) continue;
      const meas = (1 - rate(p.q) / rate(ref)) * 100;
      if (!Number.isFinite(meas)) continue;
      obs.push({ mint: e.mint, family: e.family, class: e.class, side: p.side, sizeUsd: p.sizeUsd, measPct: Math.max(0, meas), preds: predictAll(f, tw, p.side, p.sizeUsd, 1, models), clean });
    }
  }
  const plannedQ = panel.entries.reduce((a, e) => a + plannedQuotes(e), 0);
  if (okQuotes < 0.5 * plannedQ) throw new Error(`only ${okQuotes} of ${plannedQ} planned Jupiter quotes came back: not writing a record`);

  // D_eff drift vs the first daily run (per-token baseline outside git; the first run creates it).
  let baseline: { date: string; deffUsd: Record<string, number> } | null = null;
  try {
    baseline = JSON.parse(await readFile(BASELINE_FILE, "utf8"));
  } catch {
    /* first run on this machine */
  }
  const drift = baseline ? { ...deffDrift(deffToday, new Map(Object.entries(baseline.deffUsd))), baselineDate: baseline.date } : { ...deffDrift(new Map(), new Map()), baselineDate: null };
  const med = (xs: number[]) => (xs.length ? Number(quantile(xs, 0.5).toPrecision(4)) : null);
  const held = splitHeldOut(obs);
  const record: DailyRecord = {
    date: DATE,
    generatedAt: new Date().toISOString(),
    panelVersion: panel.version,
    models: { impact: cal.version, tokenWide: tcal.version, learnedDepth: ldc.version, singlePoolBand: panel.singlePoolBand.impact },
    solUsd: Number(solUsd.toFixed(2)),
    runtimeSec: Math.round((Date.now() - t0) / 1000),
    jupiterRequests: jq.requests,
    coingeckoRequests: cg.requestCount,
    coverage: {
      panelTokens: panel.entries.length,
      tokensWithFeatures: panel.entries.length - noVenue,
      tokensRouted: panel.entries.length - noVenue - noRoute,
      tokensScored: held.cleanTokens,
      pathologicalTokens: pathological,
      noVenueTokens: noVenue,
      noRouteTokens: noRoute,
      plannedQuotes: plannedQ,
      okQuotes,
      scoredQuotes: held.metrics[0].n,
      gatedLearned,
      classChanged,
    },
    deff: {
      byClass: Object.fromEntries((["liquid", "long-tail"] as const).map((c) => [c, { tokens: byClass[c].length, medianDeffUsd: med(byClass[c].map((x) => x.deffUsd)), medianMultiple: med(byClass[c].map((x) => x.multiple)) }])) as DailyRecord["deff"]["byClass"],
      driftVsDay1: drift,
    },
    heldOutFilter: {
      fitCalVersion: fitcal.version,
      cleanPanelTokens: panel.entries.filter((e) => e.heldOut === "clean").length,
      inSamplePanelTokens: panel.entries.filter((e) => e.heldOut !== "clean").length,
      inSampleToday,
      inSampleTokensScored: held.inSampleTokens,
      inSampleQuotes: held.metricsInSample[0].n,
    },
    metrics: held.metrics,
    metricsInSample: held.metricsInSample,
  };
  await writeFile(path.join(SCRATCH, "obs.json"), JSON.stringify(obs));
  await mkdir(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, `${DATE}.json`);
  await writeFile(`${out}.tmp`, JSON.stringify(record, null, 1) + "\n");
  await rename(`${out}.tmp`, out);
  if (!baseline) await writeFile(path.join(OUT_DIR, "deff-day1.json"), JSON.stringify({ date: DATE, deffUsd: Object.fromEntries(deffToday) }));
  const all = record.metrics.find((g) => g.group === "all")!;
  log(`wrote ${out}: ${record.coverage.scoredQuotes} clean quotes on ${record.coverage.tokensScored} clean tokens (+ ${held.metricsInSample[0].n} in-sample control quotes on ${held.inSampleTokens}); ${jq.requests} Jupiter requests (${jq.transientFailures} transient failures), ${Math.round((Date.now() - t0) / 1000)} s`);
  for (const k of ["singlePool", "tokenWide", "learnedDepth", "gated"] as const) log(`  ${k.padEnd(12)} ${JSON.stringify(all.models[k])}`);
}

(args["build-panel"] ? buildPanel() : args["mark-panel"] ? markPanel() : args.rescore ? rescore() : run()).catch((e) => {
  console.error(e instanceof JupiterAbort ? `ABORT: ${e.message}` : e);
  process.exit(1);
});
