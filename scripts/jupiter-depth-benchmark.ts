/**
 * Learned effective depth (src/lib/core/learned-depth.ts): how deep is a token for Jupiter's BEST route, given only what
 * CoinGecko's token -> pools list says about it?
 *
 *   NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=... COINGECKO_MAX_RPM=120 npx tsx scripts/jupiter-depth-benchmark.ts \
 *        --phase=tokens|collect|analyze [--scratch=/tmp/quantB] [--max-requests=1450] [--write-calibration=1]
 *   Run of 2026-12-07 (after the two earlier benchmarks; their scratch folders are read, not changed):
 *     ... --phase=tokens   (CoinGecko cache seeded from /tmp/tok/cg-cache)
 *     ... --phase=collect --max-requests=1450            (806 Jupiter requests, 89 tokens)
 *     ... --phase=tokens --round=2 && ... --phase=collect --round=2 --max-requests=600   (220 requests, 22 liquid tokens)
 *     ... --phase=analyze                                 (train CV only; the test tokens are not evaluated)
 *     ... --phase=analyze --test=1 --write-calibration=1  (the held-out table; see METHODOLOGY for how often it was looked at)
 *
 * tokens:  candidates = a fixed list of well-known Solana tokens (large caps, LSTs, stables, memecoins; SOL itself, quoted
 *          from USDC) plus the base tokens of CoinGecko megafilter pages (by 24h volume, transactions and reserve), minus the
 *          tokens that already have best-route labels (scripts/jupiter-token-benchmark.ts and the best-route buys of
 *          scripts/jupiter-benchmark.ts). Their token -> pools lists come from CoinGecko (cached in the scratch folder).
 * collect: up to --n tokens (default 145), round-robin over reserve buckets (< $100k, $100k-1M, $1M-10M, >= $10M of
 *          total venue reserve) in hash order, the fixed list first: Jupiter lite-api best-route quotes (quotes only,
 *          ~1 req/s), the same design as the token benchmark: $1 buy, $1 sell, buys and sells of $100 / $1k / $10k / $100k
 *          (sizes above half the total venue reserve skipped).
 * analyze: labels from all three sources (this run, the token benchmark, the pool benchmark's best-route buys): Jupiter's
 *          best-route impact vs a small best-route quote; features from the token -> pools lists; split by token
 *          (tokenSplit, the token benchmark's hash: ~50% train, ~20% calibration, ~30% test). Model selection by grouped
 *          5-fold CV on train only; split-conformal band on calibration; test reported once. Writes
 *          data/benchmarks/jupiter-depth-<date>.json (aggregates, coefficients, per token only mint / split / source / sizes)
 *          and, with --write-calibration=1, src/lib/core/learned-depth-calibration.ts.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CoinGeckoClient, indexIncluded, mapPool } from "../src/lib/coingecko";
import { contamination, fitCalIndex, type FitCalPools } from "../src/lib/bench/fitcal";
import { cachedPoolAddresses } from "./lib/cg-cache";
import { getTokenPools, tokenPoolInputs, type TokenPoolsResponse } from "../src/lib/coingecko/token-pools";
import {
  DEPTH_FEATURES,
  IMPACT_CALIBRATION,
  LEARNED_DEPTH_CALIBRATION,
  TOKEN_IMPACT_CALIBRATION,
  calibratedCost,
  conformalQuantiles,
  depthCurve,
  depthFeatures,
  depthSizeBucket,
  errStats,
  fitDepthModel,
  hash32,
  learnedDepthCost,
  learnedImpactPct,
  quantile,
  relImpactPct,
  splitImpactPct,
  splitVenues,
  tokenVenues,
  type DepthFeature,
  type DepthModel,
  type DepthObs,
  type LearnedDepthCalibration,
  type TokenDepthFeatures,
  type TokenPoolInput,
  type TokenVenue,
} from "../src/lib/core";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const PHASE = args.phase ?? "analyze";
const SCRATCH = args.scratch ?? "/tmp/quantB";
const MAX_REQUESTS = Number(args["max-requests"] ?? 1450);
const N_TOKENS = Number(args.n ?? 145);
/** Round 2 (--round=2): more liquid tokens (pools with >= $500k reserve), written next to round 1's files with a -r2 suffix. */
const ROUND = Number(args.round ?? 1);
const sfx = ROUND === 1 ? "" : `-r${ROUND}`;
const JUP = "https://lite-api.jup.ag";
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const SIZES = [100, 1000, 10_000, 100_000];
const cal = IMPACT_CALIBRATION;
const PREV_TOKEN_RUNS = args["tok-runs"] ?? "/tmp/tok/runs.json";
const PREV_POOL_RUNS = (args["pool-runs"] ?? "/tmp/jup/runs.json,/tmp/jup2/runs.json").split(",");

/** Fixed candidates (symbol, mint): large caps, LSTs, stables, memecoins. A wrong mint just finds no pools. */
const FIXED: Array<[string, string]> = [
  ["SOL", SOL],
  ["USDT", USDT],
  ["JTO", "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL"],
  ["PYTH", "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3"],
  ["bSOL", "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1"],
  ["hSOL", "he1iusmfkpAdwvxLNGV8Y1iSbj4rUy6yMhEA3fotn9A"],
  ["dSOL", "Dso1bDeDjCQxTrWHqUUi63oBvV7Mdm6WaobLbQ7gnPQ"],
  ["bonkSOL", "BonK1YhkXEGLZzwtcvRTip3gAL9nCeQD7ppZBLXhtTs"],
  ["vSOL", "vSoLxydx6akxyMD9XEcPvGYNGq6Nn66oqVb3UkGkei7"],
  ["JSOL", "7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn"],
  ["ORCA", "orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE"],
  ["POPCAT", "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr"],
  ["W", "85VBFQZC9TZkfaptBWjvUw7YbZjy52A6mjtPGjstQAmQ"],
  ["HNT", "hntyVP6YFm1Hg25TN9WGLqM12b8TQmcknKrdu1oxWux"],
  ["TRUMP", "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN"],
  ["PENGU", "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv"],
  ["FARTCOIN", "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump"],
  ["JLP", "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4"],
  ["DRIFT", "DriFtupJYLTosbwoN8koMbEYSx54aFAVLddWsbksjwg7"],
  ["TNSR", "TNSRxcUxoT9xBG3de7PiJyTDYu7kskLqcpddxnEJAS6"],
  ["WEN", "WENWENvqqNya429ubCdR81ZmD69brwQaaBYY6p3LCpk"],
  ["SAMO", "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"],
  ["MOODENG", "ED5nyyWEzpPPiWimP8vYm7sD7TD3LAt3Q3gRTWHzPJBY"],
  ["GOAT", "CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump"],
  ["AI16Z", "HeLp6NuQkmYB4pYWo2zYs22mESHXPQYzXbB8n4V98jwC"],
  ["PNUT", "2qEHjDLDLbuBgRYvsxhc5D6uDWAivNFZGan56P1tpump"],
  ["PUMP", "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn"],
  ["USDG", "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH"],
  ["USDe", "DEkqHyPN7GMRJ5cArtQFAWefqbZb33Hyf6s5iCwjEonT"],
  ["USDY", "A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6"],
];

export type Split = "train" | "cal" | "test";
/** The token benchmark's split (scripts/jupiter-token-benchmark.ts), fixed before any fitting. */
export function tokenSplit(mint: string): Split {
  const h = hash32(`tok:${mint}`) % 100;
  return h < 50 ? "train" : h < 70 ? "cal" : "test";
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
  inputMint?: string;
  tinyBuy: RawQuote;
  tinySell?: RawQuote;
  points: Array<{ side: "buy" | "sell"; sizeUsd: number; q: RawQuote }>;
}
interface Candidate {
  mint: string;
  symbol: string;
  source: "fixed" | "megafilter";
  venues: number;
  totalReserveUsd: number;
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

const cgClient = () => new CoinGeckoClient({ cacheDir: path.join(SCRATCH, "cg-cache"), cacheTtlSec: 30 * 86_400 });

/** The token's CoinGecko pool list (cached) and when it was fetched (ms). */
async function tokenPools(cg: CoinGeckoClient, mint: string): Promise<{ r: TokenPoolsResponse; fetchedAtMs: number }> {
  const r = await getTokenPools(cg, "solana", mint, { ttlSec: 30 * 86_400 });
  const url = `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/tokens/${mint}/pools?include=base_token%2Cquote_token%2Cdex&page=1`;
  let fetchedAtMs = Date.now();
  for (const f of await readdir(path.join(SCRATCH, "cg-cache")).catch(() => [] as string[])) {
    if (f !== `${createHash("sha1").update(url).digest("hex")}.json`) continue;
    fetchedAtMs = (JSON.parse(await readFile(path.join(SCRATCH, "cg-cache", f), "utf8")) as { fetchedAt: number }).fetchedAt;
  }
  return { r, fetchedAtMs };
}

function symbolOf(r: TokenPoolsResponse, mint: string): string {
  const idx = indexIncluded(r.included);
  for (const raw of r.data ?? []) {
    const p = mapPool(raw, "solana", idx);
    if (p.baseToken.address === mint) return p.baseToken.symbol;
    if (p.quoteToken.address === mint) return p.quoteToken.symbol;
  }
  return "";
}

/** The input asset of a trade in `mint`: SOL, USDC for SOL itself. */
const inputFor = (mint: string) => (mint === SOL ? USDC : SOL);

/** Venue rules of the shipped token-wide calibration, without the relative cutoff (every pool the token trades in). */
export function venuesOf(pools: TokenPoolInput[], mint: string, inputMint: string) {
  return tokenVenues(pools, mint, inputMint, cal, {
    minReserveUsd: TOKEN_IMPACT_CALIBRATION.minReserveUsd,
    majorHopPct: TOKEN_IMPACT_CALIBRATION.majorHopPct,
    otherHopPct: TOKEN_IMPACT_CALIBRATION.otherHopPct,
    otherQuote: TOKEN_IMPACT_CALIBRATION.otherQuote,
    minShareOfDeepest: 0,
  });
}

/** Tokens that already have best-route labels in the earlier benchmarks. */
async function labelledMints(): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    for (const r of (JSON.parse(await readFile(PREV_TOKEN_RUNS, "utf8")) as { runs: TokenRun[] }).runs) out.add(r.mint);
  } catch (e) {
    console.warn(`token runs: ${String(e).slice(0, 100)}`);
  }
  if (ROUND > 1)
    for (const r of (JSON.parse(await readFile(path.join(SCRATCH, "runs.json"), "utf8")) as { runs: TokenRun[] }).runs) out.add(r.mint);
  for (const f of PREV_POOL_RUNS) {
    try {
      const d = JSON.parse(await readFile(f, "utf8")) as { runs: Array<{ pool: { token: { mint: string } }; points: Array<{ route: string; q: RawQuote }> }> };
      for (const r of d.runs) if (r.points.some((p) => p.route === "best" && p.q.ok)) out.add(r.pool.token.mint);
    } catch (e) {
      console.warn(`pool runs ${f}: ${String(e).slice(0, 100)}`);
    }
  }
  return out;
}

async function tokensPhase() {
  await mkdir(path.join(SCRATCH, "cg-cache"), { recursive: true });
  // Seed the CoinGecko cache with the token benchmark's lists (same URLs).
  for (const f of await readdir("/tmp/tok/cg-cache").catch(() => [] as string[])) await copyFile(path.join("/tmp/tok/cg-cache", f), path.join(SCRATCH, "cg-cache", f)).catch(() => {});
  const have = await labelledMints();
  const cg = cgClient();
  const cands = new Map<string, Candidate["source"]>();
  if (ROUND === 1) for (const [, m] of FIXED) if (!have.has(m)) cands.set(m, "fixed");
  // Round 1: by 24h volume, transactions and reserve; plus the busiest pools under $1M reserve (long tail).
  // Round 2: pools with >= $500k reserve by 24h volume and by transactions (liquid tokens).
  const queries: Array<{ sort: string; min?: number; max?: number }> =
    ROUND === 1
      ? [{ sort: "h24_volume_usd_desc" }, { sort: "h24_tx_count_desc" }, { sort: "reserve_in_usd_desc" }, { sort: "h24_volume_usd_desc", max: 1_000_000 }]
      : [{ sort: "h24_volume_usd_desc", min: 500_000 }, { sort: "h24_tx_count_desc", min: 500_000 }];
  for (const { sort, min, max } of queries)
    for (let page = 1; page <= (sort === "reserve_in_usd_desc" ? 5 : 10); page++) {
      try {
        const resp = await cg.megafilter(
          { networks: "solana", reserve_in_usd_min: min ?? 20_000, ...(max ? { reserve_in_usd_max: max } : {}), sort, page, include: "base_token,quote_token,dex" } as never,
          { ttlSec: 30 * 86_400 },
        );
        const inc = indexIncluded(resp.included);
        for (const raw of resp.data ?? []) {
          const p = mapPool(raw, "solana", inc);
          for (const t of [p.baseToken.address, p.quoteToken.address]) if (t !== SOL && t !== USDC && t !== USDT && !have.has(t) && !cands.has(t)) cands.set(t, "megafilter");
        }
      } catch (e) {
        console.warn(`megafilter ${sort} p${page}: ${String(e).slice(0, 120)}`);
      }
    }
  console.log(`candidates: ${cands.size} (fixed ${[...cands.values()].filter((s) => s === "fixed").length}); ${have.size} tokens already labelled`);
  const out: Candidate[] = [];
  for (const [mint, source] of cands) {
    try {
      const { r } = await tokenPools(cg, mint);
      const { venues } = venuesOf(tokenPoolInputs(r, "solana"), mint, inputFor(mint));
      out.push({ mint, symbol: symbolOf(r, mint), source, venues: venues.length, totalReserveUsd: venues.reduce((a, v) => a + v.reserveUsd, 0) });
    } catch (e) {
      console.warn(`${mint}: ${String(e).slice(0, 100)}`);
    }
  }
  console.log(`tokens with a venue: ${out.filter((t) => t.venues > 0).length} / ${out.length}; CG requests ${cg.requestCount}`);
  await writeFile(path.join(SCRATCH, `tokens${sfx}.json`), JSON.stringify(out));
}

const bucketOf = (r: number) => (r < 1e5 ? 0 : r < 1e6 ? 1 : r < 1e7 ? 2 : 3);

/**
 * Megafilter's top-reserve pools are mostly fake listings (a "TAO" or "MONERO" with a single pool of several $B against a
 * token of its own): a megafilter candidate whose only venue holds more than $10M is skipped.
 */
const implausible = (t: Candidate) => t.source === "megafilter" && t.venues === 1 && t.totalReserveUsd > 10_000_000;

function pick(cands: Candidate[]): Candidate[] {
  const ok = cands.filter((t) => t.venues > 0 && !implausible(t));
  const order = (t: Candidate) => hash32(`pickB:${t.mint}`);
  const fixed = ok.filter((t) => t.source === "fixed").sort((a, b) => order(a) - order(b));
  const rest = ok.filter((t) => t.source !== "fixed").sort((a, b) => order(a) - order(b));
  // Round 2: liquid buckets only, deepest first.
  const buckets = (ROUND === 1 ? [0, 1, 2, 3] : [3, 2]).map((b) => rest.filter((t) => bucketOf(t.totalReserveUsd) === b));
  const out = [...fixed];
  for (let i = 0; out.length < N_TOKENS && buckets.some((b) => i < b.length); i++) for (const b of buckets) if (i < b.length && out.length < N_TOKENS) out.push(b[i]);
  return out;
}

async function collect() {
  await mkdir(path.join(SCRATCH, "jup-cache"), { recursive: true });
  const cands = JSON.parse(await readFile(path.join(SCRATCH, `tokens${sfx}.json`), "utf8")) as Candidate[];
  const picked = pick(cands);
  const { body } = await jupGet(`${JUP}/price/v3?ids=${SOL}&_d=quantB`);
  const solUsd = (body as Record<string, { usdPrice?: number }>)?.[SOL]?.usdPrice;
  if (typeof solUsd !== "number") throw new Error("no SOL price");
  console.log(`SOL $${solUsd}; ${picked.length} tokens; buckets ${[0, 1, 2, 3].map((b) => picked.filter((t) => bucketOf(t.totalReserveUsd) === b).length).join("/")}`);
  const runs: TokenRun[] = [];
  for (const t of picked) {
    if (requests >= MAX_REQUESTS - 10) break;
    const input = inputFor(t.mint);
    const [inUsd, inDec] = input === SOL ? [solUsd, 9] : [1, 6];
    const amt = (usd: number) => (usd / inUsd) * 10 ** inDec;
    const tinyBuy = await quote(input, t.mint, amt(1));
    const run: TokenRun = { mint: t.mint, solUsd, inputMint: input, tinyBuy, points: [] };
    runs.push(run);
    if (tinyBuy.ok) {
      const tokPerUsd = tinyBuy.outAmount! / ((tinyBuy.inAmount! / 10 ** inDec) * inUsd);
      run.tinySell = await quote(t.mint, input, tinyBuy.outAmount!);
      for (const s of SIZES) {
        if (s > 0.5 * t.totalReserveUsd) continue;
        run.points.push({ side: "buy", sizeUsd: s, q: await quote(input, t.mint, amt(s)) });
        if (run.tinySell.ok) run.points.push({ side: "sell", sizeUsd: s, q: await quote(t.mint, input, s * tokPerUsd) });
      }
    }
    console.log(`${t.symbol} ${t.venues} venues $${Math.round(t.totalReserveUsd)}: ${run.points.filter((p) => p.q.ok).length} quotes ok; requests ${requests}`);
    await writeFile(path.join(SCRATCH, `runs${sfx}.json`), JSON.stringify({ date: "2026-12-07", solUsd, runs }));
  }
  await writeFile(path.join(SCRATCH, `runs${sfx}.json`), JSON.stringify({ date: "2026-12-07", solUsd, runs }));
  console.log(`done: ${runs.length} tokens, ${requests} Jupiter requests`);
}

// ---------------------------------------------------------------- analysis

const EPS = 0.02;
interface PoolBenchRun {
  pool: { address: string; token: { mint: string }; quote: { mint: string } };
  points: Array<{ side: "buy" | "sell"; sizeUsd: number; route: "direct" | "best"; q: RawQuote }>;
}
type Source = "token-bench" | "depth-run" | "depth-run-2" | "pool-bench-1" | "pool-bench-2";
const SOURCES: Source[] = ["token-bench", "depth-run", "depth-run-2", "pool-bench-1", "pool-bench-2"];
interface Obs {
  mint: string;
  split: Split;
  source: Source;
  side: "buy" | "sell";
  sizeUsd: number;
  refUsd: number;
  inputMint: string;
  measPct: number;
  f: TokenDepthFeatures;
  /** Venues under the shipped token-wide rules (relative cutoff included). */
  twVenues: TokenVenue[];
  singlePct: number;
  tokenWidePct: number;
  weight: number;
}

const rate = (q: RawQuote) => q.outAmount! / q.inAmount!;
const median = (xs: number[]) => quantile(xs, 0.5);
const lr = (pred: number, meas: number) => Math.log(meas + EPS) - Math.log(Math.max(0, pred) + EPS);
const fmt = (x: number | undefined, d = 3) => (x !== undefined && Number.isFinite(x) ? x.toFixed(d) : "n/a");

/** Single-pool model on the deepest venue and the shipped token-wide model, both relative to the reference size. */
function baselines(f: TokenDepthFeatures, twVenues: TokenVenue[], side: "buy" | "sell", S: number, ref: number) {
  const d = f.deepest;
  const sp = (x: number) => calibratedCost(x, d.reserveUsd, d.dex, cal, { side, volume24hUsd: d.volume24hUsd }).impactPct / 100;
  const tcal = TOKEN_IMPACT_CALIBRATION;
  const sv = splitVenues(twVenues, cal, side, tcal.secondaryWeight ?? 1);
  const tw = (x: number) => splitImpactPct(x, sv, tcal) / 100;
  return { singlePct: relImpactPct(sp(S), sp(ref)), tokenWidePct: twVenues.length ? relImpactPct(tw(S), tw(ref)) : NaN };
}

/** Feature vector in model order with missing values imputed. */
function rawVector(o: Pick<Obs, "f" | "side">, features: DepthFeature[], impute: Partial<Record<DepthFeature, number>>): number[] {
  return features.map((n) => {
    const v = n === "sell" ? (o.side === "sell" ? 1 : 0) : o.f.raw[n];
    return v !== null && Number.isFinite(v) ? v : impute[n]!;
  });
}

function toDepthObs(os: Obs[], features: DepthFeature[], impute: Partial<Record<DepthFeature, number>>, curve: "family" | "cp"): DepthObs[] {
  return os.map((o) => ({
    x: rawVector(o, features, impute),
    sizeUsd: o.sizeUsd,
    refUsd: o.refUsd,
    reserveUsd: o.f.deepest.reserveUsd,
    curve: depthCurve(o.f.deepest, o.side, { curve }, cal),
    measPct: o.measPct,
    weight: o.weight,
  }));
}

function predict(o: Obs, m: DepthModel): number {
  const ldc = { model: m, logRatioRange: [-6, 8] as [number, number] } as LearnedDepthCalibration;
  const at = (x: number) => learnedImpactPct(x, o.f, ldc, cal, o.side) / 100;
  return relImpactPct(at(o.sizeUsd), at(o.refUsd));
}

/** Mean over the four sizes of the median |log ratio| (every size counts equally; the token benchmark's criterion). */
function criterion(rows: Array<{ o: Obs; pred: number }>): number {
  const per = SIZES.map((sz) => rows.filter((r) => r.o.sizeUsd === sz).map((r) => Math.abs(lr(r.pred, r.o.measPct)))).filter((x) => x.length);
  return per.reduce((a, x) => a + median(x), 0) / per.length;
}

function evalRows(rows: Array<{ pred: number; meas: number; band?: [number, number] }>) {
  if (!rows.length) return { n: 0, medAbsErrPp: NaN, medAbsLogRatio: NaN, medLogRatio: NaN, within2x: NaN, bandCoverage: undefined as number | undefined };
  const s = errStats(rows.map((r) => r.pred), rows.map((r) => r.meas), EPS);
  const banded = rows.filter((r) => r.band);
  return {
    n: rows.length,
    medAbsErrPp: s.medAbsErrPp,
    medAbsLogRatio: s.medAbsLogRatio,
    medLogRatio: median(rows.map((r) => lr(r.pred, r.meas))),
    within2x: s.within2x,
    bandCoverage: banded.length ? banded.filter((r) => r.meas >= r.band![0] - 1e-9 && r.meas <= r.band![1] + 1e-9).length / banded.length : undefined,
  };
}

function bandAround(pred: number, q: [number, number]): [number, number] {
  return [Math.min(pred, Math.max(0, (pred + EPS) * Math.exp(q[0]) - EPS)), Math.max(pred, Math.min(100, (pred + EPS) * Math.exp(q[1]) - EPS))];
}

const RESERVE_ONLY: DepthFeature[] = ["logReserveDeep", "logReserveRatio", "logVenues", "famClmm", "famDlmm", "famDamm", "famBonding", "sell"];
const ACTIVITY: DepthFeature[] = [...RESERVE_ONLY, "logTurnover", "logTx24", "logAvgTrade", "logAgeDays", "listed"];
const PEG: DepthFeature[] = [...ACTIVITY, "pegUsd", "pegSol"];
const INTERACT: DepthFeature[] = [...PEG, "clmmXDepth", "dlmmXDepth", "absChg24"];
const FULL: DepthFeature[] = [...DEPTH_FEATURES];
/** Liquid: total venue reserve >= $1M (fixed before fitting). */
const isLiquid = (o: Obs) => o.f.totalReserveUsd >= 1_000_000;

const DEPTH_RULES = {
  minReserveUsd: TOKEN_IMPACT_CALIBRATION.minReserveUsd,
  majorHopPct: TOKEN_IMPACT_CALIBRATION.majorHopPct,
  otherHopPct: TOKEN_IMPACT_CALIBRATION.otherHopPct,
  otherQuote: TOKEN_IMPACT_CALIBRATION.otherQuote,
};

/** Every labelled observation (all three sources) with its features and the two baseline predictions. */
async function loadObservations() {
  const cg = cgClient();
  const rules = DEPTH_RULES;
  const featCache = new Map<string, { f: TokenDepthFeatures | null; tw: TokenVenue[] }>();
  const feats = async (mint: string, inputMint: string) => {
    const key = `${mint}|${inputMint}`;
    if (!featCache.has(key)) {
      const { r, fetchedAtMs } = await tokenPools(cg, mint);
      const pools = tokenPoolInputs(r, "solana");
      const f = depthFeatures(pools, mint, inputMint, cal, rules, Math.floor(fetchedAtMs / 1000));
      const tcal = TOKEN_IMPACT_CALIBRATION;
      const tw = tokenVenues(pools, mint, inputMint, cal, { ...rules, ...(tcal.minShareOfDeepest !== undefined ? { minShareOfDeepest: tcal.minShareOfDeepest } : {}) }).venues;
      featCache.set(key, { f, tw });
    }
    return featCache.get(key)!;
  };
  const obs: Omit<Obs, "weight">[] = [];
  const excluded = { pathological: new Set<string>(), noVenue: new Set<string>(), noRoute: new Set<string>() };
  const push = async (mint: string, source: Source, inputMint: string, side: "buy" | "sell", sizeUsd: number, refUsd: number, measPct: number) => {
    if (!Number.isFinite(measPct) || sizeUsd < 100 || sizeUsd > 100_000) return;
    const { f, tw } = await feats(mint, inputMint);
    if (!f) return void excluded.noVenue.add(mint);
    obs.push({ mint, split: tokenSplit(mint), source, side, sizeUsd, refUsd, inputMint, measPct: Math.max(0, measPct), f, twVenues: tw, ...baselines(f, tw, side, sizeUsd, refUsd) });
  };
  // Token benchmark and this run: $1 buy / sell references on the best route.
  const tokenRunFiles: Array<[Source, string]> = [["token-bench", PREV_TOKEN_RUNS], ["depth-run", path.join(SCRATCH, "runs.json")], ["depth-run-2", path.join(SCRATCH, "runs-r2.json")]];
  const requests: Record<string, number> = {};
  for (const [source, file] of tokenRunFiles) {
    let R: { runs: TokenRun[] };
    try {
      R = JSON.parse(await readFile(file, "utf8")) as { runs: TokenRun[] };
    } catch {
      continue;
    }
    requests[source] = R.runs.reduce((a, r) => a + 1 + (r.tinySell ? 1 : 0) + r.points.length, 0);
    for (const r of R.runs) {
      const input = r.inputMint ?? SOL;
      if (!r.tinyBuy.ok) {
        excluded.noRoute.add(r.mint);
        continue;
      }
      // A best-route $1 round trip that loses more than 20%: the token's listed depth is not tradable (excluded, counted).
      if (r.tinySell?.ok && r.tinySell.outAmount! / r.tinyBuy.inAmount! < 0.8) {
        excluded.pathological.add(r.mint);
        continue;
      }
      for (const p of r.points) {
        if (!p.q.ok) continue;
        const ref = p.side === "buy" ? r.tinyBuy : r.tinySell;
        if (!ref?.ok) continue;
        await push(r.mint, source, input, p.side, p.sizeUsd, 1, (1 - rate(p.q) / rate(ref)) * 100);
      }
    }
  }
  // Pool benchmark: best-route buys, against the smallest best-route buy of the same pool ($10 in run 1, $100 in run 2); one
  // pool per token and run (the first in the file).
  for (const [i, file] of PREV_POOL_RUNS.entries()) {
    const source: Source = i === 0 ? "pool-bench-1" : "pool-bench-2";
    const R = JSON.parse(await readFile(file, "utf8")) as { runs: PoolBenchRun[] };
    const seen = new Set<string>();
    for (const r of R.runs) {
      const best = r.points.filter((p) => p.route === "best" && p.side === "buy" && p.q.ok).sort((a, b) => a.sizeUsd - b.sizeUsd);
      if (best.length < 2 || seen.has(r.pool.token.mint)) continue;
      seen.add(r.pool.token.mint);
      const ref = best[0];
      for (const p of best.slice(1)) await push(r.pool.token.mint, source, r.pool.quote.mint, "buy", p.sizeUsd, ref.sizeUsd, (1 - rate(p.q) / rate(ref.q)) * 100);
    }
  }
  // Weights: 1 / sqrt(observations of the token), so tokens quoted in several sources do not dominate.
  const nTok = new Map<string, number>();
  for (const o of obs) nTok.set(o.mint, (nTok.get(o.mint) ?? 0) + 1);
  const all: Obs[] = obs.map((o) => ({ ...o, weight: 1 / Math.sqrt(nTok.get(o.mint)!) }));
  return { all, excluded, requests };
}

/** The held-out table: single-pool (its conformal band on the calibration tokens), token-wide, v3 and gated, by group. */
function heldOutTable(test: Obs[], calib: Obs[], ldc: LearnedDepthCalibration) {
  const tokensOf = (os: Obs[]) => new Set(os.map((o) => o.mint)).size;
  const v3 = (o: Obs) => {
    const p = relImpactPct(learnedImpactPct(o.sizeUsd, o.f, ldc, cal, o.side) / 100, learnedImpactPct(o.refUsd, o.f, ldc, cal, o.side) / 100);
    return { pred: p, band: bandAround(p, ldc.band.bySize?.[depthSizeBucket(o.sizeUsd)]?.impact ?? ldc.band.impact) };
  };
  const qSingle = conformalQuantiles(calib.map((o) => lr(o.singlePct, o.measPct)), 0.1);
  const tcal = TOKEN_IMPACT_CALIBRATION;
  const qTw = (o: Obs) => (o.twVenues.length > 1 ? tcal.band.byGroup?.multi?.impact : tcal.band.byGroup?.single?.impact) ?? tcal.band.impact;
  const groups: Array<[string, (o: Obs) => boolean]> = [
    ["all", () => true],
    ["multi-venue", (o) => o.twVenues.length >= 2],
    ["single-venue", (o) => o.twVenues.length === 1],
    ...SIZES.map((s) => [`$${s.toLocaleString("en-US")}`, (o: Obs) => o.sizeUsd === s] as [string, (o: Obs) => boolean]),
    ["liquid (venue reserve >= $1M)", isLiquid],
    ["long-tail (< $1M)", (o) => !isLiquid(o)],
    ...SIZES.map((s) => [`liquid $${s.toLocaleString("en-US")}`, (o: Obs) => isLiquid(o) && o.sizeUsd === s] as [string, (o: Obs) => boolean]),
    ...SIZES.map((s) => [`long-tail $${s.toLocaleString("en-US")}`, (o: Obs) => !isLiquid(o) && o.sizeUsd === s] as [string, (o: Obs) => boolean]),
    ["listed on CoinGecko", (o) => o.f.raw.listed === 1],
    ["not listed", (o) => o.f.raw.listed !== 1],
    ["buys", (o) => o.side === "buy"],
    ["sells", (o) => o.side === "sell"],
  ];
  const heldOut = groups.map(([name, g]) => {
    const os = test.filter(g);
    return {
      group: name,
      n: os.length,
      tokens: tokensOf(os),
      medianJupiterPct: os.length ? median(os.map((o) => o.measPct)) : NaN,
      singlePool: evalRows(os.map((o) => ({ pred: o.singlePct, meas: o.measPct, band: bandAround(o.singlePct, qSingle) }))),
      tokenWide: evalRows(os.filter((o) => Number.isFinite(o.tokenWidePct)).map((o) => ({ pred: o.tokenWidePct, meas: o.measPct, band: bandAround(o.tokenWidePct, qTw(o)) }))),
      learnedDepth: evalRows(os.map((o) => ({ meas: o.measPct, ...v3(o) }))),
      // As the card uses it (added after the first look at this table): learned depth for liquid tokens, the token-wide
      // model (else single-pool) for the rest.
      gated: evalRows(os.map((o) => (isLiquid(o) ? { meas: o.measPct, ...v3(o) } : Number.isFinite(o.tokenWidePct) ? { pred: o.tokenWidePct, meas: o.measPct, band: bandAround(o.tokenWidePct, qTw(o)) } : { pred: o.singlePct, meas: o.measPct, band: bandAround(o.singlePct, qSingle) }))),
    };
  });
  return heldOut;
}

async function analyze() {
  const { all, excluded, requests } = await loadObservations();
  const by = (s: Split) => all.filter((o) => o.split === s);
  const train = by("train");
  const calib = by("cal");
  const test = by("test");
  const tokensOf = (os: Obs[]) => new Set(os.map((o) => o.mint)).size;
  console.log(`observations ${all.length} (${tokensOf(all)} tokens): train ${train.length} / ${tokensOf(train)}, cal ${calib.length} / ${tokensOf(calib)}, test ${test.length} / ${tokensOf(test)}`);
  console.log(`by source: ${JSON.stringify(Object.fromEntries(SOURCES.map((s) => [s, all.filter((o) => o.source === s).length])))}`);
  console.log(`excluded tokens: pathological ${excluded.pathological.size}, no venue ${excluded.noVenue.size}, no route ${excluded.noRoute.size}`);

  if (args.dump) {
    // Train tokens only, for exploration (scratch; never committed).
    await writeFile(path.join(SCRATCH, "train-obs.json"), JSON.stringify(train.map((o) => ({ mint: o.mint, source: o.source, side: o.side, sizeUsd: o.sizeUsd, refUsd: o.refUsd, measPct: o.measPct, singlePct: o.singlePct, tokenWidePct: o.tokenWidePct, family: o.f.deepest.family, reserve: o.f.deepest.reserveUsd, total: o.f.totalReserveUsd, venues: o.f.venues, twVenues: o.twVenues.length, raw: o.f.raw }))));
  }
  // Imputation: train-token medians of each feature (one value per token).
  const tokenFeat = (os: Obs[]) => [...new Map(os.map((o) => [o.mint, o.f])).values()];
  const impute: Partial<Record<DepthFeature, number>> = {};
  for (const n of DEPTH_FEATURES) {
    if (n === "sell") continue;
    const xs = tokenFeat(train).map((f) => f.raw[n]).filter((x): x is number => x !== null && Number.isFinite(x));
    impute[n] = xs.length ? median(xs) : 0;
  }
  const missing = Object.fromEntries(DEPTH_FEATURES.filter((n) => n !== "sell").map((n) => [n, tokenFeat(all).filter((f) => f.raw[n as Exclude<DepthFeature, "sell">] === null).length]));
  console.log(`missing feature values (tokens): ${JSON.stringify(missing)}`);

  // Model selection: grouped 5-fold CV on train tokens only.
  const fold = (m: string) => hash32(`cv:${m}`) % 5;
  // Grid: the family curve with every option; constant product (cp) with one size slope only (it never came close).
  const SETS: Array<[string, DepthFeature[]]> = [["reserve-only", RESERVE_ONLY], ["reserve+activity", ACTIVITY], ["activity+peg", PEG], ["peg+interactions", INTERACT], ["full", FULL]];
  const configs = (["family", "cp"] as const).flatMap((curve) =>
    (curve === "family" ? (["none", "global", "features"] as const) : (["global"] as const)).flatMap((sizeSlope) =>
      (curve === "family" ? [false, true] : [false]).flatMap((floor) =>
        (curve === "family" ? [1, 0.2] : [0.2]).flatMap((huberDelta) =>
          [0.001, 0.01, 0.1, 0.3, 1].flatMap((lambda) => SETS.map(([featureSet, features]) => ({ curve, sizeSlope, floor, huberDelta, lambda, featureSet, features }))),
        ),
      ),
    ),
  );
  const cfgName = (c: (typeof configs)[number]) => `${c.curve} slope=${c.sizeSlope} floor=${c.floor} huber=${c.huberDelta} lambda=${c.lambda} ${c.featureSet}`;
  const ITERS = Number(args.iters ?? 1500);
  const cvRows: Array<{ config: string; cv: number }> = [];
  const cvPreds = new Map<string, Array<{ o: Obs; pred: number }>>();
  let bestCfg: (typeof configs)[number] | null = null;
  let bestCv = Infinity;
  const t0 = Date.now();
  for (const c of configs) {
    const rows: Array<{ o: Obs; pred: number }> = [];
    for (let k = 0; k < 5; k++) {
      const tr = train.filter((o) => fold(o.mint) !== k);
      const va = train.filter((o) => fold(o.mint) === k);
      const fit = fitDepthModel(toDepthObs(tr, c.features, impute, c.curve), { features: c.features, lambda: c.lambda, sizeSlope: c.sizeSlope, curve: c.curve, huberDelta: c.huberDelta, floor: c.floor, iters: ITERS });
      const m: DepthModel = { ...fit, curve: c.curve, impute };
      for (const o of va) rows.push({ o, pred: predict(o, m) });
    }
    const cv = criterion(rows);
    const name = cfgName(c);
    cvPreds.set(name, rows);
    cvRows.push({ config: name, cv });
    console.log(`CV ${name.padEnd(40)} ${fmt(cv)}  (${Math.round((Date.now() - t0) / 1000)} s)`);
    if (cv < bestCv - 1e-9) {
      bestCv = cv;
      bestCfg = c;
    }
  }
  const cvSingle = criterion(train.map((o) => ({ o, pred: o.singlePct })));
  const cvTokenWide = criterion(train.filter((o) => Number.isFinite(o.tokenWidePct)).map((o) => ({ o, pred: o.tokenWidePct })));
  console.log(`train criterion of the baselines (no fitting involved): single-pool ${fmt(cvSingle)}, token-wide ${fmt(cvTokenWide)}`);
  const c = bestCfg!;
  const oofBreakdown: Array<Record<string, unknown>> = [];
  // Out-of-fold breakdown on train tokens (chosen config vs the baselines): median |log ratio| (median log ratio).
  {
    const oof = cvPreds.get(cfgName(c))!;
    const cellOf = (rows: Array<{ o: Obs; pred: number }>) => (rows.length ? `${fmt(median(rows.map((r) => Math.abs(lr(r.pred, r.o.measPct)))), 2)} (${fmt(median(rows.map((r) => lr(r.pred, r.o.measPct))), 2)})` : "n/a");
    const cvGroups: Array<[string, (o: Obs) => boolean]> = [
      ["all", () => true],
      ...SIZES.map((sz) => [`liquid $${sz}`, (o: Obs) => isLiquid(o) && o.sizeUsd === sz] as [string, (o: Obs) => boolean]),
      ...SIZES.map((sz) => [`long-tail $${sz}`, (o: Obs) => !isLiquid(o) && o.sizeUsd === sz] as [string, (o: Obs) => boolean]),
    ];
    console.log("out-of-fold on train: |log ratio| (signed): single / token-wide / chosen");
    for (const [name, g] of cvGroups) {
      const rows = oof.filter((r) => g(r.o));
      const stat = (rs: Array<{ o: Obs; pred: number }>) => ({ medAbsLogRatio: Number(median(rs.map((r) => Math.abs(lr(r.pred, r.o.measPct)))).toFixed(3)), medLogRatio: Number(median(rs.map((r) => lr(r.pred, r.o.measPct))).toFixed(3)) });
      oofBreakdown.push({ group: name, n: rows.length, singlePool: stat(rows.map((r) => ({ o: r.o, pred: r.o.singlePct }))), tokenWide: stat(rows.filter((r) => Number.isFinite(r.o.tokenWidePct)).map((r) => ({ o: r.o, pred: r.o.tokenWidePct }))), learnedDepth: stat(rows) });
      console.log(`  ${name.padEnd(18)} n=${String(rows.length).padStart(4)}  ${cellOf(rows.map((r) => ({ o: r.o, pred: r.o.singlePct })))}  ${cellOf(rows.filter((r) => Number.isFinite(r.o.tokenWidePct)).map((r) => ({ o: r.o, pred: r.o.tokenWidePct })))}  ${cellOf(rows)}`);
    }
  }
  const fit = fitDepthModel(toDepthObs(train, c.features, impute, c.curve), { features: c.features, lambda: c.lambda, sizeSlope: c.sizeSlope, curve: c.curve, huberDelta: c.huberDelta, floor: c.floor, iters: ITERS * 2 });
  const { loss: _loss, ...fitted } = fit;
  void _loss;
  const model: DepthModel = { ...fitted, curve: c.curve, impute };
  console.log(`chosen: ${cfgName(c)}; intercept ${fmt(model.intercept)}, size slope ${fmt(model.sizeSlope)}, floor ${fmt(model.floorPct, 4)}%`);
  for (const [j, n] of model.features.entries()) console.log(`  ${n.padEnd(16)} level ${fmt(model.coef[j])}  slope ${fmt(model.slopeCoef?.[j])}  (mean ${fmt(model.mean[j])}, sd ${fmt(model.sd[j])})`);

  // Split-conformal band on calibration tokens: overall and by size bucket (>= 30 residuals and >= 8 tokens).
  const resid = (os: Obs[]) => os.map((o) => lr(predict(o, model), o.measPct));
  const qAll = conformalQuantiles(resid(calib), 0.1);
  const bySize: NonNullable<LearnedDepthCalibration["band"]["bySize"]> = {};
  for (const sz of SIZES) {
    const os = calib.filter((o) => depthSizeBucket(o.sizeUsd) === depthSizeBucket(sz));
    if (os.length >= 30 && tokensOf(os) >= 8) bySize[depthSizeBucket(sz)] = { impact: conformalQuantiles(resid(os), 0.1).map((x) => Number(x.toFixed(4))) as [number, number], n: os.length };
  }
  const round = (xs: number[], d = 6) => xs.map((x) => Number(x.toFixed(d)));
  const ldc: LearnedDepthCalibration = {
    version: `jupiter-depth-2026-12-07`,
    fittedOn: "2026-12-07",
    model: { ...model, mean: round(model.mean), sd: round(model.sd), coef: round(model.coef), slopeCoef: round(model.slopeCoef ?? []), intercept: Number(model.intercept.toFixed(6)), sizeSlope: Number(model.sizeSlope.toFixed(6)), sizeCenter: Number((model.sizeCenter ?? 0).toFixed(6)), ...(model.floorPct !== undefined ? { floorPct: Number(model.floorPct.toFixed(6)) } : {}), impute: Object.fromEntries(Object.entries(impute).map(([k, v]) => [k, Number(v!.toFixed(6))])) },
    rules: DEPTH_RULES,
    logRatioRange: [-6, 8],
    // Gate added after the first held-out evaluation (see the METHODOLOGY section): liquid tokens only.
    gate: { minTotalReserveUsd: 1_000_000 },
    epsPct: EPS,
    bandLevel: 0.9,
    band: { impact: round(qAll, 4) as [number, number], n: calib.length, ...(Object.keys(bySize).length ? { bySize } : {}) },
    trainTokens: tokensOf(train),
    calTokens: tokensOf(calib),
    selection: { criterion: "grouped 5-fold CV on train tokens: mean over $100/$1k/$10k/$100k of the median |log ratio|", chosen: cfgName(c), huberDelta: c.huberDelta, cv: Number(bestCv.toFixed(4)), baselinesOnTrain: { singlePool: Number(cvSingle.toFixed(4)), tokenWide: Number(cvTokenWide.toFixed(4)) } },
  };
  const v3 = (o: Obs) => {
    const p = relImpactPct(learnedImpactPct(o.sizeUsd, o.f, ldc, cal, o.side) / 100, learnedImpactPct(o.refUsd, o.f, ldc, cal, o.side) / 100);
    return { pred: p, band: bandAround(p, ldc.band.bySize?.[depthSizeBucket(o.sizeUsd)]?.impact ?? ldc.band.impact) };
  };
  const calCoverage = evalRows(calib.map((o) => ({ meas: o.measPct, ...v3(o) }))).bandCoverage;

  if (args.test !== "1") {
    console.log("\n--test=1 not given: test tokens not evaluated (nothing written).");
    return;
  }
  // Held-out (test tokens; evaluated once with the chosen model).
  const heldOut = heldOutTable(test, calib, ldc);
  console.log("\nHeld-out (test tokens): median |err| pp / median |log ratio| / median log ratio (jup/pred) / within 2x / 90% band coverage");
  const cell = (e: ReturnType<typeof evalRows>) =>
    e.n ? `${fmt(e.medAbsErrPp)} / ${fmt(e.medAbsLogRatio, 2)} / ${fmt(e.medLogRatio, 2)} / ${fmt(e.within2x, 2)} / ${fmt(e.bandCoverage, 2)}` : "n/a";
  for (const h of heldOut)
    console.log(`${h.group.padEnd(30)} n=${String(h.n).padStart(4)} tok=${String(h.tokens).padStart(3)} jup ${fmt(h.medianJupiterPct)} | single ${cell(h.singlePool)} | token-wide ${cell(h.tokenWide)} | v3 ${cell(h.learnedDepth)} | gated ${cell(h.gated)}`);
  console.log(`calibration-token coverage of the v3 band: ${fmt(calCoverage)}`);

  // Effective depth multiples (D_eff / R_deep at $10k buy) by class, all tokens.
  const toks = [...new Map(all.map((o) => [o.mint, o])).values()];
  const mult = (o: Obs) => learnedDepthCost(10_000, o.f, ldc, cal, "buy").depthMultiple;
  const depthMultiples = {
    liquid: { tokens: toks.filter(isLiquid).length, median: median(toks.filter(isLiquid).map(mult)), p10: quantile(toks.filter(isLiquid).map(mult), 0.1), p90: quantile(toks.filter(isLiquid).map(mult), 0.9) },
    longTail: { tokens: toks.filter((o) => !isLiquid(o)).length, median: median(toks.filter((o) => !isLiquid(o)).map(mult)), p10: quantile(toks.filter((o) => !isLiquid(o)).map(mult), 0.1), p90: quantile(toks.filter((o) => !isLiquid(o)).map(mult), 0.9) },
  };
  console.log(`D_eff / R_deep at $10k: ${JSON.stringify(depthMultiples)}`);

  // Reference tokens: BONK and SOL (quoted from USDC) at $1k / $10k buys, every source.
  const refs: Array<[string, string]> = [["BONK", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"], ["SOL", SOL]];
  const reference = refs.flatMap(([sym, mint]) =>
    all
      .filter((o) => o.mint === mint && o.side === "buy" && (o.sizeUsd === 1000 || o.sizeUsd === 10_000))
      .map((o) => ({ symbol: sym, split: o.split, source: o.source, sizeUsd: o.sizeUsd, jupiterPct: o.measPct, singlePoolPct: o.singlePct, tokenWidePct: o.tokenWidePct, learnedDepthPct: v3(o).pred, band: v3(o).band, depthMultiple: learnedDepthCost(o.sizeUsd, o.f, ldc, cal, "buy").depthMultiple })),
  );
  for (const r of reference) console.log(`${r.symbol} ${r.source} ${r.split} $${r.sizeUsd}: jup ${fmt(r.jupiterPct)} single ${fmt(r.singlePoolPct)} token-wide ${fmt(r.tokenWidePct)} v3 ${fmt(r.learnedDepthPct)} [${fmt(r.band[0])}, ${fmt(r.band[1])}] D/R ${fmt(r.depthMultiple, 2)}`);

  const summary = {
    generatedAt: new Date().toISOString(),
    date: "2026-12-07",
    source: "Jupiter lite-api /swap/v1/quote best route (quotes only) vs CoinGecko onchain token -> pools lists",
    method: {
      labels: "Jupiter best-route impact vs a small best-route quote ($1 buy / sell in the token runs; the smallest best-route buy, $10 or $100, in the pool benchmark)",
      split: "by token mint hash (the token benchmark's tokenSplit): ~50% train, ~20% calibration (split-conformal band), ~30% test",
      model: "deepest venue's calibrated curve on an effective depth: ln(D_eff / R_deep) = c + w . z(features) + beta ln(S / R_deep)",
      selection: "grouped 5-fold CV on train tokens",
      singlePool: "calibratedCost on the deepest venue (family curve with turnover term; no Jupiter probe)",
      tokenWide: "the shipped token-wide model (token-impact-calibration.ts)",
      liquid: "total venue reserve >= $1M",
      sizesUsd: SIZES,
    },
    counts: {
      observations: all.length,
      tokens: tokensOf(all),
      bySplit: { train: train.length, cal: calib.length, test: test.length },
      tokensBySplit: { train: tokensOf(train), cal: tokensOf(calib), test: tokensOf(test) },
      bySource: Object.fromEntries(SOURCES.map((s) => [s, { observations: all.filter((o) => o.source === s).length, tokens: tokensOf(all.filter((o) => o.source === s)) }])),
      liquidTokens: toks.filter(isLiquid).length,
      excludedTokens: { pathological: excluded.pathological.size, noVenue: excluded.noVenue.size, noRoute: excluded.noRoute.size },
      newJupiterRequests: (requests["depth-run"] ?? 0) + (requests["depth-run-2"] ?? 0),
      missingFeatureTokens: missing,
    },
    selection: { configs: cvRows, chosen: ldc.selection, outOfFoldOnTrain: oofBreakdown },
    calibration: ldc,
    calibrationSplitCoverage: calCoverage,
    depthMultiplesAt10k: depthMultiples,
    heldOut,
    reference,
    tokens: [...new Set(all.map((o) => o.mint))].map((m) => ({
      mint: m,
      split: tokenSplit(m),
      sources: [...new Set(all.filter((o) => o.mint === m).map((o) => o.source))],
      sizesUsd: [...new Set(all.filter((o) => o.mint === m).map((o) => o.sizeUsd))].sort((a, b) => a - b),
    })),
  };
  const out = path.join(process.cwd(), "data", "benchmarks", "jupiter-depth-2026-12-07.json");
  await writeFile(out, JSON.stringify(summary, null, 2) + "\n");
  console.log(`\nwrote ${out}`);
  if (args["write-calibration"]) {
    const file = path.join(process.cwd(), "src", "lib", "core", "learned-depth-calibration.ts");
    await writeFile(
      file,
      `// GENERATED by scripts/jupiter-depth-benchmark.ts --phase=analyze --write-calibration=1 (2026-12-07): coefficients fitted on the\n` +
        `// train tokens, split-conformal band on the calibration tokens, test tokens never used. Do not edit by hand.\n` +
        `// See docs/METHODOLOGY.md, "Learned depth (impact model v3)".\n` +
        `import type { LearnedDepthCalibration } from "./learned-depth";\n\n` +
        `export const LEARNED_DEPTH_CALIBRATION: LearnedDepthCalibration = ${JSON.stringify(ldc, null, 2)};\n`,
    );
    console.log(`wrote ${file}`);
  }
}

/**
 * --phase=heldout-clean: the held-out table again, with the SHIPPED calibration (no refit, no request: the scratch runs and
 * CoinGecko cache of the 2026-12-07 run), (1) on all test tokens (must reproduce the committed table), (2) on the clean test
 * tokens only (no pool of the token's pool list in any model's fit / calibration set, data/benchmarks/fitcal-pools.json) and
 * (3) on the in-sample rest. Adds heldOutClean / heldOutInSample to data/benchmarks/jupiter-depth-2026-12-07.json.
 */
async function heldOutClean() {
  const { all } = await loadObservations();
  const test = all.filter((o) => o.split === "test");
  const calib = all.filter((o) => o.split === "cal");
  const file = path.join(process.cwd(), "data", "benchmarks", "jupiter-depth-2026-12-07.json");
  const summary = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown> & { heldOut: unknown[] };
  const before = heldOutTable(test, calib, LEARNED_DEPTH_CALIBRATION);
  if (JSON.stringify(before) !== JSON.stringify(summary.heldOut)) throw new Error("the shipped calibration does not reproduce the committed held-out table");
  const fitcal = JSON.parse(await readFile(path.join(process.cwd(), "data", "benchmarks", "fitcal-pools.json"), "utf8")) as FitCalPools;
  const idx = fitCalIndex(fitcal);
  const cleanOf = new Map<string, boolean>();
  for (const m of new Set(test.map((o) => o.mint))) {
    const pools = await cachedPoolAddresses([path.join(SCRATCH, "cg-cache")], m);
    if (!pools.length) throw new Error(`no cached pool list for ${m}`);
    cleanOf.set(m, contamination(pools, idx).clean);
  }
  const clean = test.filter((o) => cleanOf.get(o.mint));
  const inSample = test.filter((o) => !cleanOf.get(o.mint));
  const tokensOf = (os: Obs[]) => new Set(os.map((o) => o.mint)).size;
  const filter = `clean = test tokens none of whose CoinGecko pools (2026-12-07 lists) is in a shipped model's fit / calibration set (${fitcal.version}); shipped calibration, no refit`;
  const next = {
    ...summary,
    heldOutClean: { filter, tokens: tokensOf(clean), observations: clean.length, table: heldOutTable(clean, calib, LEARNED_DEPTH_CALIBRATION) },
    heldOutInSample: { filter: "the other test tokens (a pool in a fit / calibration set): in-sample control", tokens: tokensOf(inSample), observations: inSample.length, table: heldOutTable(inSample, calib, LEARNED_DEPTH_CALIBRATION) },
  };
  await writeFile(file, JSON.stringify(next, null, 2) + "\n");
  console.log(`held-out reproduced; clean ${tokensOf(clean)} tokens / ${clean.length} quotes, in-sample ${tokensOf(inSample)} / ${inSample.length}`);
  const cell = (e: ReturnType<typeof evalRows>) => (e.n ? `${fmt(e.medAbsErrPp)} / ${fmt(e.medAbsLogRatio, 2)} / ${fmt(e.within2x, 2)} / ${fmt(e.bandCoverage, 2)}` : "n/a");
  for (const [name, t] of [["all", before], ["clean", next.heldOutClean.table], ["in-sample", next.heldOutInSample.table]] as const)
    for (const h of t) console.log(`${name.padEnd(9)} ${h.group.padEnd(30)} n=${String(h.n).padStart(4)} tok=${String(h.tokens).padStart(3)} jup ${fmt(h.medianJupiterPct)} | ${cell(h.singlePool)} | ${cell(h.tokenWide)} | ${cell(h.learnedDepth)} | ${cell(h.gated)}`);
}

async function main() {
  await mkdir(SCRATCH, { recursive: true });
  if (PHASE === "tokens") await tokensPhase();
  else if (PHASE === "collect") await collect();
  else if (PHASE === "analyze") await analyze();
  else if (PHASE === "heldout-clean") await heldOutClean();
  else throw new Error(`unknown phase ${PHASE}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
