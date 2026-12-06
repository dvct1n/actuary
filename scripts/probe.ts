/**
 * Day-1 risk spike: can we reach dead Solana pools through the CoinGecko onchain API?
 *
 * Run from the repo root:  npx tsx scripts/probe.ts [--known=addr1,addr2] [--rpm=30]
 *
 *   a. megafilter: low-reserve pools bucketed by pool age (sort has no ascending age option)
 *   b. full daily OHLCV history for sampled old low-reserve pools (does it reach creation and the crash?)
 *   c. known long-dead pool addresses, if supplied via --known or data/probe/known-pools.txt
 *   d. which security / holder fields are populated for dead tokens
 *
 * Raw responses land in data/probe/. Summary JSON: data/probe/summary.json.
 * Needs COINGECKO_API_KEY (env or .env.local). The key is never printed.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CoinGeckoClient, mapSecurity, resolveApiKey } from "../src/lib/coingecko";
import type { JsonApiPool } from "../src/lib/coingecko/api";
import type { Candle } from "../src/lib/types";

const ROOT = process.cwd();
const RAW = path.join(ROOT, "data/probe");
const NETWORK = "solana";
const DAY = 86_400;
const NOW_SEC = Math.floor(Date.now() / 1000);
const RESERVE_MAX_USD = 1000;
/** Pool-age buckets in days. Semantics of pool_created_hour_min/max are checked against the results. */
const AGE_WINDOWS_DAYS: Array<[number, number]> = [
  [0, 7],
  [7, 30],
  [30, 180],
  [180, 365],
  [365, 1095],
  [1095, 1825],
];

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  }),
);

const client = new CoinGeckoClient({
  cacheDir: path.join(ROOT, "data/cache"),
  cacheTtlSec: 6 * 3600,
  maxRequestsPerMinute: Number(args.rpm ?? process.env.COINGECKO_MAX_RPM ?? 30),
  log: (m) => console.log(`    [retry] ${m}`),
});

const log = (s = "") => console.log(s);
const section = (s: string) => log(`\n=== ${s} ===`);

interface PoolSummary {
  address: string;
  name: string;
  dex: string;
  baseMint: string;
  createdAt: number;
  ageDays: number;
  reserveUsd: number;
  volume24hUsd: number;
  window: string;
}

function summarize(p: JsonApiPool, window: string): PoolSummary {
  const createdAt = Math.floor(Date.parse(p.attributes.pool_created_at ?? "") / 1000) || 0;
  const baseRef = p.relationships?.base_token?.data?.id ?? "";
  const vol = p.attributes.volume_usd?.h24;
  return {
    address: p.attributes.address,
    name: p.attributes.name,
    dex: p.relationships?.dex?.data?.id ?? "?",
    baseMint: baseRef.startsWith(`${NETWORK}_`) ? baseRef.slice(NETWORK.length + 1) : baseRef,
    createdAt,
    ageDays: createdAt ? (NOW_SEC - createdAt) / DAY : NaN,
    reserveUsd: Number(p.attributes.reserve_in_usd ?? NaN),
    volume24hUsd: Number(vol ?? NaN),
    window,
  };
}

const iso = (t: number) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : "n/a");
const fmt = (n: number, d = 2) => (Number.isFinite(n) ? n.toFixed(d) : "n/a");

async function save(name: string, data: unknown) {
  await mkdir(RAW, { recursive: true });
  await writeFile(path.join(RAW, name), JSON.stringify(data, null, 2));
}

interface HistoryReport {
  address: string;
  name: string;
  createdAt: string;
  firstCandle: string;
  lastCandle: string;
  candles: number;
  pages: number;
  requests: number;
  truncated: boolean;
  historyReachesCreation: boolean;
  daysMissingAtStart: number;
  daysSinceLastCandle: number;
  maxClose: number;
  minClose: number;
  lastClose: number;
  drawdownFromPeakPct: number;
  crashed95: boolean;
  error?: string;
}

/** Pull full daily OHLCV and characterise it. Saves candles to data/probe. */
async function historyFor(p: { address: string; name: string; createdAt: number }): Promise<HistoryReport> {
  const base: HistoryReport = {
    address: p.address,
    name: p.name,
    createdAt: iso(p.createdAt),
    firstCandle: "n/a",
    lastCandle: "n/a",
    candles: 0,
    pages: 0,
    requests: 0,
    truncated: false,
    historyReachesCreation: false,
    daysMissingAtStart: NaN,
    daysSinceLastCandle: NaN,
    maxClose: NaN,
    minClose: NaN,
    lastClose: NaN,
    drawdownFromPeakPct: NaN,
    crashed95: false,
  };
  try {
    const res = await client.getPoolOhlcv(NETWORK, p.address, "day", { maxPages: 60 });
    const c: Candle[] = res.candles;
    await save(`ohlcv-${p.address}.json`, { pool: p, candles: c, pages: res.pages, requests: res.requests, truncated: res.truncated, firstPage: res.firstPage });
    if (c.length === 0) return { ...base, requests: res.requests, error: "no candles" };
    const first = c[0];
    const last = c[c.length - 1];
    const closes = c.map((x) => x.c);
    const maxClose = Math.max(...closes);
    const minClose = Math.min(...closes);
    const daysMissingAtStart = p.createdAt ? (first.t - p.createdAt) / DAY : NaN;
    return {
      ...base,
      firstCandle: iso(first.t),
      lastCandle: iso(last.t),
      candles: c.length,
      pages: res.pages,
      requests: res.requests,
      truncated: res.truncated,
      historyReachesCreation: Number.isFinite(daysMissingAtStart) && daysMissingAtStart <= 7,
      daysMissingAtStart,
      daysSinceLastCandle: (NOW_SEC - last.t) / DAY,
      maxClose,
      minClose,
      lastClose: last.c,
      drawdownFromPeakPct: ((last.c / maxClose) - 1) * 100,
      crashed95: last.c / maxClose <= 0.05 || minClose / maxClose <= 0.05,
    };
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) };
  }
}

async function main() {
  if (!(await resolveApiKey())) {
    console.error("COINGECKO_API_KEY not set (env or .env.local). Aborting.");
    process.exit(1);
  }
  const summary: Record<string, unknown> = { generatedAt: new Date().toISOString(), network: NETWORK, reserveMaxUsd: RESERVE_MAX_USD };

  // ---------------------------------------------------------------- 0. network id
  section("0. Network id");
  const nets = await client.getNetworks();
  await save("networks.json", nets);
  const sol = nets.data.find((n) => n.id === NETWORK);
  log(`solana network id present: ${!!sol} (${sol?.attributes.name ?? "n/a"})`);

  // ---------------------------------------------------------------- a. megafilter
  section("a. Megafilter: low-reserve Solana pools by age bucket");
  const found = new Map<string, PoolSummary>();
  const bucketRows: string[] = [];
  const bucketStats: Array<Record<string, unknown>> = [];
  for (const [lo, hi] of AGE_WINDOWS_DAYS) {
    const label = `age_${lo}-${hi}d`;
    const res = await client.megafilterAll(
      {
        networks: NETWORK,
        reserve_in_usd_max: RESERVE_MAX_USD,
        pool_created_hour_min: lo * 24,
        pool_created_hour_max: hi * 24,
        sort: "pool_created_at_desc",
      },
      { maxPages: 3 },
    );
    await save(`megafilter-${label}.json`, res.rawPages);
    const sums = res.pools.map((p) => summarize(p, label));
    sums.forEach((s) => found.set(s.address, s));
    const ages = sums.map((s) => s.ageDays).filter(Number.isFinite);
    const inWindow = ages.filter((a) => a >= lo - 0.5 && a <= hi + 0.5).length;
    const dead = sums.filter((s) => s.reserveUsd < RESERVE_MAX_USD && s.volume24hUsd === 0 && s.ageDays > 30).length;
    bucketStats.push({ label, pools: sums.length, pages: res.pages, inWindow, deadLike: dead });
    bucketRows.push(
      `${label.padEnd(14)} pools=${String(sums.length).padStart(3)} pages=${res.pages} ` +
        `ageRange=${fmt(Math.min(...ages), 1)}..${fmt(Math.max(...ages), 1)}d inWindow=${inWindow}/${ages.length} deadLike=${dead}`,
    );
  }
  bucketRows.forEach((r) => log(r));
  const semanticsOk = bucketStats.every((b) => Number(b.pools) === 0 || Number(b.inWindow) / Math.max(1, Number(b.pools)) > 0.9);
  log(`pool_created_hour_min/max behave as pool AGE in hours: ${semanticsOk ? "yes" : "no or unclear (see raw files)"}`);

  // Baseline: do low-reserve pools appear with no age filter at all (sorted by reserve ascending)?
  const baseline = await client.megafilterAll(
    { networks: NETWORK, reserve_in_usd_max: RESERVE_MAX_USD, sort: "reserve_in_usd_asc" },
    { maxPages: 2 },
  );
  await save("megafilter-baseline-reserve-asc.json", baseline.rawPages);
  const baselineSums = baseline.pools.map((p) => summarize(p, "baseline"));
  const baselineDead = baselineSums.filter((s) => s.reserveUsd < 1);
  log(`baseline (reserve asc, no age filter): pools=${baselineSums.length} with reserve<$1: ${baselineDead.length}`);
  log(`  oldest in baseline: ${iso(Math.min(...baselineSums.map((s) => s.createdAt).filter(Boolean)))}`);
  log(`  newest in baseline: ${iso(Math.max(...baselineSums.map((s) => s.createdAt)))}`);
  baselineSums.forEach((s) => found.set(s.address, s));

  const all = [...found.values()];
  const deadCandidates = all.filter((s) => s.reserveUsd < RESERVE_MAX_USD && s.volume24hUsd === 0 && s.ageDays > 30);
  log(`unique low-reserve pools found: ${all.length}; dead-like (reserve<$${RESERVE_MAX_USD}, 24h vol 0, age>30d): ${deadCandidates.length}`);
  summary.megafilter = { buckets: bucketStats, uniquePools: all.length, deadLike: deadCandidates.length, ageSemanticsOk: semanticsOk };

  // ---------------------------------------------------------------- b. OHLCV history
  section("b. Pool OHLCV history for old low-reserve pools");
  const sample = [...deadCandidates]
    .filter((s) => s.createdAt > 0)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, 5);
  if (sample.length === 0) log("no dead-like candidates to sample: skipping history check");
  const historyReports: HistoryReport[] = [];
  for (const s of sample) {
    const h = await historyFor(s);
    historyReports.push(h);
    log(
      `${h.name.slice(0, 28).padEnd(28)} created=${h.createdAt} first=${h.firstCandle} last=${h.lastCandle} ` +
        `candles=${h.candles} pages=${h.pages} reachesCreation=${h.historyReachesCreation} ` +
        `missingStart=${fmt(h.daysMissingAtStart, 1)}d sinceLast=${fmt(h.daysSinceLastCandle, 1)}d ` +
        `peak=${fmt(h.maxClose, 6)} min=${fmt(h.minClose, 6)} last=${fmt(h.lastClose, 6)} dd=${fmt(h.drawdownFromPeakPct, 1)}% crash95=${h.crashed95}${h.error ? ` ERR=${h.error}` : ""}`,
    );
  }

  // ---------------------------------------------------------------- c. known addresses
  section("c. Known long-dead pool addresses");
  let known: string[] = [];
  if (typeof args.known === "string") known = args.known.split(",").map((s) => s.trim()).filter(Boolean);
  const knownFile = path.join(RAW, "known-pools.txt");
  try {
    const txt = await readFile(knownFile, "utf8");
    known.push(...txt.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean));
  } catch {
    /* optional file */
  }
  known = [...new Set(known)];
  const knownReports: HistoryReport[] = [];
  if (known.length === 0) {
    log("not run: no addresses supplied. Pass --known=<addr,...> or list them in data/probe/known-pools.txt.");
    log("        No addresses were invented; this check needs a source of verified dead Solana pool addresses.");
  } else {
    const pools = await client.getPools(NETWORK, known);
    log(`multi lookup returned ${pools.length}/${known.length} pools`);
    for (const p of pools) {
      const h = await historyFor({ address: p.address, name: p.name, createdAt: p.createdAt });
      knownReports.push(h);
      log(`${p.name.slice(0, 28).padEnd(28)} created=${h.createdAt} first=${h.firstCandle} last=${h.lastCandle} candles=${h.candles} reachesCreation=${h.historyReachesCreation} crash95=${h.crashed95}${h.error ? ` ERR=${h.error}` : ""}`);
    }
  }
  summary.knownPools = knownReports;

  // ---------------------------------------------------------------- d. security / holders
  section("d. Security and holder fields for sampled dead tokens");
  const securityRows: Array<Record<string, unknown>> = [];
  const tokenSample = sample.slice(0, 5);
  for (const s of tokenSample) {
    const row: Record<string, unknown> = { token: s.baseMint, pool: s.name };
    try {
      const info = await client.getTokenInfo(NETWORK, s.baseMint);
      await save(`token-info-${s.baseMint}.json`, info);
      const a = info.data?.attributes ?? {};
      row.mint_authority = a.mint_authority ?? null;
      row.freeze_authority = a.freeze_authority ?? null;
      row.is_honeypot = a.is_honeypot ?? null;
      row.gt_score = a.gt_score ?? null;
      row.holders_count = a.holders?.count ?? null;
      row.top10_pct = a.holders?.distribution_percentage?.top_10 ?? null;
      row.mapped = mapSecurity(a);
    } catch (err) {
      row.tokenInfoError = err instanceof Error ? err.message.slice(0, 120) : String(err);
    }
    try {
      const th = await client.getTopHolders(NETWORK, s.baseMint, { holders: 10 });
      await save(`top-holders-${s.baseMint}.json`, th);
      const hs = th.data?.attributes?.holders ?? [];
      row.topHolders = hs.length;
      row.topHolder1Pct = hs[0]?.percentage ?? null;
    } catch (err) {
      row.topHoldersError = err instanceof Error ? err.message.slice(0, 120) : String(err);
    }
    try {
      const trades = await client.getPoolTrades(NETWORK, s.address);
      await save(`trades-${s.address}.json`, trades);
      row.trades24h = trades.data?.length ?? 0;
    } catch (err) {
      row.tradesError = err instanceof Error ? err.message.slice(0, 120) : String(err);
    }
    securityRows.push(row);
    log(JSON.stringify(row));
  }
  summary.security = securityRows;

  // ---------------------------------------------------------------- verdict
  section("Verdict");
  const totalSampled = historyReports.length + knownReports.length;
  const goodHistory = [...historyReports, ...knownReports].filter((h) => h.historyReachesCreation && h.candles > 0).length;
  const crashSeen = [...historyReports, ...knownReports].filter((h) => h.crashed95).length;
  let verdict: "yes" | "partial" | "no";
  if (deadCandidates.length === 0) verdict = "no";
  else if (totalSampled > 0 && goodHistory >= Math.ceil(totalSampled * 0.6)) verdict = "yes";
  else verdict = "partial";

  const recommendation: Record<typeof verdict, string> = {
    yes:
      "Discover dead pools directly: megafilter reserve_in_usd_max + pool_created_hour windows, then full daily OHLCV from creation. Keep new_pools/trending snapshots as a live feed.",
    partial:
      "Megafilter returns some low-reserve pools but history or coverage is incomplete. Use megafilter age buckets as the primary source, add daily snapshots of new_pools and trending_pools to catch pools as they die, and keep a seeded address list. Flag pools without full history as survivorship-biased.",
    no:
      "Megafilter does not surface dead pools. Harvest via daily snapshots of new_pools (48h window) and trending_pools, seed addresses from token-level discovery (/onchain/tokens/multi with include_inactive_source), and accept a forward-only dataset. Treat any backtest as survivor-biased.",
  };

  log(`dead pools available via megafilter: ${verdict}`);
  log(`  dead-like pools found: ${deadCandidates.length}; sampled with OHLCV: ${totalSampled}; full history from creation: ${goodHistory}; crash of 95%+ seen: ${crashSeen}`);
  log(`recommended approach: ${recommendation[verdict]}`);
  summary.verdict = verdict;
  summary.recommendation = recommendation[verdict];
  summary.deadCandidateSamples = deadCandidates.slice(0, 20);
  await save("summary.json", summary);
  log(`\nraw samples and summary written to ${path.relative(ROOT, RAW)}/`);
}

main().catch((err) => {
  console.error("probe failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
