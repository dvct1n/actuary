// Full daily OHLCV history of one pool for the Risk Card's dead / silent check, paged back to pool creation.
import { CoinGeckoClient, mergeCandles } from "@/lib/coingecko";
import { DAY } from "@/lib/core";
import type { Candle } from "@/lib/types";

/**
 * Stride between page boundaries, days. One daily OHLCV page returns about 182-183 days (observed on the live API),
 * so consecutive pages requested 180 days apart overlap and leave no gap.
 */
export const HISTORY_PAGE_DAYS = 180;
/** At most this many pages (about 4 years): older pools are checked on their last HISTORY_MAX_PAGES x 180 days. */
export const HISTORY_MAX_PAGES = 8;
/** Pages older than the newest one do not change, so they are cached in memory for this long. */
export const HISTORY_CACHE_TTL_SEC = 6 * 3600;
const HISTORY_CACHE_MAX = 500;

export interface PoolHistory {
  /** Raw daily candles (t = bar open), oldest first, deduplicated. */
  candles: Candle[];
  /** Start of the period checked (unix s): pool creation when complete, else the oldest page boundary. */
  fromT: number;
  /** true when the pages reach back to pool creation (or the API ran out of older data). */
  complete: boolean;
  /** OHLCV requests sent for this call (0 extra pages when the older pages came from the cache). */
  requests: number;
  cached: boolean;
}

/** Fetches one page: up to ~182 daily candles opened before `beforeTs` (latest when undefined). */
export type FetchPage = (beforeTs: number | undefined) => Promise<Candle[]>;

interface CacheEntry {
  older: Candle[];
  fromT: number;
  complete: boolean;
  fetchedAt: number;
}
const cache = new Map<string, CacheEntry>();

/** For tests. */
export function clearPoolHistoryCache(): void {
  cache.clear();
}

/** Number of pages needed to reach createdAt from now (1..HISTORY_MAX_PAGES); unknown createdAt -> the cap. */
export function pagesNeeded(createdAt: number, now: number): { pages: number; reachesStart: boolean } {
  if (!(createdAt > 0) || createdAt > now) return { pages: createdAt > now ? 1 : HISTORY_MAX_PAGES, reachesStart: createdAt > now };
  const need = Math.max(1, Math.ceil((now - createdAt) / (HISTORY_PAGE_DAYS * DAY)));
  return { pages: Math.min(need, HISTORY_MAX_PAGES), reachesStart: need <= HISTORY_MAX_PAGES };
}

/**
 * Pages the pool's daily candles back to its creation (at most HISTORY_MAX_PAGES pages, fetched in parallel).
 * The newest page is always fetched fresh; older pages are cached per pool and side for HISTORY_CACHE_TTL_SEC.
 */
export async function fetchPoolHistory(
  key: string,
  createdAt: number,
  now: number,
  fetchPage: FetchPage,
): Promise<PoolHistory> {
  const hit = cache.get(key);
  if (hit && now - hit.fetchedAt <= HISTORY_CACHE_TTL_SEC && now - hit.fetchedAt >= 0) {
    const latest = await fetchPage(undefined);
    return { candles: mergeCandles(hit.older, latest), fromT: hit.fromT, complete: hit.complete, requests: 1, cached: true };
  }
  const { pages, reachesStart } = pagesNeeded(createdAt, now);
  const befores = Array.from({ length: pages }, (_, k) => (k === 0 ? undefined : now - k * HISTORY_PAGE_DAYS * DAY));
  const got = await Promise.all(befores.map((b) => fetchPage(b)));
  // Defensive gap check: a full page whose oldest candle is newer than the next page's boundary, while the next page
  // still has data, would leave days unseen. Stop the history there.
  let used = got.length;
  for (let k = 1; k < got.length; k++) {
    const prev = got[k - 1];
    if (prev.length >= HISTORY_PAGE_DAYS && got[k].length && prev[0].t > (befores[k] as number)) {
      used = k;
      break;
    }
  }
  const kept = got.slice(0, used);
  const candles = mergeCandles(...kept);
  const lastPage = kept[kept.length - 1];
  // The API ran out of older data when the oldest page is empty or not full.
  const ranOut = used > 1 ? lastPage.length < HISTORY_PAGE_DAYS : got[0].length < HISTORY_PAGE_DAYS;
  const complete = used === got.length && (reachesStart || ranOut);
  const oldestBoundary = used > 1 ? (befores[used - 1] as number) - HISTORY_PAGE_DAYS * DAY : now - HISTORY_PAGE_DAYS * DAY;
  const firstT = candles.length ? candles[0].t : now;
  const fromT = complete ? Math.min(firstT, createdAt > 0 ? createdAt : firstT) : Math.min(firstT, oldestBoundary);
  if (used > 1) {
    if (cache.size >= HISTORY_CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, { older: mergeCandles(...kept.slice(1)), fromT, complete, fetchedAt: now });
  }
  return { candles, fromT, complete, requests: got.length, cached: false };
}

let historyClient: CoinGeckoClient | null = null;
/**
 * Client for the history pages. The pages are independent, so they go out in parallel; this client allows 240
 * requests per minute (as the hedge client does) so that 2-8 pages do not queue behind the shared 30/min limiter.
 */
export function getHistoryClient(): CoinGeckoClient {
  if (!historyClient) historyClient = new CoinGeckoClient({ cacheDir: null, maxRetries: 2, timeoutMs: 20_000, maxRequestsPerMinute: 240, burst: 10 });
  return historyClient;
}
