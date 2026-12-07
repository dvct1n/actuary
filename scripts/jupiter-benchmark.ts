/**
 * Cost model vs Jupiter: live benchmark of the swap-cost model against executable Jupiter quotes.
 *
 *   NODE_USE_ENV_PROXY=1 npx tsx scripts/jupiter-benchmark.ts [--phase=collect|analyze|all] [--scratch=/tmp/jup]
 *        [--max-requests=1450] [--date=YYYY-MM-DD] [--topup] [--write-calibration] [--final]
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
  calibratedCost,
  dexFamily,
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
const SIZES = [10, 100, 1_000, 10_000, 100_000];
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
interface SampledPool {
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
  status: "ok" | "not-routed" | "other-pool" | "error";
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
  if (!onPool(ts, pool.address)) return { ...run, status: "other-pool" };
  // Token units per USD at the fee-free mid (geometric mean of the $1 buy and sell rates).
  const buyRate = tb.outAmount! / TINY_USD; // token units per USD
  const sellRate = ts.outAmount! / units(1) / ts.inAmount!; // USD per token unit
  const tokPerUsdMid = Math.sqrt(buyRate / sellRate);
  for (const s of SIZES) {
    if (s > 0.5 * pool.reserveUsd) continue;
    const amt = units(s);
    run.points.push({ side: "buy", sizeUsd: s, route: "direct", q: await quote(pool.quote.mint, pool.token.mint, amt, direct), amountIn: amt });
    run.points.push({ side: "buy", sizeUsd: s, route: "best", q: await quote(pool.quote.mint, pool.token.mint, amt, null), amountIn: amt });
    if (s >= 100) {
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
    if (r.status !== "ok" || !r.tinyBuy?.ok || !r.tinySell?.ok) continue;
    const p = r.pool;
    const unitsPerUsd = 10 ** p.quote.decimals / r.inputUsd!;
    const buyRate = r.tinyBuy.outAmount! / (r.tinyBuy.inAmount! / unitsPerUsd); // tokens per USD
    const sellRate = r.tinySell.outAmount! / unitsPerUsd / r.tinySell.inAmount!; // USD per token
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
  if (args.topup) {
    // Second pass: more pools for the DEX families with few matches, appended to the first pass.
    const prev = JSON.parse(await readFile(path.join(SCRATCH, "runs.json"), "utf8")) as { runs: PoolRun[]; solUsd: number };
    runs = prev.runs;
    solPx = prev.solUsd;
    pools = await samplePools(new Set(runs.map((r) => r.pool.address)));
  } else {
    pools = await samplePools();
    solPx = await solUsd();
  }
  await writeFile(path.join(SCRATCH, args.topup ? "pools-topup.json" : "pools.json"), JSON.stringify(pools, null, 1));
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

async function main() {
  if (PHASE === "collect" || PHASE === "all") await collect();
  if (PHASE === "analyze" || PHASE === "all") await analyze();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
