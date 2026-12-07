/**
 * Cost model vs Jupiter: live benchmark of the swap-cost model against executable Jupiter quotes.
 *
 *   NODE_USE_ENV_PROXY=1 npx tsx scripts/jupiter-benchmark.ts [--phase=collect|analyze|all] [--scratch=/tmp/jup]
 *        [--max-requests=1450] [--date=YYYY-MM-DD] [--topup] [--write-calibration] [--final]
 *   Run 2 (2026-12-07, hours after run 1) and the merged analysis that ships the calibration:
 *     ... --phase=collect --scratch=/tmp/jup2 --prev=/tmp/jup/runs.json --run=2 --max-requests=1800 \
 *         --sizes=10,100,1000,10000,100000,1000000 --best-sizes=100,10000,1000000
 *     ... --phase=collect --scratch=/tmp/jup2/requote --requote-from=/tmp/jup/runs.json --requote-n=30 --sizes=1000,10000 --best-sizes=none
 *     ... --phase=analyze --scratch=/tmp/jup2 --runs=/tmp/jup/runs.json,/tmp/jup2/runs.json --requote=/tmp/jup2/requote/runs.json \
 *         --run2-requests=1620 --requote-requests=160 --final=1 --write-calibration=1   (writes data/benchmarks/jupiter-<date>-run2.json)
 *
 * collect: samples live Solana pools from CoinGecko onchain (megafilter, by DEX x reserve bucket), then asks Jupiter
 *   (lite-api, quotes only, ~1 req/s) for:
 *     - a $1 "tiny" buy and the matching sell on the pool itself (onlyDirectRoutes + dexes=<the pool's DEX>; the route's
 *       ammKey must equal the pool address, else the pool is dropped): the fee-free mid and a fee estimate,
 *     - buys of $10 / $100 / $1k / $10k / $100k (sizes above 50% of the reserve are skipped) on the pool itself
 *       ("direct", the single-pool ground truth) and via Jupiter's best route ("best"),
 *     - sells of the same USD sizes (>= $100) on the pool itself.
 *   Raw quotes and the per-point rows stay in the scratch folder (never committed: they carry CoinGecko reserves).
 * analyze: splits pools 70/30 by a hash of the address (train / test), fits the calibrated model on train only
 *   (src/lib/core/impact.ts: fitImpactModel), and reports held-out metrics for the old constant-product model and the
 *   calibrated one. Writes data/benchmarks/jupiter-<date>.json (aggregates + pool address / DEX / sizes only).
 *   --write-calibration also writes src/lib/core/impact-calibration.ts (the fitted constants the app uses).
 *
 * Measures (per point, valued at the pool's fee-free mid m = sqrt(buyRate / sellRate) from the $1 quotes):
 *   all-in cost  = 1 - (output value at mid) / (input value)              (fee + impact; what the trader loses)
 *   impact       = 1 - (output per input) / (output per input at $1)      (beyond the $1 quote: the fee cancels)
 *   fee estimate = 1 - sqrt(buyRate * sellRate)                           (one-way, from the $1 round trip)
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CoinGeckoClient, indexIncluded, mapPool } from "../src/lib/coingecko";
import type { IncludedResource, JsonApiPool } from "../src/lib/coingecko/api";
import {
  DEFAULT_FEE_PCT,
  JUPITER_DEX_LABELS,
  PATHOLOGICAL_FEE_PCT,
  PUMP_CURVE_DEFAULT,
  calibratedCost,
  calibratedRoundTripCost,
  dexFamily,
  DEPTH_CHECK_RULE,
  depthCheck,
  hash32,
  pickAnchor,
  pumpCurveImpact,
  roundTripCost,
  immediateRoundTripCost,
  errStats,
  quantile,
  evaluateImpactModel,
  fitImpactModel,
  isTrainPool,
  swapCost,
  type BenchPoint,
  type ImpactCalibration,
} from "../src/lib/core";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const PHASE = args.phase ?? "all";
const SCRATCH = args.scratch ?? "/tmp/jup";
const MAX_REQUESTS = Number(args["max-requests"] ?? 1450);
const DATE = args.date ?? new Date().toISOString().slice(0, 10);
const ROOT = process.cwd();
const JUP = "https://lite-api.jup.ag";
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MAJORS = new Set([SOL, USDC, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
/** Run 1 (2026-12-07 morning): $10-$100k, best route at every buy size. Run 2: up to $1M, best route at $100 / $10k / $1M. */
const SIZES = (args.sizes ?? "10,100,1000,10000,100000").split(",").map(Number);
const BEST_SIZES = args["best-sizes"] ? new Set(args["best-sizes"].split(",").map(Number)) : null;
const RUN = Number(args.run ?? 1);
const TINY_USD = 1;

const CG_TO_JUP = JUPITER_DEX_LABELS;
const RESERVE_BUCKETS: Array<[number, number]> = [
  [1e4, 5e4],
  [5e4, 2.5e5],
  [2.5e5, 1e6],
  [1e6, 5e6],
  [5e6, 5e7],
];
const PER_CELL = 3;

interface Quote {
  inAmount: string;
  outAmount: string;
  priceImpactPct: string;
  routePlan?: Array<{ percent: number; swapInfo: { ammKey: string; label: string } }>;
}
/** CoinGecko pool attributes kept for the pathological-pool detector (the fields the live card also sees). */
export interface CgFields {
  tokenPriceUsd: number | null;
  fdvUsd: number | null;
  mcapUsd: number | null;
  createdAt: string | null;
  buys24: number | null;
  sells24: number | null;
  buyers24: number | null;
  sellers24: number | null;
  vol1h: number | null;
  chg24: number | null;
  chg1h: number | null;
  tokenIsBase: boolean;
}
interface SampledPool {
  run?: number;
  cg?: CgFields;
  address: string;
  cgDex: string;
  reserveUsd: number;
  volume24hUsd: number;
  token: { mint: string; decimals: number; symbol: string };
  quote: { mint: string; decimals: number; symbol: string };
}
interface RawQuote {
  ok: boolean;
  error?: string;
  inAmount?: number;
  outAmount?: number;
  jupImpactPct?: number;
  labels?: string[];
  ammKeys?: string[];
  hops?: number;
}
interface PoolRun {
  pool: SampledPool;
  /** buy-only: the pool quotes buys but Jupiter has no sell route on it (pump.fun bonding curves); impact only, no mid. */
  status: "ok" | "buy-only" | "not-routed" | "other-pool" | "error";
  label?: string;
  inputUsd?: number;
  tinyBuy?: RawQuote;
  tinySell?: RawQuote;
  points: Array<{ side: "buy" | "sell"; sizeUsd: number; route: "direct" | "best"; q: RawQuote; amountIn: number }>;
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
      status = 0;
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

async function quote(inMint: string, outMint: string, amount: number, direct: { dexes: string } | null): Promise<RawQuote> {
  const u = new URL(`${JUP}/swap/v1/quote`);
  u.searchParams.set("inputMint", inMint);
  u.searchParams.set("outputMint", outMint);
  u.searchParams.set("amount", String(Math.max(1, Math.floor(amount))));
  u.searchParams.set("slippageBps", "50");
  if (direct) {
    u.searchParams.set("onlyDirectRoutes", "true");
    u.searchParams.set("dexes", direct.dexes);
  }
  const { status, body } = await jupGet(u.toString());
  const q = body as Quote & { error?: string };
  if (status !== 200 || !q?.outAmount) return { ok: false, error: `${status} ${String(q?.error ?? "").slice(0, 120)}` };
  return {
    ok: true,
    inAmount: Number(q.inAmount),
    outAmount: Number(q.outAmount),
    jupImpactPct: Number(q.priceImpactPct) * 100,
    labels: (q.routePlan ?? []).map((r) => r.swapInfo.label),
    ammKeys: (q.routePlan ?? []).map((r) => r.swapInfo.ammKey),
    hops: q.routePlan?.length ?? 0,
  };
}

const onPool = (q: RawQuote, pool: string) => q.ok && q.ammKeys?.length === 1 && q.ammKeys[0] === pool;

/**
 * Pools to sample: per (DEX, reserve bucket) the first, middle and last eligible pool by 24h volume. With `topup`, instead
 * up to TOPUP_PER_CELL[dex] further eligible pools (evenly spaced, not sampled before) for the DEXes in TOPUP_PER_CELL.
 */
const TOPUP_PER_CELL: Record<string, number> = { meteora: 5, "meteora-damm-v2": 3, orca: 2, "raydium-clmm": 2, pumpswap: 1 };
async function samplePools(topup?: Set<string>): Promise<SampledPool[]> {
  const cg = new CoinGeckoClient({ cacheDir: path.join(SCRATCH, "cg-cache"), cacheTtlSec: 7 * 86_400 });
  const out: SampledPool[] = [];
  for (const dex of Object.keys(CG_TO_JUP)) {
    if (topup && !TOPUP_PER_CELL[dex]) continue;
    for (const [lo, hi] of RESERVE_BUCKETS) {
      let resp: { data: JsonApiPool[]; included?: IncludedResource[] };
      try {
        resp = await cg.megafilter({
          networks: "solana",
          dexes: dex,
          reserve_in_usd_min: lo,
          reserve_in_usd_max: hi,
          h24_volume_usd_min: 1000,
          sort: "h24_volume_usd_desc",
          include: "base_token,quote_token,dex",
        } as never);
      } catch (e) {
        console.warn(`megafilter ${dex} ${lo}-${hi}: ${String(e).slice(0, 120)}`);
        continue;
      }
      const inc = indexIncluded(resp.included);
      const cands: SampledPool[] = [];
      const seenTokens = new Set<string>();
      for (const raw of resp.data ?? []) {
        const p = mapPool(raw, "solana", inc);
        const baseMajor = MAJORS.has(p.baseToken.address);
        const quoteMajor = MAJORS.has(p.quoteToken.address);
        if (baseMajor === quoteMajor) continue; // need exactly one SOL / USDC / USDT side
        const tok = baseMajor ? p.quoteToken : p.baseToken;
        const q = baseMajor ? p.baseToken : p.quoteToken;
        if (q.address !== SOL && q.address !== USDC) continue;
        if (seenTokens.has(tok.address)) continue;
        const dec = (addr: string) => {
          for (const r of resp.included ?? []) if (r.type === "token" && (r.attributes as { address?: string }).address === addr) return (r.attributes as { decimals?: number }).decimals;
          return undefined;
        };
        const td = dec(tok.address);
        const qd = q.address === SOL ? 9 : 6;
        if (td === undefined) continue;
        seenTokens.add(tok.address);
        cands.push({
          address: p.address,
          cgDex: dex,
          reserveUsd: p.reserveUsd,
          volume24hUsd: p.volume24hUsd,
          token: { mint: tok.address, decimals: td, symbol: tok.symbol },
          quote: { mint: q.address, decimals: qd, symbol: q.address === SOL ? "SOL" : "USDC" },
        });
      }
      // Spread across the volume ranking: first, middle and last eligible pool.
      const idx = [...new Set([0, Math.floor(cands.length / 2), cands.length - 1])].filter((i) => i >= 0 && i < cands.length);
      let picked = idx.slice(0, PER_CELL).map((i) => cands[i]);
      if (topup) {
        const rest = cands.filter((c) => !topup.has(c.address));
        const k = Math.min(TOPUP_PER_CELL[dex], rest.length);
        picked = Array.from({ length: k }, (_, i) => rest[Math.floor((i * rest.length) / k)]);
      }
      console.log(`${dex} $${lo}-${hi}: ${resp.data?.length ?? 0} pools, ${cands.length} eligible, picked ${picked.length}`);
      out.push(...picked);
    }
  }
  return out;
}

/**
 * Run 2 sampler: more pools for the thin families (DLMM, DAMM v2, pump.fun bonding curves), more of the rest, and DEXes the
 * first run did not cover. Per (DEX, reserve bucket) up to `pick` eligible pools evenly spaced over the 24h-volume ranking
 * of up to `pages` megafilter pages, never a pool of an earlier run (`exclude`).
 */
const RUN2_PLAN: Record<string, { pick: number; pages: number; volMin?: number; buckets?: Array<[number, number]> }> = {
  meteora: { pick: 16, pages: 3 },
  "meteora-dlmm-pro": { pick: 3, pages: 1, volMin: 200 },
  "meteora-damm-v2": { pick: 15, pages: 3, volMin: 200 },
  "pump-fun": { pick: 8, pages: 2, volMin: 200, buckets: [[2e3, 1e4], [1e4, 5e4], [5e4, 2.5e5]] },
  pumpswap: { pick: 3, pages: 1 },
  raydium: { pick: 3, pages: 2 },
  "raydium-clmm": { pick: 2, pages: 2 },
  orca: { pick: 2, pages: 2 },
  "pancakeswap-v3-solana": { pick: 2, pages: 1, volMin: 200 },
  byreal: { pick: 2, pages: 1, volMin: 200 },
  fluxbeam: { pick: 2, pages: 1, volMin: 100 },
  "saros-dlmm": { pick: 2, pages: 1, volMin: 100 },
  "raydium-launchlab": { pick: 2, pages: 1, volMin: 200, buckets: [[2e3, 1e4], [1e4, 5e4], [5e4, 2.5e5]] },
  "meteora-dbc": { pick: 2, pages: 1, volMin: 200, buckets: [[2e3, 1e4], [1e4, 5e4], [5e4, 2.5e5]] },
};

const num = (x: unknown): number | null => {
  const n = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(n) ? n : null;
};

/** The detector's CoinGecko fields from a raw megafilter / pool attribute object. */
export function cgFieldsOf(a: Record<string, unknown>, tokenIsBase: boolean): CgFields {
  const tx = (a.transactions as Record<string, Record<string, number>> | undefined)?.h24 ?? {};
  const vol = (a.volume_usd as Record<string, string> | undefined) ?? {};
  const chg = (a.price_change_percentage as Record<string, string> | undefined) ?? {};
  return {
    tokenPriceUsd: num(tokenIsBase ? a.base_token_price_usd : a.quote_token_price_usd),
    fdvUsd: num(a.fdv_usd),
    mcapUsd: num(a.market_cap_usd),
    createdAt: typeof a.pool_created_at === "string" ? a.pool_created_at : null,
    buys24: num(tx.buys),
    sells24: num(tx.sells),
    buyers24: num(tx.buyers),
    sellers24: num(tx.sellers),
    vol1h: num(vol.h1),
    chg24: num(chg.h24),
    chg1h: num(chg.h1),
    tokenIsBase,
  };
}

async function samplePoolsRun2(exclude: Set<string>): Promise<SampledPool[]> {
  const cg = new CoinGeckoClient({ cacheDir: path.join(SCRATCH, "cg-cache"), cacheTtlSec: 7 * 86_400 });
  const out: SampledPool[] = [];
  const seenTokens = new Set<string>();
  for (const [dex, plan] of Object.entries(RUN2_PLAN)) {
    for (const [lo, hi] of plan.buckets ?? RESERVE_BUCKETS) {
      let resp: { pools: JsonApiPool[]; included: IncludedResource[] };
      try {
        resp = await cg.megafilterAll(
          { networks: "solana", dexes: dex, reserve_in_usd_min: lo, reserve_in_usd_max: hi, h24_volume_usd_min: plan.volMin ?? 1000, sort: "h24_volume_usd_desc", include: "base_token,quote_token,dex" } as never,
          { maxPages: plan.pages },
        );
      } catch (e) {
        console.warn(`megafilter ${dex} ${lo}-${hi}: ${String(e).slice(0, 120)}`);
        continue;
      }
      const inc = indexIncluded(resp.included);
      const cands: SampledPool[] = [];
      for (const raw of resp.pools) {
        const p = mapPool(raw, "solana", inc);
        if (exclude.has(p.address)) continue;
        const baseMajor = MAJORS.has(p.baseToken.address);
        const quoteMajor = MAJORS.has(p.quoteToken.address);
        if (baseMajor === quoteMajor) continue;
        const tok = baseMajor ? p.quoteToken : p.baseToken;
        const q = baseMajor ? p.baseToken : p.quoteToken;
        if (q.address !== SOL && q.address !== USDC) continue;
        if (seenTokens.has(tok.address)) continue;
        const td = (resp.included.find((r) => r.type === "token" && (r.attributes as { address?: string }).address === tok.address)?.attributes as { decimals?: number } | undefined)?.decimals;
        if (td === undefined) continue;
        cands.push({
          run: RUN,
          cg: cgFieldsOf(raw.attributes as unknown as Record<string, unknown>, !baseMajor),
          address: p.address,
          cgDex: dex,
          reserveUsd: p.reserveUsd,
          volume24hUsd: p.volume24hUsd,
          token: { mint: tok.address, decimals: td, symbol: tok.symbol },
          quote: { mint: q.address, decimals: q.address === SOL ? 9 : 6, symbol: q.address === SOL ? "SOL" : "USDC" },
        });
      }
      const k = Math.min(plan.pick, cands.length);
      const picked = Array.from({ length: k }, (_, i) => cands[Math.floor((i * cands.length) / k)]);
      for (const c of picked) seenTokens.add(c.token.mint);
      console.log(`${dex} $${lo}-${hi}: ${resp.pools.length} pools, ${cands.length} eligible, picked ${picked.length}`);
      out.push(...picked);
    }
  }
  return out;
}

async function solUsd(): Promise<number> {
  const { body } = await jupGet(`${JUP}/price/v3?ids=${SOL}&_d=${DATE}`);
  const p = (body as Record<string, { usdPrice?: number }>)?.[SOL]?.usdPrice;
  if (typeof p !== "number") throw new Error("no SOL price");
  return p;
}

async function runPool(pool: SampledPool, solPx: number): Promise<PoolRun> {
  const run: PoolRun = { pool, status: "ok", points: [] };
  const inUsd = pool.quote.mint === SOL ? solPx : 1; // USD per whole input unit
  run.inputUsd = inUsd;
  const units = (usd: number) => (usd / inUsd) * 10 ** pool.quote.decimals;
  const direct = { dexes: CG_TO_JUP[pool.cgDex] };
  const tb = await quote(pool.quote.mint, pool.token.mint, units(TINY_USD), direct);
  run.tinyBuy = tb;
  if (!tb.ok) return { ...run, status: "not-routed" };
  if (!onPool(tb, pool.address)) return { ...run, status: "other-pool" };
  run.label = tb.labels![0];
  const ts = await quote(pool.token.mint, pool.quote.mint, tb.outAmount!, direct);
  run.tinySell = ts;
  const buyOnly = !onPool(ts, pool.address);
  // pump.fun bonding curves: Jupiter quotes buys on the curve but (on lite-api) no sells; keep them for impact only.
  if (buyOnly && dexFamily(run.label) !== "bonding") return { ...run, status: "other-pool" };
  if (buyOnly) run.status = "buy-only";
  // Token units per USD at the fee-free mid (geometric mean of the $1 buy and sell rates).
  const buyRate = tb.outAmount! / TINY_USD; // token units per USD
  const sellRate = buyOnly ? NaN : ts.outAmount! / units(1) / ts.inAmount!; // USD per token unit
  const tokPerUsdMid = Math.sqrt(buyRate / sellRate);
  for (const s of SIZES) {
    if (s > 0.5 * pool.reserveUsd && dexFamily(run.label) !== "bonding") continue;
    if (dexFamily(run.label) === "bonding" && s > 2 * pool.reserveUsd) continue;
    const amt = units(s);
    const dq = await quote(pool.quote.mint, pool.token.mint, amt, direct);
    run.points.push({ side: "buy", sizeUsd: s, route: "direct", q: dq, amountIn: amt });
    if (!BEST_SIZES || BEST_SIZES.has(s)) run.points.push({ side: "buy", sizeUsd: s, route: "best", q: await quote(pool.quote.mint, pool.token.mint, amt, null), amountIn: amt });
    if (s >= 100 && !buyOnly) {
      const tAmt = s * tokPerUsdMid;
      run.points.push({ side: "sell", sizeUsd: s, route: "direct", q: await quote(pool.token.mint, pool.quote.mint, tAmt, direct), amountIn: tAmt });
    }
  }
  return run;
}

/** Turns raw runs into benchmark points (measured costs, %). */
function toPoints(runs: PoolRun[]): BenchPoint[] {
  const pts: BenchPoint[] = [];
  for (const r of runs) {
    const buyOnly = r.status === "buy-only";
    if ((r.status !== "ok" && !buyOnly) || !r.tinyBuy?.ok || (!buyOnly && !r.tinySell?.ok)) continue;
    const p = r.pool;
    const unitsPerUsd = 10 ** p.quote.decimals / r.inputUsd!;
    const buyRate = r.tinyBuy.outAmount! / (r.tinyBuy.inAmount! / unitsPerUsd); // tokens per USD
    // Buy-only pools: no sell quote, so no mid and no fee estimate (NaN): impact only.
    const sellRate = buyOnly ? NaN : r.tinySell!.outAmount! / unitsPerUsd / r.tinySell!.inAmount!; // USD per token
    const mid = Math.sqrt(buyRate / sellRate); // tokens per USD
    const feeEstPct = (1 - Math.sqrt(buyRate * sellRate)) * 100;
    for (const x of r.points) {
      if (!x.q.ok) continue;
      if (x.route === "direct" && !onPool(x.q, p.address)) continue;
      let allInPct: number;
      let impactPct: number;
      if (x.side === "buy") {
        const usdIn = x.q.inAmount! / unitsPerUsd;
        const rate = x.q.outAmount! / usdIn;
        allInPct = (1 - rate / mid) * 100;
        impactPct = (1 - rate / buyRate) * 100;
      } else {
        const usdOut = x.q.outAmount! / unitsPerUsd;
        const usdInMid = x.q.inAmount! / mid;
        allInPct = (1 - usdOut / usdInMid) * 100;
        impactPct = (1 - usdOut / x.q.inAmount! / sellRate) * 100;
      }
      pts.push({
        pool: p.address,
        dex: p.cgDex,
        label: r.label!,
        family: dexFamily(r.label!),
        reserveUsd: p.reserveUsd,
        sizeUsd: x.sizeUsd,
        side: x.side,
        route: x.route,
        allInPct,
        impactPct,
        feeEstPct,
        jupImpactPct: x.q.jupImpactPct ?? NaN,
        hops: x.q.hops ?? 0,
        ...(p.cg?.tokenPriceUsd ? { tokenPriceUsd: p.cg.tokenPriceUsd } : {}),
        volume24hUsd: p.volume24hUsd,
        run: p.run ?? 1,
      });
    }
  }
  return pts;
}

async function collect() {
  await mkdir(path.join(SCRATCH, "jup-cache"), { recursive: true });
  let runs: PoolRun[] = [];
  let pools: SampledPool[];
  let solPx: number;
  if (args["requote-from"]) {
    // Stability: re-quote a fixed hash-chosen subset of an earlier run's quoted pools hours later (same pools, same sizes).
    const prev = JSON.parse(await readFile(args["requote-from"], "utf8")) as { runs: PoolRun[] };
    const n = Number(args["requote-n"] ?? 30);
    pools = prev.runs
      .filter((r) => r.status === "ok")
      .map((r) => r.pool)
      .sort((a, b) => hash32(`rq:${a.address}`) - hash32(`rq:${b.address}`))
      .slice(0, n);
    solPx = await solUsd();
  } else if (args.prev) {
    // Run 2: new pools only (never one of the earlier run), its own scratch folder and SOL price.
    const prev = JSON.parse(await readFile(args.prev, "utf8")) as { runs: PoolRun[] };
    let existing: PoolRun[] = [];
    try {
      existing = (JSON.parse(await readFile(path.join(SCRATCH, "runs.json"), "utf8")) as { runs: PoolRun[] }).runs;
    } catch {
      /* fresh */
    }
    pools = await samplePoolsRun2(new Set(prev.runs.map((r) => r.pool.address)));
    const done = new Set(existing.map((r) => r.pool.address));
    runs = existing;
    pools = pools.filter((p) => !done.has(p.address));
    solPx = await solUsd();
  } else if (args.topup) {
    // Second pass: more pools for the DEX families with few matches, appended to the first pass.
    const prev = JSON.parse(await readFile(path.join(SCRATCH, "runs.json"), "utf8")) as { runs: PoolRun[]; solUsd: number };
    runs = prev.runs;
    solPx = prev.solUsd;
    pools = await samplePools(new Set(runs.map((r) => r.pool.address)));
  } else {
    pools = await samplePools();
    solPx = await solUsd();
  }
  await writeFile(path.join(SCRATCH, args.topup ? "pools-topup.json" : `pools-run${RUN}.json`), JSON.stringify(pools, null, 1));
  if (args["sample-only"]) {
    const c: Record<string, number> = {};
    for (const p of pools) c[p.cgDex] = (c[p.cgDex] ?? 0) + 1;
    console.log(c);
    return;
  }
  console.log(`sampled ${pools.length} pools`);
  for (const [i, p] of pools.entries()) {
    try {
      const r = await runPool(p, solPx);
      runs.push(r);
      console.log(`[${i + 1}/${pools.length}] ${p.cgDex} ${r.label ?? "-"} $${Math.round(p.reserveUsd)} ${r.status} points=${r.points.length} req=${requests}`);
    } catch (e) {
      console.warn(`pool ${p.address}: ${String(e).slice(0, 160)}`);
      runs.push({ pool: p, status: "error", points: [] });
      if (String(e).includes("request cap")) break;
    }
    await writeFile(path.join(SCRATCH, "runs.json"), JSON.stringify({ solUsd: solPx, date: DATE, runs }));
  }
  console.log(`Jupiter requests this run: ${requests}`);
}

const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");

async function analyze() {
  const { runs, solUsd: solPx } = JSON.parse(await readFile(path.join(SCRATCH, "runs.json"), "utf8")) as { runs: PoolRun[]; solUsd: number };
  const allPoints = toPoints(runs);
  await writeFile(path.join(SCRATCH, "points.json"), JSON.stringify(allPoints));
  // Pools whose $1 round trip on the pool loses > 2 x PATHOLOGICAL_FEE_PCT: CoinGecko's reserve is not tradable depth there
  // (one side nearly empty / mispriced) or the token charges a transfer fee. Reported separately, not in the metrics.
  const patho = new Set(allPoints.filter((p) => p.feeEstPct > PATHOLOGICAL_FEE_PCT).map((p) => p.pool));
  const points = allPoints.filter((p) => !patho.has(p.pool));
  const pathological = [...patho].map((pool) => {
    const pp = allPoints.filter((p) => p.pool === pool);
    const at = (route: string, side: string) => pp.find((p) => p.route === route && p.side === side && p.sizeUsd === 100)?.allInPct ?? null;
    const p0 = pp[0];
    return {
      pool,
      dex: p0.dex,
      label: p0.label,
      reserveBucket: RESERVE_BUCKETS.find(([lo, hi]) => p0.reserveUsd >= lo && p0.reserveUsd < hi)?.join("-") ?? "other",
      oneDollarRoundTripLossPct: Number((100 - (1 - p0.feeEstPct / 100) ** 2 * 100).toFixed(2)),
      measuredAllInPct100UsdBuyDirect: at("direct", "buy"),
      measuredAllInPct100UsdBuyBest: at("best", "buy"),
      measuredAllInPct100UsdSellDirect: at("direct", "sell"),
      oldModelAllInPct100Usd: Number(swapCost(100, p0.reserveUsd, DEFAULT_FEE_PCT).slippagePct.toFixed(4)),
    };
  });
  const pools = [...new Set(points.map((p) => p.pool))];
  const train = points.filter((p) => isTrainPool(p.pool));
  const test = points.filter((p) => !isTrainPool(p.pool));
  const cal: ImpactCalibration = fitImpactModel(train, { fittedOn: DATE, trainPools: new Set(train.map((p) => p.pool)).size, globalFeePct: DEFAULT_FEE_PCT });
  const oldCost = (size: number, reserve: number) => swapCost(size, reserve, DEFAULT_FEE_PCT);
  const evalTest = evaluateImpactModel(test, cal, oldCost);
  const evalTrain = evaluateImpactModel(train, cal, oldCost);

  const statusCounts: Record<string, number> = {};
  for (const r of runs) statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
  const labelCounts: Record<string, number> = {};
  for (const r of runs) if (r.status === "ok") labelCounts[r.label!] = (labelCounts[r.label!] ?? 0) + 1;

  // Round trip (buy S then sell S on the pool itself), test split: old roundTripCost / backtest swapCost pair vs calibrated.
  const roundTrip = roundTripTable(test, cal);
  // Taker fee by CoinGecko dex: per-pool $1 round-trip estimates (all pools; the fit used train only).
  const feeTable = feeByDexTable(points);

  // Sanity: the old model on a few points (documented default fee).
  const old = swapCost(1000, 1e6, DEFAULT_FEE_PCT);
  const out = {
    generatedAt: new Date().toISOString(),
    date: DATE,
    source: "Jupiter lite-api /swap/v1/quote (quotes only) on live Solana pools sampled from CoinGecko onchain megafilter",
    solUsdAtRun: Number(solPx.toFixed(2)),
    method: {
      split: "pools hashed by address: ~70% train (fit), ~30% test (reported); no tuning on test",
      mid: "fee-free mid = sqrt(buyRate/sellRate) from $1 buy and sell quotes restricted to the pool (onlyDirectRoutes + dexes, ammKey == pool)",
      allIn: "1 - output value at mid / input value (fee + impact)",
      impact: "1 - rate / rate of the $1 quote (beyond the $1 quote; the fee cancels)",
      eps: cal.epsPct,
      oldModel: `constant product on reserveUsd/2, fee ${DEFAULT_FEE_PCT}% (swapCost(1000, 1e6) impact ${fmt(old.priceImpactPct, 4)}%)`,
    },
    counts: {
      poolsSampled: runs.length,
      poolStatus: statusCounts,
      poolsWithPoints: pools.length + patho.size,
      pathologicalPools: patho.size,
      poolsInMetrics: pools.length,
      trainPools: new Set(train.map((p) => p.pool)).size,
      testPools: new Set(test.map((p) => p.pool)).size,
      points: points.length,
      directPoints: points.filter((p) => p.route === "direct").length,
      bestPoints: points.filter((p) => p.route === "best").length,
      jupiterLabels: labelCounts,
    },
    calibration: cal,
    heldOut: evalTest,
    roundTripHeldOut: roundTrip,
    pathologicalPools: pathological,
    takerFeeByDex: feeTable,
    train: evalTrain,
    pools: runs.map((r) => ({
      address: r.pool.address,
      cgDex: r.pool.cgDex,
      jupiterLabel: r.label ?? null,
      status: r.status,
      split: isTrainPool(r.pool.address) ? "train" : "test",
      sizesUsd: [...new Set(r.points.map((x) => x.sizeUsd))],
    })),
  };
  await mkdir(path.join(ROOT, "data/benchmarks"), { recursive: true });
  const outFile = path.join(ROOT, `data/benchmarks/jupiter-${DATE}.json`);
  await writeFile(outFile, JSON.stringify(out, null, 1) + "\n");
  console.log(`wrote ${path.relative(ROOT, outFile)}`);
  console.log(JSON.stringify(out.counts));
  // Development runs look at the train split only (in-sample); the held-out table is printed with --final.
  printTable("TRAIN (in-sample)", evalTrain);
  if (args.final) {
    printTable("HELD-OUT (test)", evalTest);
    console.log("\nround trip (test):");
    for (const r of roundTrip) console.log(JSON.stringify(r));
  }
  console.log("\npathological pools:");
  for (const r of pathological) console.log(JSON.stringify(r));
  console.log("\ntaker fee by dex (all pools):");
  for (const r of feeTable) console.log(JSON.stringify(r));
  if (args["write-calibration"]) {
    const f = path.join(ROOT, "src/lib/core/impact-calibration.ts");
    await writeFile(
      f,
      `// GENERATED by scripts/jupiter-benchmark.ts --write-calibration from the ${DATE} Jupiter benchmark (train split only).\n` +
        `// Do not edit by hand; re-run the benchmark. See docs/METHODOLOGY.md, "Cost model vs Jupiter".\n` +
        `import type { ImpactCalibration } from "./impact";\n\n` +
        `export const IMPACT_CALIBRATION: ImpactCalibration = ${JSON.stringify(cal, null, 2)};\n`,
    );
    console.log(`wrote ${path.relative(ROOT, f)}`);
  }
}

/** Entry + exit cost per (pool, size) with both a direct buy and a direct sell. Old = the backtest's cost model (swapCost on entry and exit, 0.25%). */
function roundTripTable(pts: BenchPoint[], cal: ImpactCalibration) {
  const key = (p: BenchPoint) => `${p.pool}|${p.sizeUsd}`;
  const buys = new Map(pts.filter((p) => p.route === "direct" && p.side === "buy").map((p) => [key(p), p]));
  const rows: Array<{ family: string; meas: number; old: number; neu: number; share: number }> = [];
  for (const s of pts.filter((p) => p.route === "direct" && p.side === "sell")) {
    const b = buys.get(key(s));
    if (!b) continue;
    const meas = (1 - (1 - b.allInPct / 100) * (1 - s.allInPct / 100)) * 100;
    // The backtest's cost structure: entry swapCost(S) and exit swapCost(S) against the mid at the time of each swap
    // (here an unchanged mid, the same sizes Jupiter quoted). Not core roundTripCost, which re-sells into the moved pool.
    const e = swapCost(b.sizeUsd, b.reserveUsd, DEFAULT_FEE_PCT).slippagePct / 100;
    const x = swapCost(s.sizeUsd, s.reserveUsd, DEFAULT_FEE_PCT).slippagePct / 100;
    const old = (1 - (1 - e) * (1 - x)) * 100;
    const cb = calibratedCost(b.sizeUsd, b.reserveUsd, b.dex, cal, { side: "buy", family: b.family });
    const cs = calibratedCost(s.sizeUsd, s.reserveUsd, s.dex, cal, { side: "sell", family: s.family });
    const neu = (1 - (1 - cb.slippagePct / 100) * (1 - cs.slippagePct / 100)) * 100;
    rows.push({ family: b.family, meas, old, neu, share: b.sizeUsd / b.reserveUsd });
  }
  const groups = new Map<string, typeof rows>();
  for (const r of rows) for (const g of ["all", `family:${r.family}`]) groups.set(g, [...(groups.get(g) ?? []), r]);
  return [...groups.entries()].map(([group, rs]) => ({
    group,
    n: rs.length,
    medianMeasuredPct: quantile(rs.map((r) => r.meas), 0.5),
    old: errStats(rs.map((r) => r.old), rs.map((r) => r.meas)),
    new: errStats(rs.map((r) => r.neu), rs.map((r) => r.meas)),
  }));
}

function feeByDexTable(pts: BenchPoint[]) {
  const per = new Map<string, Map<string, number>>();
  for (const p of pts) {
    if (p.route !== "direct") continue;
    const k = `${p.dex}|${p.label}`;
    if (!per.has(k)) per.set(k, new Map());
    per.get(k)!.set(p.pool, p.feeEstPct);
  }
  return [...per.entries()]
    .map(([k, m]) => {
      const v = [...m.values()];
      const [dex, label] = k.split("|");
      return { dex, label, pools: v.length, pathological: v.filter((x) => x > PATHOLOGICAL_FEE_PCT).length, p25: quantile(v, 0.25), median: quantile(v, 0.5), p75: quantile(v, 0.75) };
    })
    .sort((a, b) => a.dex.localeCompare(b.dex) || a.label.localeCompare(b.label));
}

function printTable(title: string, ev: ReturnType<typeof evaluateImpactModel>) {
  console.log(`\n${title}`);
  for (const [metric, rows] of Object.entries({ impact: ev.impact, allIn: ev.allIn, allInVsBest: ev.allInVsBest })) {
    console.log(`\n${metric}: group | n | old medAE pp | new medAE | old bias | new bias | old med|log| | new | old within2x | new | old rho | new | band cov`);
    for (const r of rows)
      console.log(
        [r.group, r.n, fmt(r.old.medAbsErrPp, 3), fmt(r.new.medAbsErrPp, 3), fmt(r.old.biasPp, 3), fmt(r.new.biasPp, 3), fmt(r.old.medAbsLogRatio), fmt(r.new.medAbsLogRatio), fmt(r.old.within2x * 100, 0) + "%", fmt(r.new.within2x * 100, 0) + "%", fmt(r.old.spearman), fmt(r.new.spearman), fmt((r.bandCoverage ?? NaN) * 100, 0) + "%"].join(" | "),
      );
  }
  console.log(`\nJupiter priceImpactPct vs measured impact (direct): ${JSON.stringify(ev.jupiterImpactField)}`);
}


// ---------------------------------------------------------------- merged analysis (run 1 + run 2)

/** Index raw CoinGecko pool attributes (megafilter pages in a cg-cache folder) by pool address. */
async function cgAttrIndex(dirs: string[]): Promise<Map<string, JsonApiPool>> {
  const { readdir } = await import("node:fs/promises");
  const m = new Map<string, JsonApiPool>();
  for (const d of dirs) {
    let files: string[] = [];
    try {
      files = await readdir(d);
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const j = JSON.parse(await readFile(path.join(d, f), "utf8"));
        const b = j.body ?? j;
        for (const p of Array.isArray(b?.data) ? b.data : []) if (p?.attributes?.address) m.set(p.attributes.address, p);
      } catch {
        /* skip */
      }
    }
  }
  return m;
}

/** Calibration subset of the train pools (split conformal): ~30% of train, by a second hash of the address. */
export const isCalPool = (address: string) => hash32(`cal:${address}`) % 100 < 30;

async function loadMergedRuns() {
  const files = (args.runs ?? path.join(SCRATCH, "runs.json")).split(",");
  const runs: PoolRun[] = [];
  const meta: Array<{ run: number; file: string; date: string; solUsd: number; pools: number }> = [];
  for (const [i, f] of files.entries()) {
    const j = JSON.parse(await readFile(f, "utf8")) as { runs: PoolRun[]; solUsd: number; date: string };
    const idx = await cgAttrIndex([path.join(path.dirname(f), "cg-cache")]);
    for (const r of j.runs) {
      r.pool.run = i + 1;
      if (!r.pool.cg) {
        // Run 1 kept no CoinGecko fields: take them from its cached megafilter pages (same responses it sampled from).
        const raw = idx.get(r.pool.address);
        if (raw) r.pool.cg = cgFieldsOf(raw.attributes as unknown as Record<string, unknown>, raw.relationships?.base_token?.data?.id === `solana_${r.pool.token.mint}`);
      }
      runs.push(r);
    }
    meta.push({ run: i + 1, file: path.basename(f), date: j.date, solUsd: Number(j.solUsd.toFixed(2)), pools: j.runs.length });
  }
  return { runs, meta };
}

async function analyzeMerged() {
  const { runs, meta } = await loadMergedRuns();
  const allPoints = toPoints(runs);
  await writeFile(path.join(SCRATCH, "points-merged.json"), JSON.stringify(allPoints));
  const patho = new Set(allPoints.filter((p) => p.feeEstPct > PATHOLOGICAL_FEE_PCT).map((p) => p.pool));
  const points = allPoints.filter((p) => !patho.has(p.pool));
  const train = points.filter((p) => isTrainPool(p.pool));
  const fit = train.filter((p) => !isCalPool(p.pool));
  const calib = train.filter((p) => isCalPool(p.pool));
  const test = points.filter((p) => !isTrainPool(p.pool));
  const nPools = (pts: BenchPoint[]) => new Set(pts.map((p) => p.pool)).size;
  const prevCal = (JSON.parse(await readFile(path.join(ROOT, "data/benchmarks/jupiter-2026-12-07.json"), "utf8")) as { calibration: ImpactCalibration }).calibration;
  const cal = fitImpactModel(fit, {
    fittedOn: DATE,
    trainPools: nPools(fit),
    globalFeePct: DEFAULT_FEE_PCT,
    calPoints: calib,
    pumpCurve: PUMP_CURVE_DEFAULT,
  });
  cal.version = `jupiter-${DATE}-r${meta.length}`;
  const oldCost = (size: number, reserve: number) => swapCost(size, reserve, DEFAULT_FEE_PCT);
  // Before = the first calibration (run 1 train pools, out-of-fold bands); after = this one. Same held-out points.
  const evPrev = evaluateImpactModel(test, prevCal, oldCost);
  const evNew = evaluateImpactModel(test, cal, oldCost);
  const evFee = evaluateImpactModel(test, cal, oldCost, (p) => (Number.isFinite(p.feeEstPct) ? { feePct: p.feeEstPct } : {}));
  const evCal = evaluateImpactModel(calib, cal, oldCost);
  const merge = (key: "impact" | "allIn" | "allInVsBest") =>
    evNew[key].map((r) => {
      const pr = evPrev[key].find((x) => x.group === r.group);
      const fe = evFee[key].find((x) => x.group === r.group);
      return { group: r.group, n: r.n, pools: r.pools, old: r.old, prev: pr?.new ?? null, prevBandCoverage: pr?.bandCoverage ?? null, new: r.new, bandCoverage: r.bandCoverage, measuredFee: fe ? { ...fe.new, bandCoverage: fe.bandCoverage } : null };
    });

  // Pool-anchored model (live: one quote on the pool near 1% of TVL): per test pool, anchor = its buy closest to 1% of TVL,
  // predict its other direct buys; compared with the family curve on the same points.
  const anchored = anchoredEval(test, cal);
  // pump.fun bonding curves: the exact virtual-reserve curve vs the family fallback, all pump.fun pools (nothing is fitted).
  const pumpPts = points.filter((p) => p.dex === "pump-fun" && p.route === "direct" && p.side === "buy" && p.tokenPriceUsd! > 0);
  const pumpEval = {
    pools: nPools(pumpPts),
    points: pumpPts.length,
    testPools: nPools(pumpPts.filter((p) => !isTrainPool(p.pool))),
    curve: errStats(pumpPts.map((p) => pumpCurveImpact(p.sizeUsd, p.reserveUsd, p.tokenPriceUsd!)), pumpPts.map((p) => p.impactPct)),
    constantProductOnReserve: errStats(pumpPts.map((p) => swapCost(p.sizeUsd, p.reserveUsd, 1.25).priceImpactPct), pumpPts.map((p) => p.impactPct)),
    byPool: [...new Set(pumpPts.map((p) => p.pool))].map((pool) => {
      const pp = pumpPts.filter((p) => p.pool === pool);
      return { pool, split: isTrainPool(pool) ? "train" : "test", reserveBucket: bucketOf(pp[0].reserveUsd), points: pp.length, medAbsLogRatio: errStats(pp.map((p) => pumpCurveImpact(p.sizeUsd, p.reserveUsd, p.tokenPriceUsd!)), pp.map((p) => p.impactPct)).medAbsLogRatio };
    }),
  };
  if (cal.pumpCurve) cal.pumpCurve.validated = { pools: pumpEval.pools, points: pumpEval.points, medAbsLogRatio: Number(pumpEval.curve.medAbsLogRatio.toFixed(4)), within2x: Number(pumpEval.curve.within2x.toFixed(4)) };
  // Large sizes: monotone in size and <= 100% by construction; measured vs predicted at $100k and $1M.
  const large = ["$100k", "$1M"].map((b) => ({ bucket: b, impact: evNew.impact.find((r) => r.group === `size:${b}`) ?? null, allIn: evNew.allIn.find((r) => r.group === `size:${b}`) ?? null }));
  const roundTrip = roundTripTable2(test, cal);
  // Detector table (scratch only: carries CoinGecko fields).
  const poolRows = runs
    .filter((r) => r.status === "ok" && r.pool.cg)
    .map((r) => {
      const pp = allPoints.find((p) => p.pool === r.pool.address);
      return { address: r.pool.address, run: r.pool.run, dex: r.pool.cgDex, label: r.label, split: isTrainPool(r.pool.address) ? "train" : "test", reserveUsd: r.pool.reserveUsd, volume24hUsd: r.pool.volume24hUsd, feeEstPct: pp?.feeEstPct ?? null, pathological: patho.has(r.pool.address), cg: r.pool.cg! };
    });
  await writeFile(path.join(SCRATCH, "pool-features.json"), JSON.stringify(poolRows));
  const det = detectorEval(poolRows);
  const stability = args.requote ? await stabilityEval(runs.filter((r) => r.pool.run === 1), args.requote) : null;

  const statusCounts: Record<string, Record<string, number>> = {};
  for (const r of runs) {
    const k = `run${r.pool.run}`;
    statusCounts[k] ??= {};
    statusCounts[k][r.status] = (statusCounts[k][r.status] ?? 0) + 1;
  }
  const famPools = (pts: BenchPoint[]) => {
    const o: Record<string, number> = {};
    for (const [pool, fam] of new Map(pts.map((p) => [p.pool, p.family]))) o[fam] = (o[fam] ?? 0) + (pool ? 1 : 0);
    return o;
  };
  const labelCounts: Record<string, number> = {};
  for (const r of runs) if (r.status === "ok" || r.status === "buy-only") labelCounts[r.label!] = (labelCounts[r.label!] ?? 0) + 1;
  const out = {
    generatedAt: new Date().toISOString(),
    date: DATE,
    source: "Jupiter lite-api /swap/v1/quote (quotes only) on live Solana pools sampled from CoinGecko onchain megafilter; two runs on the same day, merged",
    runs: meta,
    method: {
      split: "test = pools hashed by address (~30%, the same hash as run 1, fixed before any fitting); train split again by a second hash into fit (~70%) and calibration (~30%) pools",
      fit: "per-family curves on the fit pools (curve kind chosen by 5-fold out-of-fold error)",
      bands: "split conformal on the calibration pools: residual log((meas + eps) / (pred + eps)), per family x trade-size bucket (share of TVL), pooled to the family / all families below 30 residuals; order statistics floor((n+1)*0.05), ceil((n+1)*0.95)",
      before: `the first calibration (${prevCal.version}: run-1 train pools, out-of-fold bands)`,
      oldModel: `constant product on reserveUsd/2, fee ${DEFAULT_FEE_PCT}%`,
      buyOnly: "pools Jupiter quotes buys on but cannot sell on (pump.fun bonding curves on lite-api): impact only",
    },
    counts: {
      poolStatus: statusCounts,
      jupiterLabels: labelCounts,
      poolsWithPoints: nPools(allPoints),
      pathologicalPools: patho.size,
      poolsInMetrics: nPools(points),
      fitPools: nPools(fit),
      calibrationPools: nPools(calib),
      testPools: nPools(test),
      poolsByFamily: famPools(points),
      testPoolsByFamily: famPools(test),
      points: points.length,
      directPoints: points.filter((p) => p.route === "direct").length,
      bestPoints: points.filter((p) => p.route === "best").length,
      jupiterRequests: { run1: 1472, run2: Number(args["run2-requests"] ?? NaN), stabilityRequote: Number(args["requote-requests"] ?? NaN) },
    },
    calibration: cal,
    heldOut: { impact: merge("impact"), allIn: merge("allIn"), allInVsBest: merge("allInVsBest"), jupiterImpactField: evNew.jupiterImpactField },
    calibrationSplitCoverage: { impact: evCal.impact.filter((r) => r.group === "all" || r.group.startsWith("family:")).map((r) => ({ group: r.group, n: r.n, bandCoverage: r.bandCoverage })), allIn: evCal.allIn.filter((r) => r.group === "all" || r.group.startsWith("family:")).map((r) => ({ group: r.group, n: r.n, bandCoverage: r.bandCoverage })) },
    anchoredHeldOut: anchored,
    pumpCurve: pumpEval,
    largeSizes: large,
    roundTripHeldOut: roundTrip,
    detector: det,
    stability,
    takerFeeByDex: feeByDexTable(points.filter((p) => Number.isFinite(p.feeEstPct))),
    pools: runs.map((r) => ({
      address: r.pool.address,
      run: r.pool.run,
      cgDex: r.pool.cgDex,
      jupiterLabel: r.label ?? null,
      status: r.status,
      pathological: patho.has(r.pool.address),
      split: isTrainPool(r.pool.address) ? (isCalPool(r.pool.address) ? "train-cal" : "train-fit") : "test",
      sizesUsd: [...new Set(r.points.map((x) => x.sizeUsd))],
    })),
  };
  const outFile = path.join(ROOT, `data/benchmarks/jupiter-${DATE}-run2.json`);
  await writeFile(outFile, JSON.stringify(out, null, 1) + "\n");
  console.log(`wrote ${path.relative(ROOT, outFile)}`);
  console.log(JSON.stringify(out.counts, null, 0));
  printMerged(out.heldOut, Boolean(args.final));
  console.log("\ndetector (train):", JSON.stringify(det.train));
  console.log("calibration-split coverage:", JSON.stringify(out.calibrationSplitCoverage));
  if (args.final) {
    console.log("\nanchored:", JSON.stringify(anchored, null, 0));
    console.log("\npump:", JSON.stringify({ ...pumpEval, byPool: undefined }));
    console.log("\nround trip:");
    for (const r of roundTrip) console.log(JSON.stringify(r));
    console.log("\ndetector:", JSON.stringify(det));
    console.log("\nstability:", JSON.stringify(stability));
  }
  if (args["write-calibration"]) {
    const f = path.join(ROOT, "src/lib/core/impact-calibration.ts");
    await writeFile(
      f,
      `// GENERATED by scripts/jupiter-benchmark.ts --runs=... --write-calibration from the ${DATE} Jupiter benchmark (runs 1 + 2;\n` +
        `// curves on the train-fit pools, split-conformal bands on the train-calibration pools; test pools never used).\n` +
        `// Do not edit by hand; re-run the benchmark. See docs/METHODOLOGY.md, "Cost model vs Jupiter".\n` +
        `import type { ImpactCalibration } from "./impact";\n\n` +
        `export const IMPACT_CALIBRATION: ImpactCalibration = ${JSON.stringify(cal, null, 2)};\n`,
    );
    console.log(`wrote ${path.relative(ROOT, f)}`);
  }
}

/** Same pools, same sizes, quoted again hours later: how much did the measured impact and fee move? */
async function stabilityEval(run1: PoolRun[], requoteFile: string) {
  const rq = (JSON.parse(await readFile(requoteFile, "utf8")) as { runs: PoolRun[]; date: string }).runs;
  for (const r of rq) r.pool.run = 99;
  const a = toPoints(run1).filter((p) => p.route === "direct");
  const b = toPoints(rq).filter((p) => p.route === "direct");
  const key = (p: BenchPoint) => `${p.pool}|${p.side}|${p.sizeUsd}`;
  const am = new Map(a.map((p) => [key(p), p]));
  const pairs = b.filter((p) => am.has(key(p)) && !(p.feeEstPct > PATHOLOGICAL_FEE_PCT) && !(am.get(key(p))!.feeEstPct > PATHOLOGICAL_FEE_PCT)).map((p) => [am.get(key(p))!, p] as const);
  const fees = new Map(pairs.map(([x, y]) => [x.pool, Math.abs(y.feeEstPct - x.feeEstPct)]));
  const st = (f: (p: BenchPoint) => number) => errStats(pairs.map(([, y]) => f(y)), pairs.map(([x]) => f(x)));
  return {
    poolsRequoted: rq.length,
    poolsQuotedBothTimes: new Set(pairs.map(([x]) => x.pool)).size,
    points: pairs.length,
    impact: st((p) => p.impactPct),
    allIn: st((p) => p.allInPct),
    medianAbsFeeChangePp: quantile([...fees.values()], 0.5),
    p90AbsFeeChangePp: quantile([...fees.values()], 0.9),
  };
}

/** Pathological-pool detector on the benchmark pools (CoinGecko fields only), train and test separately. */
function detectorEval(rows: Array<{ split: string; dex: string; pathological: boolean; reserveUsd: number; volume24hUsd: number; cg: CgFields }>) {
  const ev = (rs: typeof rows) => {
    // FDV is the base token's: only meaningful when the traded token is the base side (as in the live card).
    const flagged = rs.map((r) => depthCheck({ reserveUsd: r.reserveUsd, volume24hUsd: r.volume24hUsd, dex: r.dex, fdvUsd: r.cg.tokenIsBase ? r.cg.fdvUsd : null, chg24: r.cg.chg24 }).suspect);
    const tp = rs.filter((r, i) => r.pathological && flagged[i]).length;
    const fn = rs.filter((r, i) => r.pathological && !flagged[i]).length;
    const fp = rs.filter((r, i) => !r.pathological && flagged[i]).length;
    const tn = rs.length - tp - fn - fp;
    return { pools: rs.length, pathological: tp + fn, flagged: tp + fp, tp, fn, fp, tn, recall: tp / (tp + fn), precision: tp / (tp + fp), falsePositiveRate: fp / (fp + tn) };
  };
  return { rule: DEPTH_CHECK_RULE, train: ev(rows.filter((r) => r.split === "train")), test: ev(rows.filter((r) => r.split === "test")), all: ev(rows) };
}

const bucketOf = (r: number) => RESERVE_BUCKETS.find(([lo, hi]) => r >= lo && r < hi)?.join("-") ?? (r < 1e4 ? "<10000" : ">=5e7");

function anchoredEval(pts: BenchPoint[], cal: ImpactCalibration) {
  const byPool = new Map<string, BenchPoint[]>();
  for (const p of pts) if (p.route === "direct" && p.side === "buy" && !(p.dex === "pump-fun")) byPool.set(p.pool, [...(byPool.get(p.pool) ?? []), p]);
  const rows: Array<{ family: string; meas: number; curve: number; anch: number; lo: number; hi: number }> = [];
  for (const buys of byPool.values()) {
    const a = pickAnchor(buys);
    if (!a) continue;
    for (const p of buys) {
      if (p === a) continue;
      const c = calibratedCost(p.sizeUsd, p.reserveUsd, p.dex, cal, { side: "buy", family: p.family, volume24hUsd: p.volume24hUsd });
      const an = calibratedCost(p.sizeUsd, p.reserveUsd, p.dex, cal, { side: "buy", family: p.family, anchor: { sizeUsd: a.sizeUsd, impactPct: a.impactPct } });
      rows.push({ family: p.family, meas: p.impactPct, curve: c.impactPct, anch: an.impactPct, lo: an.impactBandPct[0], hi: an.impactBandPct[1] });
    }
  }
  const groups = new Map<string, typeof rows>();
  for (const r of rows) for (const g of ["all", `family:${r.family}`]) groups.set(g, [...(groups.get(g) ?? []), r]);
  return [...groups.entries()]
    .sort()
    .map(([group, rs]) => ({
      group,
      n: rs.length,
      familyCurve: errStats(rs.map((r) => r.curve), rs.map((r) => r.meas)),
      anchored: errStats(rs.map((r) => r.anch), rs.map((r) => r.meas)),
      anchoredBandCoverage: rs.filter((r) => Math.max(0, r.meas) >= r.lo - 1e-9 && Math.max(0, r.meas) <= r.hi + 1e-9).length / rs.length,
    }));
}

/**
 * Round trip per (pool, size) with a direct buy and a direct sell, held-out pools. Measured = 1 - (1 - buy all-in)(1 - sell
 * all-in) (both against the unchanged mid: buy now, sell after the price is back). Compared: the backtest's old pair of
 * swapCost (both legs of size S), cost.roundTripCost (constant product, sells the received tokens), the earlier
 * roundTripCost (immediateRoundTripCost: an immediate re-sell into the moved pool), and the calibrated pair (default / measured fee).
 */
function roundTripTable2(pts: BenchPoint[], cal: ImpactCalibration) {
  const key = (p: BenchPoint) => `${p.pool}|${p.sizeUsd}`;
  const buys = new Map(pts.filter((p) => p.route === "direct" && p.side === "buy" && Number.isFinite(p.allInPct)).map((p) => [key(p), p]));
  const rows: Array<{ family: string; meas: number; old: number; rt: number; imm: number; neu: number; neuFee: number }> = [];
  for (const s of pts.filter((p) => p.route === "direct" && p.side === "sell" && Number.isFinite(p.allInPct))) {
    const b = buys.get(key(s));
    if (!b) continue;
    const meas = (1 - (1 - b.allInPct / 100) * (1 - s.allInPct / 100)) * 100;
    const e = swapCost(b.sizeUsd, b.reserveUsd, DEFAULT_FEE_PCT).slippagePct / 100;
    const x = swapCost(s.sizeUsd, s.reserveUsd, DEFAULT_FEE_PCT).slippagePct / 100;
    const old = (1 - (1 - e) * (1 - x)) * 100;
    const rt = roundTripCost(b.sizeUsd, b.reserveUsd, DEFAULT_FEE_PCT).roundTripCostPct;
    const imm = immediateRoundTripCost(b.sizeUsd, b.reserveUsd, DEFAULT_FEE_PCT).roundTripCostPct;
    const neu = calibratedRoundTripCost(b.sizeUsd, b.reserveUsd, b.dex, cal, { family: b.family, volume24hUsd: b.volume24hUsd }).roundTripCostPct;
    const neuFee = calibratedRoundTripCost(b.sizeUsd, b.reserveUsd, b.dex, cal, { family: b.family, feePct: b.feeEstPct, volume24hUsd: b.volume24hUsd }).roundTripCostPct;
    rows.push({ family: b.family, meas, old, rt, imm, neu, neuFee });
  }
  const groups = new Map<string, typeof rows>();
  for (const r of rows) for (const g of ["all", `family:${r.family}`]) groups.set(g, [...(groups.get(g) ?? []), r]);
  return [...groups.entries()].sort().map(([group, rs]) => ({
    group,
    n: rs.length,
    medianMeasuredPct: quantile(rs.map((r) => r.meas), 0.5),
    oldSwapCostPair: errStats(rs.map((r) => r.old), rs.map((r) => r.meas)),
    roundTripCost: errStats(rs.map((r) => r.rt), rs.map((r) => r.meas)),
    immediateRoundTripCostBefore: errStats(rs.map((r) => r.imm), rs.map((r) => r.meas)),
    calibrated: errStats(rs.map((r) => r.neu), rs.map((r) => r.meas)),
    calibratedMeasuredFee: errStats(rs.map((r) => r.neuFee), rs.map((r) => r.meas)),
  }));
}

function printMerged(h: { impact: Array<Record<string, unknown>>; allIn: Array<Record<string, unknown>>; allInVsBest: Array<Record<string, unknown>> }, final: boolean) {
  if (!final) {
    console.log("(held-out tables printed with --final)");
    return;
  }
  type S = { medAbsErrPp: number; biasPp: number; medAbsLogRatio: number; within2x: number; spearman: number } | null;
  for (const [metric, rows] of Object.entries(h)) {
    if (!Array.isArray(rows)) continue;
    console.log(`\n${metric}: group | n(pools) | medAE old/prev/new | bias old/prev/new | |log| old/prev/new | within2x old/prev/new | rho old/prev/new | cov prev/new | measured-fee medAE/within2x/cov`);
    for (const r of rows) {
      const o = r.old as S, pv = r.prev as S, nw = r.new as S;
      const mf = r.measuredFee as (S & { bandCoverage?: number }) | null;
      const t = (f: (x: NonNullable<S>) => number, d: number, pct = false) => [o, pv, nw].map((x) => (x ? (pct ? fmt(f(x) * 100, 0) + "%" : fmt(f(x), d)) : "-")).join("/");
      console.log(
        [r.group, `${r.n}(${r.pools})`, t((x) => x.medAbsErrPp, 3), t((x) => x.biasPp, 3), t((x) => x.medAbsLogRatio, 2), t((x) => x.within2x, 0, true), t((x) => x.spearman, 2), `${fmt(((r.prevBandCoverage as number) ?? NaN) * 100, 0)}%/${fmt(((r.bandCoverage as number) ?? NaN) * 100, 0)}%`, mf ? `${fmt(mf.medAbsErrPp, 3)}/${fmt(mf.within2x * 100, 0)}%/${fmt((mf.bandCoverage ?? NaN) * 100, 0)}%` : "-"].join(" | "),
      );
    }
  }
}

async function main() {
  if (PHASE === "collect" || PHASE === "all") await collect();
  if (PHASE === "analyze" || PHASE === "all") await (args.runs ? analyzeMerged() : analyze());
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
