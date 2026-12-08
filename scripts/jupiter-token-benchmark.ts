/**
 * Token-wide cost model vs Jupiter's BEST route: does splitting the order across all of a token's pools (src/lib/core/token-impact.ts)
 * predict Jupiter's impact better than the single deepest pool (src/lib/core/impact.ts)?
 *
 *   NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=... COINGECKO_MAX_RPM=120 npx tsx scripts/jupiter-token-benchmark.ts \
 *        --phase=tokens|collect|analyze|all [--scratch=/tmp/tok] [--max-requests=1400] [--write-calibration=1]
 *
 * tokens:  candidate tokens = the tokens of the pool benchmark (scripts/jupiter-benchmark.ts runs 1 + 2, from --prev, default
 *          /tmp/jup/runs.json,/tmp/jup2/runs.json) plus the base tokens of the top 24h-volume Solana pools (CoinGecko megafilter,
 *          2 pages, reserve >= $50k). For each, CoinGecko's token -> pools list (GET /onchain/networks/solana/tokens/{mint}/pools,
 *          page 1, up to 20 pools), turned into venues (tokenVenues: dust < $1k and depth-check-flagged pools dropped, deduped).
 * collect: up to --multi (default 100) tokens with >= 2 venues and --single (default 30) with exactly 1 (control), in hash order;
 *          Jupiter lite-api best-route quotes (quotes only, ~1 req/s): a $1 buy (SOL -> token) and buys of $100 / $1k / $10k /
 *          $100k, a $1 sell (token -> SOL, the tokens the $1 buy returned) and sells worth the same USD sizes. Sizes above 50% of
 *          the token's total venue reserve are skipped. Plus SOL -> USDC quotes ($1, $1k) against Jupiter's SOL price (the
 *          major-hop cost).
 * analyze: split by token (hash of the mint: ~50% train, ~20% calibration, ~30% test, fixed before fitting). The depth
 *          multiplier k (unobserved venues) is fitted on train only (grid, median |log ratio| of impact); the 90% band is split
 *          conformal on the calibration tokens; everything is reported on test. Writes data/benchmarks/jupiter-token-<date>.json
 *          (aggregates; per token only the mint, split, venue addresses / DEX ids / venue count and the sizes quoted: no CoinGecko
 *          reserves or quotes). --write-calibration=1 writes src/lib/core/token-impact-calibration.ts.
 *
 * Measured impact (what the risk card shows for Jupiter): buy impact(S) = 1 - (tokens out per SOL at S) / (tokens per SOL at $1);
 * sell impact(S) = 1 - (SOL out per token at S) / (SOL per token at $1). Model impact: token-impact.ts optimalSplit (vs the
 * cheapest venue's fee + hop) and, for comparison, the single-pool model on the deepest venue (calibratedCost, family curve).
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CoinGeckoClient, indexIncluded, mapPool } from "../src/lib/coingecko";
import { getTokenPools, tokenPoolInputs } from "../src/lib/coingecko/token-pools";
import { contamination, fitCalIndex, type FitCalPools } from "../src/lib/bench/fitcal";
import {
  IMPACT_CALIBRATION,
  TOKEN_IMPACT_CALIBRATION,
  TOKEN_IMPACT_DEFAULTS,
  calibratedCost,
  conformalQuantiles,
  errStats,
  hash32,
  quantile,
  splitImpactPct,
  splitVenues,
  tokenVenues,
  type TokenImpactCalibration,
  type TokenPoolInput,
  type TokenVenue,
} from "../src/lib/core";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const PHASE = args.phase ?? "all";
const SCRATCH = args.scratch ?? "/tmp/tok";
const MAX_REQUESTS = Number(args["max-requests"] ?? 1400);
const DATE = args.date ?? new Date().toISOString().slice(0, 10);
const N_MULTI = Number(args.multi ?? 100);
const N_SINGLE = Number(args.single ?? 30);
const ROOT = process.cwd();
const JUP = "https://lite-api.jup.ag";
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MAJORS = new Set([SOL, USDC, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
const SIZES = [100, 1000, 10_000, 100_000];
const EPS = 0.02;
const cal = IMPACT_CALIBRATION;

export type Split = "train" | "cal" | "test";
/** Fixed before any fitting: ~50% train, ~20% calibration, ~30% test, by a hash of the token mint. */
export function tokenSplit(mint: string): Split {
  const h = hash32(`tok:${mint}`) % 100;
  return h < 50 ? "train" : h < 70 ? "cal" : "test";
}

interface TokenEntry {
  mint: string;
  symbol: string;
  pools: TokenPoolInput[];
  venues: TokenVenue[];
  dropped: number;
  totalReserveUsd: number;
}
interface RawQuote {
  ok: boolean;
  error?: string;
  inAmount?: number;
  outAmount?: number;
  labels?: string[];
  ammKeys?: string[];
}
interface TokenRun {
  mint: string;
  solUsd: number;
  tinyBuy: RawQuote;
  tinySell?: RawQuote;
  points: Array<{ side: "buy" | "sell"; sizeUsd: number; q: RawQuote }>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let requests = 0;
let lastAt = 0;

async function jupGet(url: string): Promise<{ status: number; body: unknown }> {
  const key = createHash("sha1").update(url).digest("hex");
  const file = path.join(SCRATCH, "jup-cache", `${key}.json`);
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    /* not cached */
  }
  for (let attempt = 0; ; attempt++) {
    if (requests >= MAX_REQUESTS) throw new Error(`request cap ${MAX_REQUESTS} reached`);
    const wait = lastAt + 1050 - Date.now();
    if (wait > 0) await sleep(wait);
    lastAt = Date.now();
    requests++;
    let status = 0;
    let body: unknown = null;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      status = r.status;
      const t = await r.text();
      try {
        body = JSON.parse(t);
      } catch {
        body = { error: t.slice(0, 200) };
      }
    } catch (e) {
      body = { error: String(e).slice(0, 200) };
    }
    if ((status === 429 || status === 0 || status >= 500) && attempt < 2) {
      await sleep(5000 * (attempt + 1));
      continue;
    }
    const out = { status, body };
    if (status === 200 || status === 400) await writeFile(file, JSON.stringify(out));
    return out;
  }
}

async function quote(inMint: string, outMint: string, amount: number): Promise<RawQuote> {
  const u = new URL(`${JUP}/swap/v1/quote`);
  u.searchParams.set("inputMint", inMint);
  u.searchParams.set("outputMint", outMint);
  u.searchParams.set("amount", String(Math.max(1, Math.floor(amount))));
  u.searchParams.set("slippageBps", "50");
  const { status, body } = await jupGet(u.toString());
  const q = body as { inAmount?: string; outAmount?: string; error?: string; routePlan?: Array<{ swapInfo: { ammKey: string; label: string } }> };
  if (status !== 200 || !q?.outAmount) return { ok: false, error: `${status} ${String(q?.error ?? "").slice(0, 120)}` };
  return {
    ok: true,
    inAmount: Number(q.inAmount),
    outAmount: Number(q.outAmount),
    labels: (q.routePlan ?? []).map((r) => r.swapInfo.label),
    ammKeys: (q.routePlan ?? []).map((r) => r.swapInfo.ammKey),
  };
}

const cgClient = () => new CoinGeckoClient({ cacheDir: path.join(SCRATCH, "cg-cache"), cacheTtlSec: 7 * 86_400 });

/** The token's pools from CoinGecko, as token-impact inputs. */
async function poolsOf(cg: CoinGeckoClient, mint: string): Promise<{ pools: TokenPoolInput[]; symbol: string }> {
  const r = await getTokenPools(cg, "solana", mint, { ttlSec: 7 * 86_400 });
  const idx = indexIncluded(r.included);
  const sym = (r.data ?? []).map((raw) => mapPool(raw, "solana", idx)).map((p) => (p.baseToken.address === mint ? p.baseToken.symbol : p.quoteToken.address === mint ? p.quoteToken.symbol : ""));
  return { pools: tokenPoolInputs(r, "solana"), symbol: sym.find((x) => x) ?? "" };
}

async function tokensPhase() {
  const mints = new Set<string>();
  for (const f of (args.prev ?? "/tmp/jup/runs.json,/tmp/jup2/runs.json").split(",")) {
    try {
      const d = JSON.parse(await readFile(f, "utf8")) as { runs: Array<{ pool: { token: { mint: string } } }> };
      for (const r of d.runs) mints.add(r.pool.token.mint);
    } catch (e) {
      console.warn(`prev ${f}: ${String(e).slice(0, 100)}`);
    }
  }
  const nPrev = mints.size;
  const cg = cgClient();
  for (const page of [1, 2]) {
    const resp = await cg.megafilter({ networks: "solana", reserve_in_usd_min: 50_000, sort: "h24_volume_usd_desc", page, include: "base_token,quote_token,dex" } as never, { ttlSec: 7 * 86_400 });
    const inc = indexIncluded(resp.included);
    for (const raw of resp.data ?? []) {
      const p = mapPool(raw, "solana", inc);
      for (const t of [p.baseToken.address, p.quoteToken.address]) if (!MAJORS.has(t)) mints.add(t);
    }
  }
  console.log(`candidates: ${mints.size} (${nPrev} from the pool benchmark)`);
  const out: TokenEntry[] = [];
  for (const mint of mints) {
    if (MAJORS.has(mint)) continue;
    try {
      const { pools, symbol } = await poolsOf(cg, mint);
      const { venues, dropped } = tokenVenues(pools, mint, SOL, cal);
      out.push({ mint, symbol, pools, venues, dropped: dropped.length, totalReserveUsd: venues.reduce((a, v) => a + v.reserveUsd, 0) });
    } catch (e) {
      console.warn(`${mint}: ${String(e).slice(0, 100)}`);
    }
  }
  const multi = out.filter((t) => t.venues.length >= 2).length;
  const single = out.filter((t) => t.venues.length === 1).length;
  console.log(`tokens: ${out.length}, multi-venue ${multi}, single-venue ${single}, none ${out.length - multi - single}; CG requests ${cg.requestCount}`);
  await writeFile(path.join(SCRATCH, "tokens.json"), JSON.stringify(out));
}

async function jupSolUsd(): Promise<number> {
  const { body } = await jupGet(`${JUP}/price/v3?ids=${SOL}&_d=${DATE}`);
  const p = (body as Record<string, { usdPrice?: number }>)?.[SOL]?.usdPrice;
  if (typeof p !== "number") throw new Error("no SOL price");
  return p;
}

function selectTokens(tokens: TokenEntry[]): TokenEntry[] {
  const order = (t: TokenEntry) => hash32(`pick:${t.mint}`);
  const multi = tokens.filter((t) => t.venues.length >= 2).sort((a, b) => order(a) - order(b)).slice(0, N_MULTI);
  const single = tokens.filter((t) => t.venues.length === 1).sort((a, b) => order(a) - order(b)).slice(0, N_SINGLE);
  return [...multi, ...single];
}

/** Venues recomputed from the stored pool lists (so a change of the venue rules needs no new CoinGecko requests). */
function withVenues(t: TokenEntry, opts: Parameters<typeof tokenVenues>[4] = {}): TokenEntry {
  const { venues, dropped } = tokenVenues(t.pools, t.mint, SOL, cal, opts);
  return { ...t, venues, dropped: dropped.length, totalReserveUsd: venues.reduce((a, v) => a + v.reserveUsd, 0) };
}

async function collect() {
  await mkdir(path.join(SCRATCH, "jup-cache"), { recursive: true });
  const tokens = (JSON.parse(await readFile(path.join(SCRATCH, "tokens.json"), "utf8")) as TokenEntry[]).map((t) => withVenues(t));
  const picked = selectTokens(tokens);
  const solUsd = await jupSolUsd();
  console.log(`SOL $${solUsd}; ${picked.length} tokens`);
  // Major hop: SOL -> USDC vs Jupiter's SOL price.
  const hop = [] as Array<{ sizeUsd: number; costPct: number }>;
  for (const s of [1, 1000]) {
    const q = await quote(SOL, USDC, (s / solUsd) * 1e9);
    if (q.ok) hop.push({ sizeUsd: s, costPct: (1 - q.outAmount! / 1e6 / ((q.inAmount! / 1e9) * solUsd)) * 100 });
  }
  console.log("SOL->USDC cost vs Jupiter price:", hop);
  const runs: TokenRun[] = [];
  const lamports = (usd: number) => (usd / solUsd) * 1e9;
  for (const t of picked) {
    if (requests >= MAX_REQUESTS - 10) break;
    const tinyBuy = await quote(SOL, t.mint, lamports(1));
    const run: TokenRun = { mint: t.mint, solUsd, tinyBuy, points: [] };
    runs.push(run);
    if (!tinyBuy.ok) continue;
    const tokPerUsd = tinyBuy.outAmount! / ((tinyBuy.inAmount! / 1e9) * solUsd);
    run.tinySell = await quote(t.mint, SOL, tinyBuy.outAmount!);
    for (const s of SIZES) {
      if (s > 0.5 * t.totalReserveUsd) continue;
      run.points.push({ side: "buy", sizeUsd: s, q: await quote(SOL, t.mint, lamports(s)) });
      if (run.tinySell.ok) run.points.push({ side: "sell", sizeUsd: s, q: await quote(t.mint, SOL, s * tokPerUsd) });
    }
    console.log(`${t.symbol} ${t.venues.length} venues $${Math.round(t.totalReserveUsd)}: ${run.points.filter((p) => p.q.ok).length} quotes ok; requests ${requests}`);
    await writeFile(path.join(SCRATCH, "runs.json"), JSON.stringify({ date: DATE, solUsd, hop, runs }));
  }
  await writeFile(path.join(SCRATCH, "runs.json"), JSON.stringify({ date: DATE, solUsd, hop, runs }));
  console.log(`done: ${runs.length} tokens, ${requests} Jupiter requests`);
}

// ---------------------------------------------------------------- analysis

interface Obs {
  mint: string;
  split: Split;
  side: "buy" | "sell";
  sizeUsd: number;
  venues: number;
  group: "single" | "multi";
  jupPct: number;
  singlePct: number;
  /** Venue inputs for the token-wide model (deterministic re-evaluation for each k). */
  tokenVenues: TokenVenue[];
  hopsJup: number;
  labels: string[];
  /** Venue that Jupiter's route used share (ammKeys among the CoinGecko venues). */
  routeInCg: number;
}

function observations(tokens: Map<string, TokenEntry>, runs: TokenRun[]): Obs[] {
  const out: Obs[] = [];
  for (const r of runs) {
    const t = tokens.get(r.mint);
    if (!t || !t.venues.length || !r.tinyBuy.ok) continue;
    const buyRate = r.tinyBuy.outAmount! / r.tinyBuy.inAmount!;
    const sellRate = r.tinySell?.ok ? r.tinySell.outAmount! / r.tinySell.inAmount! : NaN;
    const deepest = t.venues[0];
    const cgKeys = new Set(t.venues.map((v) => v.address));
    for (const p of r.points) {
      if (!p.q.ok) continue;
      const rate = p.q.outAmount! / p.q.inAmount!;
      const jup = (1 - rate / (p.side === "buy" ? buyRate : sellRate)) * 100;
      if (!Number.isFinite(jup)) continue;
      const single = calibratedCost(p.sizeUsd, deepest.reserveUsd, deepest.dex, cal, { side: p.side, volume24hUsd: deepest.volume24hUsd }).impactPct;
      const keys = p.q.ammKeys ?? [];
      out.push({
        mint: r.mint,
        split: tokenSplit(r.mint),
        side: p.side,
        sizeUsd: p.sizeUsd,
        venues: t.venues.length,
        group: t.venues.length >= 2 ? "multi" : "single",
        jupPct: Math.max(0, jup),
        singlePct: single,
        tokenVenues: t.venues,
        hopsJup: keys.length,
        labels: p.q.labels ?? [],
        routeInCg: keys.length ? keys.filter((k) => cgKeys.has(k)).length / keys.length : NaN,
      });
    }
  }
  return out;
}

type Measure = "vs-ref" | "depth-only";
interface Variant {
  measure: Measure;
  w: number;
}
const NAIVE: Variant = { measure: "vs-ref", w: 1 };
function tokenPred(o: Obs, k: number, hops: { major: number; other: number }, vr: Variant): number {
  const v = o.tokenVenues.map((x) => ({ ...x, hopPct: x.hop === "none" ? 0 : x.hop === "major" ? hops.major : hops.other }));
  return splitImpactPct(o.sizeUsd, splitVenues(v, cal, o.side, vr.w), { depthMultiplier: k, impactMeasure: vr.measure });
}

const lr = (pred: number, meas: number) => Math.log(meas + EPS) - Math.log(pred + EPS);
const median = (xs: number[]) => quantile(xs, 0.5);

function fitK(train: Obs[], hops: { major: number; other: number }, vr: Variant): { k: number; grid: Array<{ k: number; medAbsLog: number }> } {
  const grid: Array<{ k: number; medAbsLog: number }> = [];
  // k in [1, 20], log-spaced: unobserved venues can only add depth.
  for (let i = 0; i <= 30; i++) {
    const k = Number(Math.exp((i / 30) * Math.log(20)).toFixed(4));
    // Criterion: the mean over trade sizes of the median |log ratio| at that size (every size counts equally).
    const per = SIZES.map((sz) => train.filter((o) => o.sizeUsd === sz).map((o) => Math.abs(lr(tokenPred(o, k, hops, vr), o.jupPct)))).filter((x) => x.length);
    grid.push({ k, medAbsLog: per.reduce((a, x) => a + median(x), 0) / per.length });
  }
  const best = grid.reduce((a, b) => (b.medAbsLog < a.medAbsLog ? b : a));
  return { k: best.k, grid };
}

const fmt = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");

function evalRows(rows: Array<{ pred: number; meas: number; band?: [number, number] }>) {
  const s = errStats(rows.map((r) => r.pred), rows.map((r) => r.meas), EPS);
  const banded = rows.filter((r) => r.band);
  return {
    n: rows.length,
    medAbsErrPp: s.medAbsErrPp,
    biasPp: s.biasPp,
    medAbsLogRatio: s.medAbsLogRatio,
    medLogRatio: median(rows.map((r) => lr(r.pred, r.meas))),
    within2x: s.within2x,
    ...(banded.length ? { bandCoverage: banded.filter((r) => r.meas >= r.band![0] - 1e-9 && r.meas <= r.band![1] + 1e-9).length / banded.length } : {}),
  };
}

function bandAround(pred: number, q: [number, number]): [number, number] {
  return [Math.min(pred, Math.max(0, (pred + EPS) * Math.exp(q[0]) - EPS)), Math.max(pred, Math.min(100, (pred + EPS) * Math.exp(q[1]) - EPS))];
}

type OtherQuote = "all" | "base-only" | "none";
/** Held-out rows for orders of at least this size (large enough to spread over venues). */
const FIT_MIN_USD = 10_000;

/** The held-out table (single-pool with its conformal band, the plain split, the fitted token-wide model), by group. */
function heldOutTable(test: Obs[], k: number, hops: { major: number; other: number }, vr: Variant, qSingle: [number, number], qFor: (o: Obs) => [number, number]) {
  const groups: Array<[string, (o: Obs) => boolean]> = [
    ["all", () => true],
    ["multi-venue", (o) => o.group === "multi"],
    ["single-venue (control)", (o) => o.group === "single"],
    ["buy", (o) => o.side === "buy"],
    ["sell", (o) => o.side === "sell"],
    [">= $10k", (o) => o.sizeUsd >= FIT_MIN_USD],
    ["multi-venue >= $10k", (o) => o.group === "multi" && o.sizeUsd >= FIT_MIN_USD],
    ...SIZES.map((s) => [`$${s.toLocaleString("en-US")}`, (o: Obs) => o.sizeUsd === s] as [string, (o: Obs) => boolean]),
    ...SIZES.map((s) => [`multi $${s.toLocaleString("en-US")}`, (o: Obs) => o.group === "multi" && o.sizeUsd === s] as [string, (o: Obs) => boolean]),
  ];
  const heldOut = groups.map(([name, f]) => {
    const os = test.filter(f);
    return {
      group: name,
      n: os.length,
      tokens: new Set(os.map((o) => o.mint)).size,
      medianJupiterPct: median(os.map((o) => o.jupPct)),
      singlePool: evalRows(os.map((o) => ({ pred: o.singlePct, meas: o.jupPct, band: bandAround(o.singlePct, qSingle) }))),
      // The plain split: every venue at its CoinGecko reserve (w = 1), no unobserved depth (k = 1), fee-aware impact.
      tokenWideNaive: evalRows(os.map((o) => ({ pred: tokenPred(o, 1, hops, NAIVE), meas: o.jupPct }))),
      tokenWide: evalRows(os.map((o) => {
        const p = tokenPred(o, k, hops, vr);
        return { pred: p, meas: o.jupPct, band: bandAround(p, qFor(o)) };
      })),
    };
  });
  return heldOut;
}

/**
 * --phase=heldout-clean: the held-out table again with the SHIPPED calibration (no refit, no request: the scratch runs and
 * token lists of 2026-12-07), on all test tokens (must reproduce the committed table), on the clean test tokens only (none
 * of the token's CoinGecko pools in a shipped model's fit / calibration set, data/benchmarks/fitcal-pools.json) and on the
 * in-sample rest. Adds heldOutClean / heldOutInSample to data/benchmarks/jupiter-token-<date>.json.
 */
async function heldOutClean() {
  const stored = JSON.parse(await readFile(path.join(SCRATCH, "tokens.json"), "utf8")) as TokenEntry[];
  const R = JSON.parse(await readFile(path.join(SCRATCH, "runs.json"), "utf8")) as { date: string; runs: TokenRun[] };
  const tcal = TOKEN_IMPACT_CALIBRATION;
  const common = new Set(stored.filter((t) => withVenues(t, { otherQuote: "none" }).venues.length > 0).map((t) => t.mint));
  const tokens = new Map(stored.filter((t) => common.has(t.mint)).map((t) => [t.mint, withVenues(t, { otherQuote: tcal.otherQuote, minShareOfDeepest: tcal.minShareOfDeepest ?? 0 })]));
  const obs = observations(tokens, R.runs);
  const vr: Variant = { measure: tcal.impactMeasure ?? "vs-ref", w: tcal.secondaryWeight ?? 1 };
  const hops = { major: tcal.majorHopPct, other: tcal.otherHopPct };
  const calib = obs.filter((o) => o.split === "cal");
  const test = obs.filter((o) => o.split === "test");
  const qSingle = conformalQuantiles(calib.map((o) => lr(o.singlePct, o.jupPct)), 0.1);
  const qFor = (o: Obs) => (o.group === "multi" ? tcal.band.byGroup?.multi?.impact : tcal.band.byGroup?.single?.impact) ?? tcal.band.impact;
  const file = path.join(ROOT, "data", "benchmarks", `jupiter-token-${R.date}.json`);
  const summary = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown> & { heldOut: unknown[] };
  const before = heldOutTable(test, tcal.depthMultiplier, hops, vr, qSingle, qFor);
  if (JSON.stringify(before) !== JSON.stringify(summary.heldOut)) throw new Error("the shipped calibration does not reproduce the committed held-out table");
  const fitcal = JSON.parse(await readFile(path.join(ROOT, "data", "benchmarks", "fitcal-pools.json"), "utf8")) as FitCalPools;
  const idx = fitCalIndex(fitcal);
  const cleanOf = new Map([...new Set(test.map((o) => o.mint))].map((m) => [m, contamination(stored.find((t) => t.mint === m)!.pools.map((p) => p.address), idx).clean]));
  const clean = test.filter((o) => cleanOf.get(o.mint));
  const inSample = test.filter((o) => !cleanOf.get(o.mint));
  const tokensOf = (os: Obs[]) => new Set(os.map((o) => o.mint)).size;
  const next = {
    ...summary,
    heldOutClean: {
      filter: `clean = test tokens none of whose CoinGecko pools (2026-12-07 lists) is in a shipped model's fit / calibration set (${fitcal.version}); shipped calibration, no refit`,
      tokens: tokensOf(clean),
      observations: clean.length,
      table: heldOutTable(clean, tcal.depthMultiplier, hops, vr, qSingle, qFor),
    },
    heldOutInSample: { filter: "the other test tokens (a pool in a fit / calibration set): in-sample control", tokens: tokensOf(inSample), observations: inSample.length, table: heldOutTable(inSample, tcal.depthMultiplier, hops, vr, qSingle, qFor) },
  };
  await writeFile(file, JSON.stringify(next, null, 2) + "\n");
  console.log(`held-out reproduced; clean ${tokensOf(clean)} tokens / ${clean.length} quotes, in-sample ${tokensOf(inSample)} / ${inSample.length}`);
  const c = (e: ReturnType<typeof evalRows>) => (e.n ? `${fmt(e.medAbsErrPp)} / ${fmt(e.medAbsLogRatio, 2)} / ${fmt(e.medLogRatio, 2)} / ${fmt(e.within2x, 2)}${e.bandCoverage !== undefined ? ` / ${fmt(e.bandCoverage, 2)}` : ""}` : "n/a");
  for (const [name, t] of [["all", before], ["clean", next.heldOutClean.table], ["in-sample", next.heldOutInSample.table]] as const)
    for (const h of t) console.log(`${name.padEnd(9)} ${h.group.padEnd(22)} n=${String(h.n).padStart(4)} tok=${String(h.tokens).padStart(3)} jup ${fmt(h.medianJupiterPct)} | single ${c(h.singlePool)} | naive ${c(h.tokenWideNaive)} | token-wide ${c(h.tokenWide)}`);
}

async function analyze() {
  const stored = JSON.parse(await readFile(path.join(SCRATCH, "tokens.json"), "utf8")) as TokenEntry[];
  const R = JSON.parse(await readFile(path.join(SCRATCH, "runs.json"), "utf8")) as { date: string; solUsd: number; hop: Array<{ sizeUsd: number; costPct: number }>; runs: TokenRun[] };
  // Major hop: the nominal default (the measured SOL -> USDC cost vs Jupiter's Price API is reported, it sits within the
  // price's noise; see TOKEN_IMPACT_DEFAULTS).
  const majorHop = TOKEN_IMPACT_DEFAULTS.majorHopPct;
  const hops = { major: majorHop, other: TOKEN_IMPACT_DEFAULTS.otherHopPct };
  // Venue rule for pools against non-major tokens: chosen on TRAIN tokens together with k.
  // Every variant is scored on the same tokens: those with a venue under the strictest rule (a pool against SOL / USDC / USDT).
  const common = new Set(stored.filter((t) => withVenues(t, { otherQuote: "none" }).venues.length > 0).map((t) => t.mint));
  // "all" (pools where the token is the QUOTE of a non-major token) is reported in the counts but not a candidate: the depth check
  // cannot read such a pool's FDV rule (it is the other token's), and in this sample it let pools like a $1.6B fake-stablecoin
  // pool become a token's deepest venue.
  const fits = (["none", "base-only"] as OtherQuote[]).flatMap((mode) =>
    [0, 0.05].flatMap((minShare) => {
      const tokens = new Map(stored.filter((t) => common.has(t.mint)).map((t) => [t.mint, withVenues(t, { otherQuote: mode, minShareOfDeepest: minShare })]));
      const obs = observations(tokens, R.runs);
      return (["vs-ref", "depth-only"] as Measure[]).flatMap((measure) =>
        [1, 0.5, 0.2, 0.1, 0.05, 0].map((w) => {
          const vr = { measure, w };
          const fit = fitK(obs.filter((o) => o.split === "train"), hops, vr);
          const best = fit.grid.find((g) => g.k === fit.k)!.medAbsLog;
          console.log(`other ${mode.padEnd(9)} minShare ${minShare.toFixed(2)} ${measure.padEnd(10)} w ${w.toFixed(2)}: k = ${fit.k}, train median |log ratio| ${fmt(best)} (k=1: ${fmt(fit.grid[0].medAbsLog)})`);
          return { mode, minShare, vr, tokens, obs, fit, best };
        }),
      );
    }),
  );
  const chosen = fits.reduce((a, b) => (b.best < a.best - 1e-9 ? b : a));
  const { tokens, obs, fit, vr } = chosen;
  const measure = vr.measure;
  const by = (s: Split) => obs.filter((o) => o.split === s);
  const train = by("train");
  const calib = by("cal");
  const test = by("test");
  const k = fit.k;
  console.log(`chosen: other ${chosen.mode}, minShare ${chosen.minShare}, ${measure}, w ${vr.w}; train ${train.length} obs / ${new Set(train.map((o) => o.mint)).size} tokens; k = ${k}; major hop ${majorHop}%`);
  // Split-conformal band on calibration tokens: overall and per group (>= 30 residuals).
  const resid = (os: Obs[]) => os.map((o) => lr(tokenPred(o, k, hops, vr), o.jupPct));
  const qAll = conformalQuantiles(resid(calib), 0.1);
  const byGroup: TokenImpactCalibration["band"]["byGroup"] = {};
  for (const g of ["single", "multi"] as const) {
    const r = resid(calib.filter((o) => o.group === g));
    if (r.length >= 30) byGroup[g] = { impact: conformalQuantiles(r, 0.1).map((x) => Number(x.toFixed(4))) as [number, number], n: r.length };
  }
  // Single-pool model band (for its own coverage): its conformal quantiles on the same calibration tokens.
  const qSingle = conformalQuantiles(calib.map((o) => lr(o.singlePct, o.jupPct)), 0.1);
  const tcal: TokenImpactCalibration = {
    version: `jupiter-token-${R.date}`,
    fittedOn: R.date,
    depthMultiplier: k,
    majorHopPct: majorHop,
    otherHopPct: hops.other,
    minReserveUsd: TOKEN_IMPACT_DEFAULTS.minReserveUsd,
    otherQuote: chosen.mode,
    minShareOfDeepest: chosen.minShare,
    impactMeasure: measure,
    secondaryWeight: vr.w,
    epsPct: EPS,
    bandLevel: 0.9,
    band: { impact: qAll.map((x) => Number(x.toFixed(4))) as [number, number], n: calib.length, ...(Object.keys(byGroup).length ? { byGroup } : {}) },
    trainTokens: new Set(train.map((o) => o.mint)).size,
    calTokens: new Set(calib.map((o) => o.mint)).size,
  };
  const qFor = (o: Obs) => (o.group === "multi" ? byGroup.multi?.impact : byGroup.single?.impact) ?? tcal.band.impact;
  const heldOut = heldOutTable(test, k, hops, vr, qSingle, qFor);
  console.log("\nHeld-out (test tokens): median |err| pp / median |log ratio| / median log ratio (meas/pred) / within 2x / 90% band coverage");
  for (const h of heldOut) {
    const c = (e: ReturnType<typeof evalRows>) => `${fmt(e.medAbsErrPp)} / ${fmt(e.medAbsLogRatio, 2)} / ${fmt(e.medLogRatio, 2)} / ${fmt(e.within2x, 2)}${e.bandCoverage !== undefined ? ` / ${fmt(e.bandCoverage, 2)}` : ""}`;
    console.log(`${h.group.padEnd(22)} n=${String(h.n).padStart(4)} tok=${String(h.tokens).padStart(3)} jup ${fmt(h.medianJupiterPct)} | single ${c(h.singlePool)} | naive split ${c(h.tokenWideNaive)} | token-wide ${c(h.tokenWide)}`);
  }
  const calCov = evalRows(calib.map((o) => ({ pred: tokenPred(o, k, hops, vr), meas: o.jupPct, band: bandAround(tokenPred(o, k, hops, vr), qFor(o)) })));
  // Route facts: share of Jupiter's route legs on CoinGecko-listed venues (multi-venue tokens), and hop counts.
  const multiObs = obs.filter((o) => o.group === "multi");
  const labelCounts: Record<string, number> = {};
  for (const o of obs) for (const l of new Set(o.labels)) labelCounts[l] = (labelCounts[l] ?? 0) + 1;
  const tokensOut = [...new Set(obs.map((o) => o.mint))].map((m) => {
    const t = tokens.get(m)!;
    return {
      mint: m,
      split: tokenSplit(m),
      venues: t.venues.length,
      venueList: t.venues.map((v) => ({ address: v.address, dex: v.dex })),
      sizesUsd: [...new Set(obs.filter((o) => o.mint === m).map((o) => o.sizeUsd))],
    };
  });
  const runsAll = R.runs.length;
  const summary = {
    generatedAt: new Date().toISOString(),
    date: R.date,
    source: "Jupiter lite-api /swap/v1/quote best route (quotes only) vs CoinGecko onchain token -> pools lists",
    method: {
      split: "by token mint hash: ~50% train (depth multiplier), ~20% calibration (split-conformal band), ~30% test (held out)",
      measured: "impact vs the $1 best-route quote: buy SOL -> token, sell token -> SOL",
      singlePool: "calibratedCost on the deepest venue (family curve with turnover term; no Jupiter probe)",
      tokenWide: "optimalSplit over all venues (calibrated per-family curves, per-venue fee, hop cost), reserves x depth multiplier k",
      sizesUsd: SIZES,
    },
    counts: {
      candidateTokens: tokens.size,
      candidateMultiVenue: [...tokens.values()].filter((t) => t.venues.length >= 2).length,
      quotedTokens: runsAll,
      tokensWithObs: tokensOut.length,
      multiVenueTokens: tokensOut.filter((t) => t.venues >= 2).length,
      singleVenueTokens: tokensOut.filter((t) => t.venues === 1).length,
      observations: obs.length,
      bySplit: { train: train.length, cal: calib.length, test: test.length },
      tokensBySplit: Object.fromEntries((["train", "cal", "test"] as Split[]).map((s) => [s, new Set(by(s).map((o) => o.mint)).size])),
      venuesPerMultiToken: { median: median(tokensOut.filter((t) => t.venues >= 2).map((t) => t.venues)), max: Math.max(...tokensOut.map((t) => t.venues)) },
    },
    majorHop: R.hop,
    depthMultiplierFit: { k, grid: fit.grid.filter((_, i) => i % 5 === 0 || fit.grid[i].k === k) },
    venueRuleFit: {
      chosen: { otherQuote: chosen.mode, minShareOfDeepest: chosen.minShare, impactMeasure: measure, secondaryWeight: vr.w },
      train: fits.map((f) => ({ otherQuote: f.mode, minShareOfDeepest: f.minShare, impactMeasure: f.vr.measure, secondaryWeight: f.vr.w, k: f.fit.k, medAbsLogRatio: f.best })),
    },
    calibration: tcal,
    calibrationSplitCoverage: calCov.bandCoverage,
    heldOut,
    routes: {
      shareOfLegsOnCoinGeckoVenues: median(multiObs.map((o) => o.routeInCg)),
      labels: Object.entries(labelCounts).sort((a, b) => b[1] - a[1]).slice(0, 25),
    },
    tokens: tokensOut,
  };
  const out = path.join(ROOT, "data", "benchmarks", `jupiter-token-${R.date}.json`);
  await writeFile(out, JSON.stringify(summary, null, 2) + "\n");
  console.log(`\nwrote ${out}; calibration split coverage ${fmt(calCov.bandCoverage ?? NaN, 3)}`);
  if (args["write-calibration"]) {
    const file = path.join(ROOT, "src", "lib", "core", "token-impact-calibration.ts");
    await writeFile(
      file,
      `// GENERATED by scripts/jupiter-token-benchmark.ts --phase=analyze --write-calibration=1 (${R.date}): depth multiplier fitted on the\n` +
        `// train tokens, split-conformal band on the calibration tokens, test tokens never used. Do not edit by hand.\n` +
        `// See docs/METHODOLOGY.md, "Token-wide impact".\n` +
        `import type { TokenImpactCalibration } from "./token-impact";\n\n` +
        `export const TOKEN_IMPACT_CALIBRATION: TokenImpactCalibration = ${JSON.stringify(tcal, null, 2)};\n`,
    );
    console.log(`wrote ${file}`);
  }
}

async function main() {
  await mkdir(SCRATCH, { recursive: true });
  if (PHASE === "tokens" || PHASE === "all") await tokensPhase();
  if (PHASE === "collect" || PHASE === "all") await collect();
  if (PHASE === "analyze" || PHASE === "all") await analyze();
  if (PHASE === "heldout-clean") await heldOutClean();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
