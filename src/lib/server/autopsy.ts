// Wallet Autopsy orchestration (server only). Real data: CoinGecko wallet trades + pool OHLCV.
// Pure maths lives in src/lib/autopsy/*.
import { COINGECKO_DEATH_CONFIG, computeFeatures, poolDeath, predictDeath, type SurvivalModel } from "@/lib/core";
import { CoinGeckoClient, CoinGeckoError } from "@/lib/coingecko";
import type { Candle, PoolRecord } from "@/lib/types";
import { prepareCandles } from "./dataset";
import {
  IMPLAUSIBLE_COST_PCT,
  QUOTE_TOKENS,
  executionCostPct,
  executionCostUsd,
  normalizeTrade,
  type RawWalletTrade,
  type Swap,
} from "@/lib/autopsy/swaps";
import { coverageNote, deadPoolCapital, weightedP7d, worstTrades, type PricedSwap, type Summary, type TokenExposure } from "@/lib/autopsy/aggregate";

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
};
const NETWORK = "solana";
const TRADE_PAGES = 3; // 3 x 300 = up to 900 trades fetched
const MAX_POOLS = 20; // pools whose death is evaluated (by capital)
const MAX_PRICED = 70; // swaps priced via minute candles (largest first)
const CONCURRENCY = 16;
const MAX_REF_GAP_SEC = 10 * 60; // each neighbouring candle must be within 10 min of the trade
/** One minute-candle request covers every priced swap of a (pool, token) whose reference falls inside it (see priceSwaps). */
const MINUTE_WINDOW_LIMIT = 1000;
const BUDGET_MS = 22_000;
/** In-memory TTL of pool metadata and daily candles (the same pool is looked up again by the next wallet that traded it). */
export const AUTOPSY_POOL_CACHE_TTL_MS = 60_000;
const POOL_CACHE_MAX = 2000;

export interface AutopsyResult {
  wallet: string;
  days: number;
  asOf: number;
  summary: Summary;
  tokens: TokenExposure[];
  trades: PricedSwap[]; // priced swaps, largest first (max 100)
  coverage: {
    fetched: number;
    fetchedTruncated: boolean; // more pages existed than we fetched
    analyzed: number;
    skipped: Record<string, number>;
    poolsEvaluated: number;
    poolsTotal: number;
    timeBudgetHit: boolean;
    note: string;
  };
  caveats: string[];
  modelVersion: string;
  source: string;
}

/**
 * Dedicated clients (the shared singleton throttles to 30 rpm): one for trades, pool metadata and daily candles, one for the
 * minute candles, each with its own limiter so the two phases run side by side. Together at most 430 requests a minute plus
 * a burst of 55 after an idle spell (the key allows 500 a minute); one autopsy needs about 30-60 requests.
 */
let client: CoinGeckoClient | null = null;
let candleClient: CoinGeckoClient | null = null;
function ag(): CoinGeckoClient {
  if (!client) client = new CoinGeckoClient({ cacheDir: null, maxRetries: 2, timeoutMs: 12_000, maxRequestsPerMinute: 200, burst: 20 });
  return client;
}
function agCandles(): CoinGeckoClient {
  if (!candleClient) candleClient = new CoinGeckoClient({ cacheDir: null, maxRetries: 2, timeoutMs: 12_000, maxRequestsPerMinute: 230, burst: 35 });
  return candleClient;
}

/** Pool metadata (pools/multi) and daily candles per pool, cached in memory for AUTOPSY_POOL_CACHE_TTL_MS. */
const metaCache = new Map<string, { at: number; rec: PoolRecord | null }>();
const dayCache = new Map<string, { at: number; p: Promise<Candle[]> }>();
const fresh = (at: number) => Date.now() - at < AUTOPSY_POOL_CACHE_TTL_MS;
function trim<K, V>(m: Map<K, V>): void {
  while (m.size > POOL_CACHE_MAX) m.delete(m.keys().next().value as K);
}
/** For tests and the comparison script. */
export function clearAutopsyCaches(): void {
  metaCache.clear();
  dayCache.clear();
}

/** Metadata of the pools, one pools/multi request per 50 uncached pools. Failures leave pools without metadata (optional). */
async function poolMeta(c: CoinGeckoClient, pools: string[]): Promise<Map<string, PoolRecord>> {
  const out = new Map<string, PoolRecord>();
  const missing: string[] = [];
  for (const p of pools) {
    const hit = metaCache.get(p);
    if (hit && fresh(hit.at)) {
      if (hit.rec) out.set(p, hit.rec);
    } else missing.push(p);
  }
  if (missing.length) {
    try {
      const got = new Map((await c.getPools(NETWORK, missing)).map((r) => [r.address, r]));
      const at = Date.now();
      for (const p of missing) {
        const rec = got.get(p) ?? null;
        metaCache.set(p, { at, rec });
        if (rec) out.set(p, rec);
      }
      trim(metaCache);
    } catch (e) {
      if (!(e instanceof CoinGeckoError)) throw e; // metadata is optional; continue without
    }
  }
  return out;
}

/** Up to 200 daily candles of the pool priced in `token` (cached; failed fetches are not). */
function dailyCandles(c: CoinGeckoClient, pool: string, token: string, now: number): Promise<Candle[]> {
  const key = `${pool}|${token}`;
  const hit = dayCache.get(key);
  if (hit && fresh(hit.at)) return hit.p;
  const p = c.getPoolOhlcv(NETWORK, pool, "day", { token, limit: 200, maxPages: 1, fromTs: now - 200 * 86_400, ttlSec: 0 }).then((o) => o.candles);
  dayCache.set(key, { at: Date.now(), p });
  p.catch(() => {
    if (dayCache.get(key)?.p === p) dayCache.delete(key);
  });
  trim(dayCache);
  return p;
}

/**
 * Market reference of a swap from minute candles (ascending): mean of the last close before the trade's minute and the first
 * open after it, both within MAX_REF_GAP_SEC, considering only candles up to minute + 10 min (what a request ending there
 * returns). null when either side is missing.
 */
export function minuteReference(candles: Candle[], minute: number): number | null {
  let prev: Candle | undefined;
  let next: Candle | undefined;
  for (const k of candles) {
    if (k.t > minute + MAX_REF_GAP_SEC) break;
    if (k.t < minute) prev = k;
    else if (k.t > minute && !next) next = k;
  }
  if (!prev || !next || !(prev.c > 0) || !(next.o > 0) || minute - prev.t > MAX_REF_GAP_SEC || next.t - minute > MAX_REF_GAP_SEC) return null;
  return (prev.c + next.o) / 2;
}

/**
 * Which swaps a minute-candle response ending at minute M + 10 min fully covers: every swap at or before M whose previous
 * candle is inside the response, i.e. the response reaches back before the swap's minute, or holds the whole history (fewer
 * rows than requested).
 */
export function windowCovers(rawRows: number, limit: number, oldestT: number | undefined, minute: number): boolean {
  return rawRows < limit || (oldestT !== undefined && oldestT < minute);
}

async function mapLimit<T>(items: T[], n: number, deadline: number, fn: (x: T) => Promise<void>): Promise<boolean> {
  let i = 0;
  let hit = false;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        if (Date.now() > deadline) {
          hit = true;
          return;
        }
        await fn(items[i++]);
      }
    }),
  );
  return hit;
}

interface WalletTradesPage {
  data: { attributes: RawWalletTrade }[];
  meta?: { next_cursor?: string | null };
}

export async function buildAutopsy(wallet: string, days: number, model: SurvivalModel, opts: { asOf?: number } = {}): Promise<AutopsyResult> {
  const started = Date.now();
  const deadline = started + BUDGET_MS;
  const c = ag();
  // asOf (unix s): the window's end; only scripts/autopsy-compare.ts sets it (to replay a run against the same window).
  const now = opts.asOf ?? Math.floor(started / 1000);
  const from = now - Math.min(30, days) * 86_400;
  const skipped: Record<string, number> = {};
  const skip = (r: string, n = 1): void => {
    skipped[r] = (skipped[r] ?? 0) + n;
  };

  // 1. wallet trades (CoinGecko, <=30d window)
  const raw: RawWalletTrade[] = [];
  let cursor: string | undefined;
  let truncated = false;
  for (let p = 0; p < TRADE_PAGES; p++) {
    const page = await c.get<WalletTradesPage>(
      `/onchain/networks/${NETWORK}/wallets/${encodeURIComponent(wallet)}/trades`,
      { from, to: now, per_page: 300, cursor },
      { ttlSec: 0 },
    );
    for (const d of page.data ?? []) raw.push(d.attributes);
    cursor = page.meta?.next_cursor ?? undefined;
    if (!cursor) break;
    if (p === TRADE_PAGES - 1) truncated = true;
  }
  const swaps: Swap[] = [];
  for (const r of raw) {
    const s = normalizeTrade(r);
    if (typeof s === "string") skip(s);
    else swaps.push(s);
  }

  // 2-4 run side by side: pool metadata (pools/multi) and daily candles for the death check on one client, minute candles
  // for the market reference on the other. Nothing waits for a phase it does not need.
  const usdByPool = new Map<string, number>();
  for (const s of swaps) usdByPool.set(s.pool, (usdByPool.get(s.pool) ?? 0) + s.usd);
  const poolsRanked = [...usdByPool.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
  const evalPools = poolsRanked.slice(0, MAX_POOLS);
  const metaP = poolMeta(c, evalPools);

  const poolToken = new Map<string, string>(); // pool -> traded token (most USD)
  const tokUsd = new Map<string, number>();
  for (const s of swaps) {
    const k = `${s.pool}|${s.token}`;
    tokUsd.set(k, (tokUsd.get(k) ?? 0) + s.usd);
  }
  for (const [k] of [...tokUsd.entries()].sort((a, b) => b[1] - a[1])) {
    const [pool, token] = k.split("|");
    if (!poolToken.has(pool)) poolToken.set(pool, token);
  }

  // 3. per pool/token: daily candles -> death + model + last price
  interface Life { died: boolean | null; deathT: number | null; cause: string | null; p7d: number | null; p30d: number | null; price: number | null; lastCandleT: number | null }
  const life = new Map<string, Life>();
  const deathPhase = mapLimit(evalPools, CONCURRENCY, deadline, async (pool) => {
    const token = poolToken.get(pool) as string;
    try {
      const candles = await dailyCandles(c, pool, token, now);
      if (!candles.length) {
        life.set(pool, { died: null, deathT: null, cause: null, p7d: null, p30d: null, price: null, lastCandleT: null });
        return;
      }
      const m = (await metaP).get(pool);
      const first = candles[0].t;
      const rec: PoolRecord = {
        address: pool,
        name: m?.name ?? pool,
        dex: m?.dex ?? "unknown",
        baseToken: m?.baseToken ?? { address: token, symbol: "" },
        quoteToken: m?.quoteToken ?? { address: "", symbol: "" },
        createdAt: m?.createdAt && m.createdAt > 0 ? m.createdAt : first,
        reserveUsd: m?.reserveUsd ?? 0,
        volume24hUsd: m?.volume24hUsd ?? 0,
        candles: prepareCandles(candles, now),
      };
      const last = candles[candles.length - 1];
      let d = null as ReturnType<typeof poolDeath> | null;
      if (rec.candles.length) d = poolDeath(rec, { asOf: now, config: COINGECKO_DEATH_CONFIG });
      let p7d: number | null = null;
      let p30d: number | null = null;
      if (d && !d.died && rec.candles.length >= 2 && rec.reserveUsd > 0 && !QUOTE_TOKENS.has(token)) {
        const pr = predictDeath(model, computeFeatures(rec, now));
        p7d = pr.p7d;
        p30d = pr.p30d;
      }
      life.set(pool, { died: d ? d.died : null, deathT: d?.deathT ?? null, cause: d?.cause ?? null, p7d, p30d, price: last.c, lastCandleT: last.t });
    } catch (e) {
      if (!(e instanceof CoinGeckoError)) throw e;
      life.set(pool, { died: null, deathT: null, cause: null, p7d: null, p30d: null, price: null, lastCandleT: null });
    }
  });

  // 4. market reference price for the largest swaps (minute candles around the trade). One request per (pool, token)
  // window instead of one per swap: a response ending 10 min after the latest unpriced swap's minute prices every swap of the
  // same pool and token it reaches back past (windowCovers); the reference is the same function of the candle series as a
  // per-swap request ending 10 min after that swap's minute (before_timestamp is inclusive). A failed window falls back to
  // per-swap requests, so an error costs only the swaps whose own request fails.
  const priced: PricedSwap[] = [];
  const candidates = swaps.filter((s) => poolToken.get(s.pool) !== undefined).sort((a, b) => b.usd - a.usd);
  const half = Math.floor(MAX_PRICED / 2); // stratified: largest buys and largest sells, so one side cannot dominate
  const bs = candidates.filter((x) => x.side === "buy");
  const ss = candidates.filter((x) => x.side === "sell");
  const toPrice = [...bs.slice(0, Math.max(half, MAX_PRICED - ss.length)), ...ss.slice(0, Math.max(half, MAX_PRICED - bs.length))].slice(0, MAX_PRICED).sort((a, b) => b.usd - a.usd);
  skip("not_priced_cap", Math.max(0, candidates.length - toPrice.length));
  const priceOne = (s: Swap, ref: number | null) => {
    if (ref === null) return skip("no_price_data");
    const pct = executionCostPct(s.side, s.execPriceUsd, ref);
    if (Math.abs(pct) > IMPLAUSIBLE_COST_PCT) return skip("implausible_vs_reference");
    priced.push({ ...s, refPriceUsd: ref, costUsd: executionCostUsd(s.side, s.tokenAmount, s.execPriceUsd, ref), costPct: pct });
  };
  const cc = agCandles();
  const groups = new Map<string, Swap[]>();
  for (const s of toPrice) groups.set(`${s.pool}|${s.token}`, [...(groups.get(`${s.pool}|${s.token}`) ?? []), s]);
  let windowHit = false;
  const pricePhase = mapLimit([...groups.values()], CONCURRENCY, deadline, async (group) => {
    let left = [...group].sort((a, b) => b.t - a.t);
    while (left.length) {
      if (Date.now() > deadline) {
        windowHit = true;
        return;
      }
      const s0 = left[0];
      const top = Math.floor(s0.t / 60) * 60;
      let o: Awaited<ReturnType<CoinGeckoClient["getPoolOhlcv"]>>;
      try {
        o = await cc.getPoolOhlcv(NETWORK, s0.pool, "minute", { token: s0.token, limit: MINUTE_WINDOW_LIMIT, maxPages: 1, toTs: top + MAX_REF_GAP_SEC, ttlSec: 0 });
      } catch (e) {
        if (!(e instanceof CoinGeckoError)) throw e;
        // Fallback: the original per-swap request (14 candles ending 10 min after the swap's minute) for each swap left.
        for (const s of left) {
          if (Date.now() > deadline) {
            windowHit = true;
            return;
          }
          const minute = Math.floor(s.t / 60) * 60;
          try {
            const one = await cc.getPoolOhlcv(NETWORK, s.pool, "minute", { token: s.token, limit: 14, maxPages: 1, toTs: minute + MAX_REF_GAP_SEC, ttlSec: 0 });
            priceOne(s, minuteReference(one.candles, minute));
          } catch (e2) {
            if (!(e2 instanceof CoinGeckoError)) throw e2;
            skip("no_price_data");
          }
        }
        return;
      }
      const rows = o.firstPage?.data?.attributes?.ohlcv_list?.length ?? 0;
      const oldest = o.candles[0]?.t;
      const rest: Swap[] = [];
      for (const s of left) {
        const minute = Math.floor(s.t / 60) * 60;
        if (s === s0 || windowCovers(rows, MINUTE_WINDOW_LIMIT, oldest, minute)) priceOne(s, minuteReference(o.candles, minute));
        else rest.push(s);
      }
      left = rest;
    }
  });
  const [hit1, hit2a] = await Promise.all([deathPhase, pricePhase]);
  const hit2 = hit2a || windowHit;
  let budgetHit = hit1;
  const meta = await metaP;
  const symbols = new Map<string, string>();
  for (const p of meta.values()) {
    symbols.set(p.baseToken.address, p.baseToken.symbol);
    symbols.set(p.quoteToken.address, p.quoteToken.symbol);
  }
  // Same order as a per-swap run sorted by size (sums below do not depend on which request finished first).
  priced.sort((a, b) => b.usd - a.usd || a.t - b.t);
  budgetHit = budgetHit || hit2;
  // swaps not reached because of the deadline
  const reached = priced.length + (skipped.no_price_data ?? 0) + (skipped.implausible_vs_reference ?? 0);
  if (hit2 && toPrice.length > reached) skip("time_budget", toPrice.length - reached);
  const orphan = swaps.length - candidates.length;
  if (orphan > 0) skip("no_pool", orphan);

  // 5. per-token table (all fetched swaps, not just priced ones)
  const byKey = new Map<string, TokenExposure>();
  for (const s of swaps) {
    const key = `${s.pool}|${s.token}`;
    let t = byKey.get(key);
    if (!t) {
      const l = life.get(s.pool);
      t = {
        token: s.token,
        symbol: symbols.get(s.token) || `${s.token.slice(0, 4)}…`,
        pool: s.pool,
        dex: meta.get(s.pool)?.dex ?? s.dex,
        buys: 0, sells: 0, boughtUsd: 0, soldUsd: 0, boughtTokens: 0, soldTokens: 0, costUsd: 0,
        died: l?.died ?? null, deathT: l?.deathT ?? null, deathCause: l?.cause ?? null,
        p7d: l?.p7d ?? null, p30d: l?.p30d ?? null, priceUsd: l?.price ?? null, openTokens: 0, openValueUsd: 0,
      };
      byKey.set(key, t);
    }
    if (s.side === "buy") { t.buys++; t.boughtUsd += s.usd; t.boughtTokens += s.tokenAmount; }
    else { t.sells++; t.soldUsd += s.usd; t.soldTokens += s.tokenAmount; }
  }
  for (const p of priced) {
    const t = byKey.get(`${p.pool}|${p.token}`);
    if (t) t.costUsd += p.costUsd;
  }
  const tokens = [...byKey.values()];
  for (const t of tokens) {
    t.openTokens = Math.max(0, t.boughtTokens - t.soldTokens);
    // Dead pools are marked at 0; otherwise last daily close.
    t.openValueUsd = t.died ? 0 : t.priceUsd != null ? t.openTokens * t.priceUsd : 0;
  }
  tokens.sort((a, b) => b.boughtUsd + b.soldUsd - (a.boughtUsd + a.soldUsd));

  // 6. summary
  const deathT = new Map<string, number | null>();
  for (const [pool, l] of life) deathT.set(pool, l.died ? (l.deathT ?? 0) : null);
  const { boughtUsd, deadUsd } = deadPoolCapital(swaps.filter((s) => s.side === "buy" && life.has(s.pool)), deathT);
  const totalCost = priced.reduce((a, p) => a + p.costUsd, 0);
  const pricedVol = priced.reduce((a, p) => a + p.usd, 0);
  const summary: Summary = {
    swapsFetched: raw.length,
    swapsAnalyzed: priced.length,
    volumeUsd: pricedVol,
    totalCostUsd: totalCost,
    adverseCostUsd: priced.reduce((a, p) => a + Math.max(0, p.costUsd), 0),
    favorableUsd: priced.reduce((a, p) => a + Math.max(0, -p.costUsd), 0),
    medianCostPct: median(priced.map((p) => p.costPct)),
    costBps: pricedVol > 0 ? (totalCost / pricedVol) * 1e4 : 0,
    worst: worstTrades(priced, 5),
    capitalBoughtUsd: boughtUsd,
    capitalIntoDeadPoolsUsd: deadUsd,
    pctCapitalIntoDeadPools: boughtUsd > 0 ? (deadUsd / boughtUsd) * 100 : 0,
    openValueUsd: tokens.reduce((a, t) => a + t.openValueUsd, 0),
    openWeightedP7d: weightedP7d(tokens),
  };
  const caveats = [
    "Window flows only: 'open positions' = tokens bought minus sold inside the window; earlier holdings, transfers and airdrops are not seen.",
    "Execution price is CoinGecko's price implied by the swap (includes pool fee and impact). Market reference = mean of the last 1-minute close before the trade's minute and the first 1-minute open after it (each within 10 min) in the same pool, which cancels linear drift; trades without candles on both sides are skipped. Minute-to-minute volatility adds noise to each trade; the total is the unbiased sum, individual trades are not exact. A negative total means the wallet's fills were on average better than the surrounding market (e.g. selling into a spike), which this method cannot distinguish from luck; read the adverse-cost and median columns, not just the net.",
    `Trades whose cost vs reference exceeds ${IMPLAUSIBLE_COST_PCT}% are excluded as reference mismatches (stale or illiquid candles), not counted as slippage.`,
    "Only the largest swaps by USD are priced against minute candles (call budget); the per-token table covers all fetched swaps.",
    "Death uses the same detector as the trained model (COINGECKO_DEATH_CONFIG) on up to 200 days of daily candles of the pool the wallet traded; a death after a buy counts as capital in a dead pool. Dead pools' open positions are marked at 0.",
    "p7d/p30d use the live trained model with default security features (holder/authority data not fetched here).",
  ];
  if (summary.capitalBoughtUsd > 0 && evalPools.length < poolsRanked.length) {
    caveats.push(`Death was evaluated for the top ${evalPools.length} of ${poolsRanked.length} pools by volume; the rest are not in the dead-pool percentage.`);
  }
  return {
    wallet,
    days,
    asOf: now,
    summary,
    tokens,
    trades: priced.sort((a, b) => b.usd - a.usd).slice(0, 100),
    coverage: {
      fetched: raw.length,
      fetchedTruncated: truncated,
      analyzed: priced.length,
      skipped,
      poolsEvaluated: life.size,
      poolsTotal: poolsRanked.length,
      timeBudgetHit: budgetHit,
      note: coverageNote(priced.length, raw.length, truncated, skipped),
    },
    caveats,
    modelVersion: model.modelVersion,
    source: "CoinGecko onchain: wallets/{address}/trades, pools/multi, pool OHLCV (day, minute)",
  };
}
