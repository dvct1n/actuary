/**
 * Build a Solana pool dataset snapshot: discover pools, pull full daily OHLCV from creation,
 * attach token security, and write data/snapshots/<date>.json (PoolRecord[]) plus a manifest.
 *
 * Run from the repo root:
 *   npx tsx scripts/build-dataset.ts --n=200 --source=megafilter [--reserveMax=1000] [--date=2026-12-06]
 *   npx tsx scripts/build-dataset.ts --n=200 --source=seeds --seeds=data/seeds/solana-pools.txt
 *
 * Resumable: every HTTP response is cached in data/cache (TTL-keyed by URL), so re-running after an
 * interruption replays finished work from disk at no API cost. The snapshot is written once at the end.
 *
 * Needs COINGECKO_API_KEY (env or .env.local). Megafilter and top_holders need Analyst plan or above.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CoinGeckoClient, mapPool, indexIncluded, resolveApiKey } from "../src/lib/coingecko";
import type { JsonApiPool } from "../src/lib/coingecko/api";
import type { PoolRecord } from "../src/lib/types";

const ROOT = process.cwd();
const NETWORK = "solana";
const DAY = 86_400;

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  }),
) as Record<string, string>;

const N = Number(args.n ?? 50);
const SOURCE = args.source ?? "cohort";
const RESERVE_MAX = Number(args.reserveMax ?? 1000);
const DATE = args.date ?? new Date().toISOString().slice(0, 10);
const MAX_PAGES_PER_WINDOW = Number(args.maxPagesPerWindow ?? 5);
const SEEDS = args.seeds ?? "data/seeds/solana-pools.txt";
const OUT_DIR = path.join(ROOT, "data/snapshots");

/** Pool-age windows in days, newest first. Covers Solana DEX history back to 2021. */
const AGE_WINDOWS_DAYS: Array<[number, number]> = [
  [0, 7],
  [7, 30],
  [30, 90],
  [90, 180],
  [180, 365],
  [365, 730],
  [730, 1095],
  [1095, 1825],
];

interface ManifestError {
  address: string;
  stage: "discover" | "ohlcv" | "security" | "map";
  message: string;
}

const client = new CoinGeckoClient({
  cacheDir: path.join(ROOT, "data/cache"),
  cacheTtlSec: 12 * 3600,
  maxRequestsPerMinute: Number(args.rpm ?? process.env.COINGECKO_MAX_RPM ?? 30),
});

/** Megafilter discovery across age windows, stopping once n unique pools are found. */
async function discoverMegafilter(): Promise<{ pools: Array<{ pool: JsonApiPool; included: ReturnType<typeof indexIncluded>; window: string }>; windows: Record<string, number> }> {
  const out = new Map<string, { pool: JsonApiPool; included: ReturnType<typeof indexIncluded>; window: string }>();
  const windows: Record<string, number> = {};
  for (const [lo, hi] of AGE_WINDOWS_DAYS) {
    if (out.size >= N) break;
    const label = `age_${lo}-${hi}d`;
    const res = await client.megafilterAll(
      {
        networks: NETWORK,
        reserve_in_usd_max: RESERVE_MAX,
        pool_created_hour_min: lo * 24,
        pool_created_hour_max: hi * 24,
        sort: "pool_created_at_desc",
      },
      { maxPages: MAX_PAGES_PER_WINDOW },
    );
    const idx = indexIncluded(res.included);
    let added = 0;
    for (const p of res.pools) {
      if (out.size >= N) break;
      if (out.has(p.attributes.address)) continue;
      out.set(p.attributes.address, { pool: p, included: idx, window: label });
      added++;
    }
    windows[label] = added;
    console.log(`  megafilter ${label}: ${res.pools.length} pools, ${res.pages} pages, +${added} new (total ${out.size})`);
  }
  return { pools: [...out.values()], windows };
}

/**
 * Cohort discovery (default for the survival model): step through narrow creation-age windows
 * and take pools with NO reserve filter, so each cohort holds both survivors and dead pools.
 * --stepDays (default 7) --spanDays (default 1095) --pagesPerWindow (default 1, 20 pools/page)
 */
async function discoverCohort() {
  const step = Number(args.stepDays ?? 7);
  const span = Number(args.spanDays ?? 1095);
  const pages = Number(args.pagesPerWindow ?? 1);
  const out = new Map<string, { pool: JsonApiPool; included: ReturnType<typeof indexIncluded>; window: string }>();
  const windows: Record<string, number> = {};
  for (let lo = 0; lo < span && out.size < N; lo += step) {
    const hi = lo + step;
    const label = `cohort_${lo}-${hi}d`;
    try {
      const res = await client.megafilterAll(
        { networks: NETWORK, pool_created_hour_min: lo * 24, pool_created_hour_max: hi * 24, sort: "pool_created_at_desc" },
        { maxPages: pages },
      );
      const idx = indexIncluded(res.included);
      let added = 0;
      for (const p of res.pools) {
        if (out.size >= N) break;
        if (out.has(p.attributes.address)) continue;
        out.set(p.attributes.address, { pool: p, included: idx, window: label });
        added++;
      }
      windows[label] = added;
      if ((lo / step) % 10 === 0) console.log(`  ${label}: +${added} (total ${out.size})`);
    } catch (err) {
      console.log(`  ${label}: error ${msg(err)}`);
    }
  }
  return { pools: [...out.values()], windows };
}

/** Seeded address list (one per line, '#' comments). */
async function discoverSeeds(): Promise<{ addresses: string[] }> {
  const txt = await readFile(path.join(ROOT, SEEDS), "utf8");
  const addresses = [...new Set(txt.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean))].slice(0, N);
  return { addresses };
}

async function main() {
  if (!(await resolveApiKey())) {
    console.error("COINGECKO_API_KEY not set (env or .env.local). Aborting.");
    process.exit(1);
  }
  await mkdir(OUT_DIR, { recursive: true });
  const errors: ManifestError[] = [];
  const windows: Record<string, number> = {};
  const records: PoolRecord[] = [];

  console.log(`build-dataset: source=${SOURCE} n=${N} reserveMax=${RESERVE_MAX} date=${DATE}`);

  // ---------------------------------------------------------------- discover
  type Found = { address: string; rec: PoolRecord | null; seedOnly: boolean };
  let found: Found[] = [];
  if (SOURCE === "seeds") {
    const { addresses } = await discoverSeeds();
    console.log(`  seeds: ${addresses.length} addresses`);
    const recs = await client.getPools(NETWORK, addresses);
    found = recs.map((rec) => ({ address: rec.address, rec, seedOnly: false }));
    const missing = addresses.filter((a) => !recs.some((r) => r.address === a));
    for (const a of missing) errors.push({ address: a, stage: "discover", message: "not returned by pools/multi" });
  } else {
    const d = SOURCE === "cohort" ? await discoverCohort() : await discoverMegafilter();
    Object.assign(windows, d.windows);
    found = d.pools.map(({ pool, included }) => ({ address: pool.attributes.address, rec: mapPool(pool, NETWORK, included), seedOnly: false }));
  }

  // ---------------------------------------------------------------- enrich
  let i = 0;
  for (const f of found) {
    i++;
    const base = f.rec;
    if (!base) continue;
    const label = `${i}/${found.length} ${base.name.slice(0, 24)}`;
    // Full daily history from creation (small pad so the first candle is not cut off).
    let candles = base.candles;
    try {
      const res = await client.getPoolOhlcv(NETWORK, base.address, "day", {
        fromTs: base.createdAt > 0 ? base.createdAt - DAY : undefined,
        maxPages: 40,
      });
      candles = res.candles;
      if (res.truncated) errors.push({ address: base.address, stage: "ohlcv", message: `page cap hit after ${res.pages} pages` });
    } catch (err) {
      errors.push({ address: base.address, stage: "ohlcv", message: msg(err) });
    }
    // Security for the base token (the asset that dies).
    let security: PoolRecord["security"];
    try {
      security = await client.getSecurity(NETWORK, base.baseToken.address);
    } catch (err) {
      errors.push({ address: base.address, stage: "security", message: msg(err) });
    }
    records.push({ ...base, candles, security });
    console.log(`  [${label}] candles=${candles.length} security=${security ? "yes" : "no"}`);
  }

  // ---------------------------------------------------------------- write
  records.sort((a, b) => a.createdAt - b.createdAt);
  const withCandles = records.filter((r) => r.candles.length > 0);
  const withFullHistory = records.filter((r) => r.candles.length > 0 && r.createdAt > 0 && r.candles[0].t - r.createdAt <= 7 * DAY);
  const manifest = {
    date: DATE,
    generatedAt: new Date().toISOString(),
    network: NETWORK,
    source: SOURCE,
    requested: N,
    schema: "PoolRecord[] (src/lib/types.ts)",
    counts: {
      pools: records.length,
      withCandles: withCandles.length,
      withFullHistoryFromCreation: withFullHistory.length,
      withSecurity: records.filter((r) => r.security).length,
      deadLike: records.filter((r) => r.reserveUsd < RESERVE_MAX && r.volume24hUsd === 0).length,
      candleRows: records.reduce((s, r) => s + r.candles.length, 0),
    },
    windows,
    errors: { total: errors.length, byStage: countBy(errors, (e) => e.stage) },
    errorSamples: errors.slice(0, 50),
    api: { httpRequests: client.requestCount, cacheHits: client.cacheHits },
    note: "Resumable: rerun to replay from data/cache. Survivorship: megafilter may exclude pools; see data/README.md.",
  };

  const snapPath = path.join(OUT_DIR, `${DATE}.json`);
  const manPath = path.join(OUT_DIR, `${DATE}.manifest.json`);
  await writeFile(snapPath, JSON.stringify(records));
  await writeFile(manPath, JSON.stringify(manifest, null, 2));
  console.log(`\nwrote ${path.relative(ROOT, snapPath)} (${records.length} pools) and ${path.relative(ROOT, manPath)}`);
  console.log(JSON.stringify(manifest.counts));
}

function msg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

function countBy<T>(xs: T[], key: (x: T) => string): Record<string, number> {
  const o: Record<string, number> = {};
  for (const x of xs) o[key(x)] = (o[key(x)] ?? 0) + 1;
  return o;
}

main().catch((err) => {
  console.error("build-dataset failed:", msg(err));
  process.exit(1);
});
