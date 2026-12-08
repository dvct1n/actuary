// Per-instance response cache for the live API routes: many judges opening the same example pool at once should cost
// one set of CoinGecko / Jupiter requests, not one per visitor. Three properties:
//   - fresh for ttlMs: callers get the cached value;
//   - in-flight dedup: concurrent callers with the same key share one computation;
//   - stale-if-error: when a refresh fails (quota, upstream 5xx, timeout), a value up to staleMs old is served instead,
//     marked stale, so the page still shows the last good result.
// Only successful values are stored. A bounded Map in insertion order evicts the oldest entry.

export interface CacheResult<T> {
  value: T;
  /** Unix ms when the value was computed. */
  computedAt: number;
  /** "fresh": computed now or within ttl; "hit": served from cache; "stale": refresh failed, older value served. */
  status: "fresh" | "hit" | "stale";
  /** The refresh error message, when status is "stale". */
  staleReason?: string;
  /** false: an incomplete result (keep() said no). It is returned and shared with concurrent callers but not stored,
   * so the next request recomputes; cdnHeaders makes it no-store. */
  stored?: boolean;
}

interface Entry<T> {
  value: T;
  at: number;
}

export class ResponseCache<T> {
  private readonly done = new Map<string, Entry<T>>();
  private readonly inflight = new Map<string, Promise<Entry<T>>>();

  constructor(
    private readonly ttlMs: number,
    private readonly staleMs: number,
    private readonly maxEntries = 300,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * @param isCacheableError errors for which a stale value may be served (default: all). Bad input / not found: false.
   * @param keep whether a computed value is complete enough to store (default: always). An incomplete value is still
   *   returned, but the next request recomputes, and a stored older value is not replaced by it.
   */
  async get(
    key: string,
    compute: () => Promise<T>,
    isCacheableError: (e: unknown) => boolean = () => true,
    keep: (v: T) => boolean = () => true,
  ): Promise<CacheResult<T>> {
    const hit = this.done.get(key);
    const t = this.now();
    if (hit && t - hit.at < this.ttlMs) return { value: hit.value, computedAt: hit.at, status: "hit" };
    let p = this.inflight.get(key);
    const mine = !p;
    if (!p) {
      p = compute().then((value) => ({ value, at: this.now() }));
      this.inflight.set(key, p);
      p.then(
        (e) => {
          if (!keep(e.value)) return;
          this.done.delete(key);
          this.done.set(key, e);
          while (this.done.size > this.maxEntries) this.done.delete(this.done.keys().next().value as string);
        },
        () => undefined,
      ).finally(() => this.inflight.delete(key));
    }
    try {
      const e = await p;
      const stored = keep(e.value);
      return { value: e.value, computedAt: e.at, status: mine ? "fresh" : "hit", ...(stored ? {} : { stored: false }) };
    } catch (err) {
      // Bad input / not found are answers, not outages: rethrow so the route returns 400 / 404.
      const prev = this.done.get(key);
      if (prev && isCacheableError(err) && this.now() - prev.at < this.staleMs) {
        return { value: prev.value, computedAt: prev.at, status: "stale", staleReason: err instanceof Error ? err.message : String(err) };
      }
      throw err;
    }
  }

  /** For tests. */
  size(): number {
    return this.done.size;
  }
}

/**
 * Headers for a successful GET. The Vercel CDN (Vercel-CDN-Cache-Control, consumed by Vercel and never sent on) serves
 * repeats for sMaxAge s, serves a stale copy while it refreshes, and a stale copy for up to 30 min if the function errors.
 * Browsers get must-revalidate, so they never run their own stale-while-revalidate on these responses.
 */
export function cdnHeaders(sMaxAgeSec: number, swrSec: number, r?: Pick<CacheResult<unknown>, "status" | "computedAt" | "stored">): Record<string, string> {
  const h: Record<string, string> = {};
  if (r?.status === "stale" || r?.stored === false) {
    // A stale fallback or an incomplete result is not cached at the CDN, so the next visitor triggers a new refresh.
    h["cache-control"] = "no-store";
  } else {
    h["cache-control"] = "public, max-age=0, must-revalidate";
    h["vercel-cdn-cache-control"] = `max-age=${sMaxAgeSec}, stale-while-revalidate=${swrSec}, stale-if-error=1800`;
  }
  if (r) {
    h["x-actuary-cache"] = r.status;
    h["x-actuary-computed-at"] = new Date(r.computedAt).toISOString();
  }
  return h;
}

/** A CoinGecko failure in words a visitor can act on; keeps the HTTP status, never the upstream URL or body. */
export function upstreamMessage(status: number): string {
  if (status === 429) return `CoinGecko is rate-limiting requests right now (HTTP 429). Please try again in a minute.`;
  if (status === 401 || status === 403) return `CoinGecko rejected the server's data request (HTTP ${status}). Live data is unavailable; the backtester and survival curves still work.`;
  if (status === 0) return "Could not reach CoinGecko (network error or timeout). Please try again in a minute.";
  if (status >= 500) return `CoinGecko returned a server error (HTTP ${status}). Please try again in a minute.`;
  return `CoinGecko request failed (HTTP ${status}).`;
}
