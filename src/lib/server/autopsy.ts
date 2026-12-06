// Wallet Autopsy orchestration (server only). Real data: CoinGecko wallet trades + pool OHLCV.
// Pure maths lives in src/lib/autopsy/*.
import { COINGECKO_DEATH_CONFIG, computeFeatures, poolDeath, predictDeath, type SurvivalModel } from "@/lib/core";
import { CoinGeckoClient, CoinGeckoError } from "@/lib/coingecko";
import type { PoolRecord } from "@/lib/types";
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
import { deadPoolCapital, weightedP7d, worstTrades, type PricedSwap, type Summary, type TokenExposure } from "@/lib/autopsy/aggregate";

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
};
const NETWORK = "solana";
const TRADE_PAGES = 3; // 3 x 300 = up to 900 trades fetched
const MAX_POOLS = 20; // pools whose death is evaluated (by capital)
const MAX_PRICED = 70; // swaps priced via minute candles (largest first)
const CONCURRENCY = 8;
const MAX_REF_GAP_SEC = 10 * 60; // each neighbouring candle must be within 10 min of the trade
const BUDGET_MS = 22_000;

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

/** A dedicated client: key has 500 rpm; the shared singleton throttles to 30 rpm which is too slow here. */
let client: CoinGeckoClient | null = null;
function ag(): CoinGeckoClient {
  if (!client) client = new CoinGeckoClient({ cacheDir: null, maxRetries: 2, timeoutMs: 12_000, maxRequestsPerMinute: 450 });
  return client;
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

export async function buildAutopsy(wallet: string, days: number, model: SurvivalModel): Promise<AutopsyResult> {
  const started = Date.now();
  const deadline = started + BUDGET_MS;
  const c = ag();
  const now = Math.floor(started / 1000);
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

  // 2. pool metadata (one multi call per 50 pools)
  const usdByPool = new Map<string, number>();
  for (const s of swaps) usdByPool.set(s.pool, (usdByPool.get(s.pool) ?? 0) + s.usd);
  const poolsRanked = [...usdByPool.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
  const evalPools = poolsRanked.slice(0, MAX_POOLS);
  const meta = new Map<string, PoolRecord>();
  try {
    for (const p of await c.getPools(NETWORK, evalPools, { ttlSec: 60 })) meta.set(p.address, p);
  } catch (e) {
    if (!(e instanceof CoinGeckoError)) throw e; // metadata is optional; continue without
  }
  const symbols = new Map<string, string>();
  for (const p of meta.values()) {
    symbols.set(p.baseToken.address, p.baseToken.symbol);
    symbols.set(p.quoteToken.address, p.quoteToken.symbol);
  }

  // 3. per pool/token: daily candles -> death + model + last price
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
  interface Life { died: boolean | null; deathT: number | null; cause: string | null; p7d: number | null; p30d: number | null; price: number | null; lastCandleT: number | null }
  const life = new Map<string, Life>();
  let budgetHit = await mapLimit(evalPools, CONCURRENCY, deadline, async (pool) => {
    const token = poolToken.get(pool) as string;
    try {
      const o = await c.getPoolOhlcv(NETWORK, pool, "day", { token, limit: 200, maxPages: 1, fromTs: now - 200 * 86_400, ttlSec: 0 });
      if (!o.candles.length) {
        life.set(pool, { died: null, deathT: null, cause: null, p7d: null, p30d: null, price: null, lastCandleT: null });
        return;
      }
      const m = meta.get(pool);
      const first = o.candles[0].t;
      const rec: PoolRecord = {
        address: pool,
        name: m?.name ?? pool,
        dex: m?.dex ?? "unknown",
        baseToken: m?.baseToken ?? { address: token, symbol: "" },
        quoteToken: m?.quoteToken ?? { address: "", symbol: "" },
        createdAt: m?.createdAt && m.createdAt > 0 ? m.createdAt : first,
        reserveUsd: m?.reserveUsd ?? 0,
        volume24hUsd: m?.volume24hUsd ?? 0,
        candles: prepareCandles(o.candles, now),
      };
      const last = o.candles[o.candles.length - 1];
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

  // 4. market reference price for the largest swaps (prior 1-minute candle close)
  const priced: PricedSwap[] = [];
  const candidates = swaps.filter((s) => poolToken.get(s.pool) !== undefined).sort((a, b) => b.usd - a.usd);
  const half = Math.floor(MAX_PRICED / 2); // stratified: largest buys and largest sells, so one side cannot dominate
  const bs = candidates.filter((x) => x.side === "buy");
  const ss = candidates.filter((x) => x.side === "sell");
  const toPrice = [...bs.slice(0, Math.max(half, MAX_PRICED - ss.length)), ...ss.slice(0, Math.max(half, MAX_PRICED - bs.length))].slice(0, MAX_PRICED).sort((a, b) => b.usd - a.usd);
  skip("not_priced_cap", Math.max(0, candidates.length - toPrice.length));
  const hit2 = await mapLimit(toPrice, CONCURRENCY, deadline, async (s) => {
    const minute = Math.floor(s.t / 60) * 60;
    try {
      // Candles up to 10 min after the trade's minute (ascending); reference = mean of the last close
      // before the trade's minute and the first open after it, which cancels linear price drift.
      const o = await c.getPoolOhlcv(NETWORK, s.pool, "minute", { token: s.token, limit: 14, maxPages: 1, toTs: minute + 600, ttlSec: 0 });
      let prev: (typeof o.candles)[number] | undefined;
      let next: (typeof o.candles)[number] | undefined;
      for (const k of o.candles) {
        if (k.t < minute) prev = k;
        else if (k.t > minute && !next) next = k;
      }
      if (!prev || !next || !(prev.c > 0) || !(next.o > 0) || minute - prev.t > MAX_REF_GAP_SEC || next.t - minute > MAX_REF_GAP_SEC) return skip("no_price_data");
      const ref = (prev.c + next.o) / 2;
      const pct = executionCostPct(s.side, s.execPriceUsd, ref);
      if (Math.abs(pct) > IMPLAUSIBLE_COST_PCT) return skip("implausible_vs_reference");
      priced.push({ ...s, refPriceUsd: ref, costUsd: executionCostUsd(s.side, s.tokenAmount, s.execPriceUsd, ref), costPct: pct });
    } catch (e) {
      if (!(e instanceof CoinGeckoError)) throw e;
      skip("no_price_data");
    }
  });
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
  const skippedTotal = Object.values(skipped).reduce((a, b) => a + b, 0);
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
      note: `Analyzed ${priced.length} of ${raw.length} swaps${truncated ? " (wallet has more; only the newest were fetched)" : ""}; ${skippedTotal} skipped${Object.keys(skipped).length ? ": " + Object.entries(skipped).filter(([, v]) => v > 0).map(([k, v]) => `${v} ${k.replace(/_/g, " ")}`).join(", ") : ""}.`,
    },
    caveats,
    modelVersion: model.modelVersion,
    source: "CoinGecko onchain: wallets/{address}/trades, pools/multi, pool OHLCV (day, minute)",
  };
}
