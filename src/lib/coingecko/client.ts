// Typed CoinGecko Pro client for onchain (GeckoTerminal-backed) endpoints.
// Works in Node 22 scripts and Next.js route handlers. In the browser the file cache
// is disabled (no node:fs) and the API key is never expected to be present.
//
// Endpoint reference: ./ENDPOINTS.md

import type { Candle, PoolRecord, SecurityFlags } from "../types";
import type {
  JsonApiListResponse,
  JsonApiPool,
  NetworksResponse,
  OhlcvResponse,
  PoolTokenInfoResponse,
  SimpleTokenPriceResponse,
  TokenInfoResponse,
  TopHoldersResponse,
  TradesResponse,
  IncludedResource,
} from "./api";
import { indexIncluded, mapPool, mapSecurity, mergeCandles, parseOhlcvPage, type IncludedIndex } from "./mapping";

export const COINGECKO_BASE_URL = "https://pro-api.coingecko.com/api/v3";
export const API_KEY_HEADER = "x-cg-pro-api-key";

export type QueryValue = string | number | boolean | null | undefined;
export type Query = Record<string, QueryValue>;

export class CoinGeckoError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
  ) {
    super(message);
    this.name = "CoinGeckoError";
  }
}

export interface CoinGeckoClientOptions {
  /** Defaults to env COINGECKO_API_KEY, then the .env.local file (Node only). */
  apiKey?: string;
  baseUrl?: string;
  /** Global request ceiling. Default env COINGECKO_MAX_RPM or 30. */
  maxRequestsPerMinute?: number;
  /** Requests that may start at once after an idle spell (token bucket; see RateLimiter). Default 1 (plain spacing). */
  burst?: number;
  /** Retries on 429, 5xx and network errors. Default 5. */
  maxRetries?: number;
  /** Directory for the URL-keyed response cache. null disables. Default data/cache (Node only). */
  cacheDir?: string | null;
  /** Default TTL for cached responses, seconds. Default 6h. Use Infinity for immutable history. */
  cacheTtlSec?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface RequestOptions {
  /** Override the cache TTL for this call. 0 disables caching for this call. */
  ttlSec?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** True only in a Node-like runtime without a window (scripts, route handlers). */
export function isNodeRuntime(): boolean {
  return typeof process !== "undefined" && !!process.versions?.node && typeof window === "undefined";
}

/** Read COINGECKO_API_KEY from process.env, then from .env.local at the project root (Node only). */
export async function resolveApiKey(explicit?: string): Promise<string | undefined> {
  if (explicit) return explicit;
  if (!isNodeRuntime()) return undefined;
  if (process.env.COINGECKO_API_KEY) return process.env.COINGECKO_API_KEY;
  try {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const raw = await fs.readFile(path.join(process.cwd(), ".env.local"), "utf8");
    const m = raw.match(/^\s*COINGECKO_API_KEY\s*=\s*(.*)\s*$/m);
    const v = m?.[1]?.trim().replace(/^["']|["']$/g, "");
    return v || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Token-spacing limiter: reserves a start slot so concurrent callers queue fairly. With burst > 1 it is a token bucket: after
 * an idle spell up to `burst` requests start at once, then one per interval (so any window of a minute holds at most
 * burst - 1 + 60 000 / interval requests). burst = 1 (default) is plain spacing.
 */
export class RateLimiter {
  private nextAt = 0;
  constructor(
    private readonly minIntervalMs: number,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
    private readonly burst = 1,
  ) {}

  async take(): Promise<void> {
    const t = this.now();
    const at = Math.max(t - (Math.max(1, this.burst) - 1) * this.minIntervalMs, this.nextAt);
    this.nextAt = at + this.minIntervalMs;
    const wait = at - t;
    if (wait > 0) await this.sleep(wait);
  }
}

export function buildUrl(baseUrl: string, path: string, query: Query = {}): string {
  const base = baseUrl.replace(/\/+$/, "");
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === "") continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  return `${base}${path.startsWith("/") ? path : `/${path}`}${s ? `?${s}` : ""}`;
}

function parseRetryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(n * 1000, 120_000) : undefined;
}

export interface CachedBody {
  url: string; // never contains the API key (it is sent in a header)
  fetchedAt: number; // ms
  body: unknown;
}

export interface MegafilterParams {
  networks?: string;
  dexes?: string;
  quote_token_addresses?: string;
  quote_token_preset?: "rwa_stock";
  include?: string;
  page?: number;
  sort?: string;
  fdv_usd_min?: number;
  fdv_usd_max?: number;
  reserve_in_usd_min?: number;
  reserve_in_usd_max?: number;
  h24_volume_usd_min?: number;
  h24_volume_usd_max?: number;
  pool_created_hour_min?: number;
  pool_created_hour_max?: number;
  tx_count_min?: number;
  tx_count_max?: number;
  tx_count_duration?: "5m" | "1h" | "6h" | "24h";
  holder_count_min?: number;
  holder_count_max?: number;
  top_10_holders_percentage_min?: number;
  top_10_holders_percentage_max?: number;
  checks?: string; // no_honeypot,good_gt_score,on_coingecko,has_social
  include_unknown_honeypot_tokens?: boolean;
}

export interface OhlcvOptions {
  aggregate?: number; // day:1 | hour:1,4,12 | minute:1,5,15
  currency?: "usd" | "token";
  token?: "base" | "quote" | string;
  includeEmptyIntervals?: boolean;
  /** Stop paging once candles older than this (unix sec) are reached. */
  fromTs?: number;
  /** Start paging before this unix sec (inclusive of the candle containing it). Default: now. */
  toTs?: number;
  /** Candles per page, max 1000. */
  limit?: number;
  /** Safety valve on pages per call. Default 60 (60 x 6 months is far beyond any pool). */
  maxPages?: number;
  ttlSec?: number;
}

export interface OhlcvResult {
  candles: Candle[];
  /** Pages that contained candles. */
  pages: number;
  /** Total HTTP calls including the terminating empty page. */
  requests: number;
  /** True if the page cap stopped paging before fromTs or exhaustion. */
  truncated: boolean;
  /** Raw first-page response (for probe samples). */
  firstPage?: OhlcvResponse;
}

export interface TradesOptions {
  tradingPeriod?: "1d" | "7d" | "30d"; // Analyst+
  cursor?: string; // Analyst+
  perPage?: number; // 1..300, Analyst+
  token?: "base" | "quote" | string;
  tradeVolumeInUsdGreaterThan?: number;
  includeAnomalous?: boolean;
}

export class CoinGeckoClient {
  readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly cacheDir: string | null;
  private readonly cacheTtlSec: number;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private readonly limiter: RateLimiter;
  private keyPromise: Promise<string | undefined> | undefined;
  /** Count of HTTP requests actually sent (cache hits excluded). */
  requestCount = 0;
  cacheHits = 0;

  constructor(opts: CoinGeckoClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? COINGECKO_BASE_URL;
    this.apiKey = opts.apiKey;
    const envRpm = typeof process !== "undefined" ? process.env?.COINGECKO_MAX_RPM : undefined;
    const rpm = opts.maxRequestsPerMinute ?? Number(envRpm ?? 30);
    this.cacheDir = typeof window !== "undefined" ? null : opts.cacheDir === undefined ? "data/cache" : opts.cacheDir;
    this.cacheTtlSec = opts.cacheTtlSec ?? 6 * 3600;
    this.maxRetries = opts.maxRetries ?? 5;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.limiter = new RateLimiter(Math.ceil(60_000 / Math.max(1, rpm)), this.now, this.sleep, opts.burst ?? 1);
  }

  private async key(): Promise<string> {
    if (!this.keyPromise) this.keyPromise = resolveApiKey(this.apiKey);
    const k = await this.keyPromise;
    if (!k) throw new Error("COINGECKO_API_KEY is not set (env or .env.local)");
    return k;
  }

  /** Generic GET with cache + retry. Public for ad-hoc endpoints (e.g. probe). */
  async get<T>(path: string, query: Query = {}, opts: RequestOptions = {}): Promise<T> {
    const url = buildUrl(this.baseUrl, path, query);
    const ttl = opts.ttlSec ?? this.cacheTtlSec;
    const useCache = !!this.cacheDir && ttl > 0 && isNodeRuntime();
    if (useCache) {
      const hit = await cacheRead(this.cacheDir as string, url, ttl, this.now());
      if (hit !== undefined) {
        this.cacheHits++;
        return hit as T;
      }
    }
    const body = await this.fetchWithRetry<T>(url);
    if (useCache) await cacheWrite(this.cacheDir as string, url, body, this.now());
    return body;
  }

  private async fetchWithRetry<T>(url: string): Promise<T> {
    const apiKey = await this.key();
    for (let attempt = 0; ; attempt++) {
      await this.limiter.take();
      this.requestCount++;
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          headers: { accept: "application/json", [API_KEY_HEADER]: apiKey },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < this.maxRetries) {
          const wait = backoffMs(attempt);
          this.log(`network error (${msg}), retry in ${wait}ms`);
          await this.sleep(wait);
          continue;
        }
        throw new CoinGeckoError(`network error after ${attempt + 1} attempts: ${msg}`, 0, url);
      }

      if (res.ok) return (await res.json()) as T;

      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < this.maxRetries) {
        const wait = parseRetryAfter(res.headers.get("retry-after")) ?? backoffMs(attempt);
        this.log(`HTTP ${res.status}, retry ${attempt + 1} in ${wait}ms`);
        await this.sleep(wait);
        continue;
      }
      const text = (await res.text().catch(() => "")).slice(0, 300);
      throw new CoinGeckoError(`HTTP ${res.status} for ${url}: ${text}`, res.status, url);
    }
  }

  // ---------------------------------------------------------------- discovery

  /** GET /onchain/networks (use to confirm the network id, e.g. "solana"). */
  getNetworks(): Promise<NetworksResponse> {
    return this.get<NetworksResponse>("/onchain/networks", {}, { ttlSec: 24 * 3600 });
  }

  /**
   * GET /onchain/pools/megafilter. Up to 20 pools per page. Analyst plan and above.
   * Sort options have no ascending pool-age variant (only pool_created_at_desc).
   */
  megafilter(params: MegafilterParams, opts?: RequestOptions): Promise<JsonApiListResponse<JsonApiPool>> {
    return this.get<JsonApiListResponse<JsonApiPool>>("/onchain/pools/megafilter", params as Query, opts);
  }

  /**
   * Pages through megafilter until an empty page, maxPages, or maxPools is reached.
   * Returns de-duplicated pools (by address) and the raw page bodies.
   */
  async megafilterAll(
    params: Omit<MegafilterParams, "page">,
    opts: { maxPages?: number; maxPools?: number; ttlSec?: number } = {},
  ): Promise<{ pools: JsonApiPool[]; included: IncludedResource[]; pages: number; rawPages: unknown[] }> {
    const maxPages = opts.maxPages ?? 10;
    const seen = new Map<string, JsonApiPool>();
    const included: IncludedResource[] = [];
    const rawPages: unknown[] = [];
    let pages = 0;
    for (let page = 1; page <= maxPages; page++) {
      const resp = await this.megafilter({ ...params, page, include: params.include ?? "base_token,quote_token,dex" }, { ttlSec: opts.ttlSec });
      pages = page;
      rawPages.push(resp);
      if (!resp.data?.length) break;
      for (const p of resp.data) if (!seen.has(p.attributes.address)) seen.set(p.attributes.address, p);
      if (resp.included) included.push(...resp.included);
      if (opts.maxPools && seen.size >= opts.maxPools) break;
    }
    return { pools: [...seen.values()], included, pages, rawPages };
  }

  /** GET /onchain/networks/{network}/new_pools. Pools created in the last 48h only. */
  getNewPools(network: string, opts: { page?: number; include?: string } & RequestOptions = {}) {
    return this.get<JsonApiListResponse<JsonApiPool>>(
      `/onchain/networks/${encodeURIComponent(network)}/new_pools`,
      { page: opts.page ?? 1, include: opts.include ?? "base_token,quote_token,dex" },
      opts,
    );
  }

  /** GET /onchain/networks/{network}/trending_pools. duration: 5m | 1h | 6h | 24h. */
  getTrending(network: string, opts: { duration?: "5m" | "1h" | "6h" | "24h"; page?: number; include?: string } & RequestOptions = {}) {
    return this.get<JsonApiListResponse<JsonApiPool>>(
      `/onchain/networks/${encodeURIComponent(network)}/trending_pools`,
      { duration: opts.duration ?? "24h", page: opts.page ?? 1, include: opts.include ?? "base_token,quote_token,dex" },
      opts,
    );
  }

  /**
   * GET /onchain/networks/{network}/pools/multi/{addresses}. Max 50 per call (Analyst+).
   * Unknown addresses are silently dropped by the API.
   */
  async getPools(network: string, addresses: string[], opts: { chunkSize?: number } & RequestOptions = {}): Promise<PoolRecord[]> {
    const chunk = Math.min(50, opts.chunkSize ?? 50);
    const out: PoolRecord[] = [];
    for (let i = 0; i < addresses.length; i += chunk) {
      const batch = addresses.slice(i, i + chunk).map((a) => encodeURIComponent(a)).join(",");
      const resp = await this.get<JsonApiListResponse<JsonApiPool>>(
        `/onchain/networks/${encodeURIComponent(network)}/pools/multi/${batch}`,
        { include: "base_token,quote_token,dex" },
        opts,
      );
      const idx: IncludedIndex = indexIncluded(resp.included);
      for (const p of resp.data ?? []) out.push(mapPool(p, network, idx));
    }
    return out;
  }

  /** Single-pool lookup returned as a raw JSON:API object (base/quote/dex ids). */
  getPool(network: string, pool: string, opts: RequestOptions = {}) {
    return this.get<{ data: JsonApiPool; included?: IncludedResource[] }>(
      `/onchain/networks/${encodeURIComponent(network)}/pools/${encodeURIComponent(pool)}`,
      { include: "base_token,quote_token,dex" },
      opts,
    );
  }

  // ---------------------------------------------------------------- candles

  /**
   * Full-history pool OHLCV. Pages backwards with before_timestamp = oldest - 1 until
   * no older data, fromTs is reached, or maxPages. Each call covers at most ~6 months.
   */
  async getPoolOhlcv(
    network: string,
    pool: string,
    timeframe: "day" | "hour" | "minute" | "second" = "day",
    opts: OhlcvOptions = {},
  ): Promise<OhlcvResult> {
    const maxPages = opts.maxPages ?? 60;
    const limit = Math.min(1000, opts.limit ?? 1000);
    const pages: Candle[][] = [];
    let before: number | undefined = opts.toTs;
    let prevOldest: number | undefined;
    let firstPage: OhlcvResponse | undefined;
    let n = 0;
    let truncated = false;

    for (;;) {
      if (n >= maxPages) {
        truncated = true;
        break;
      }
      const resp: OhlcvResponse = await this.get<OhlcvResponse>(
        `/onchain/networks/${encodeURIComponent(network)}/pools/${encodeURIComponent(pool)}/ohlcv/${timeframe}`,
        {
          aggregate: opts.aggregate ?? 1,
          limit,
          currency: opts.currency ?? "usd",
          token: opts.token ?? "base",
          include_empty_intervals: opts.includeEmptyIntervals ?? false,
          before_timestamp: before,
        },
        { ttlSec: opts.ttlSec },
      );
      n++;
      if (!firstPage) firstPage = resp;
      const candles = parseOhlcvPage(resp);
      if (candles.length === 0) break;
      const oldest = candles[0].t;
      // No progress guard: the API ignored before_timestamp or returned the same window.
      if (prevOldest !== undefined && oldest >= prevOldest) break;
      pages.push(candles);
      prevOldest = oldest;
      if (opts.fromTs !== undefined && oldest <= opts.fromTs) break;
      before = oldest - 1;
    }

    let candles = mergeCandles(...pages);
    if (opts.fromTs !== undefined) candles = candles.filter((c) => c.t >= (opts.fromTs as number));
    return { candles, pages: pages.length, requests: n, truncated, firstPage };
  }

  /** Simple onchain token price for up to 100 addresses (Analyst+ above 30). */
  getSimplePrice(network: string, addresses: string[], opts: RequestOptions = {}): Promise<SimpleTokenPriceResponse> {
    return this.get<SimpleTokenPriceResponse>(
      `/onchain/simple/networks/${encodeURIComponent(network)}/token_price/${addresses.map((a) => encodeURIComponent(a)).join(",")}`,
      { include_24hr_vol: true, include_market_cap: true, include_total_reserve_in_usd: true },
      opts,
    );
  }

  // ---------------------------------------------------------------- security / holders

  /** GET /onchain/networks/{network}/tokens/{address}/info. */
  getTokenInfo(network: string, token: string, opts: RequestOptions = {}): Promise<TokenInfoResponse> {
    return this.get<TokenInfoResponse>(
      `/onchain/networks/${encodeURIComponent(network)}/tokens/${encodeURIComponent(token)}/info`,
      {},
      { ttlSec: 3600, ...opts },
    );
  }

  /** GET /onchain/networks/{network}/pools/{pool}/info: metadata for base and quote tokens. */
  getPoolTokenInfo(network: string, pool: string, opts: RequestOptions = {}): Promise<PoolTokenInfoResponse> {
    return this.get<PoolTokenInfoResponse>(
      `/onchain/networks/${encodeURIComponent(network)}/pools/${encodeURIComponent(pool)}/info`,
      {},
      { ttlSec: 3600, ...opts },
    );
  }

  /** GET /onchain/networks/{network}/tokens/{address}/top_holders. Beta. Max 40 on Solana. */
  getTopHolders(network: string, token: string, opts: { holders?: number; includePnl?: boolean; ttlSec?: number } = {}): Promise<TopHoldersResponse> {
    return this.get<TopHoldersResponse>(
      `/onchain/networks/${encodeURIComponent(network)}/tokens/${encodeURIComponent(token)}/top_holders`,
      { holders: opts.holders ?? 10, include_pnl_details: opts.includePnl ?? false },
      { ttlSec: opts.ttlSec ?? 3600 },
    );
  }

  /** Token security for a base token, mapped to SecurityFlags. Returns undefined if the call fails. */
  async getSecurity(network: string, token: string): Promise<SecurityFlags | undefined> {
    const resp = await this.getTokenInfo(network, token);
    return mapSecurity(resp.data?.attributes);
  }

  // ---------------------------------------------------------------- trades

  /** GET /onchain/networks/{network}/pools/{pool}/trades. Default: last 300 trades in 24h. */
  getPoolTrades(network: string, pool: string, opts: TradesOptions & RequestOptions = {}): Promise<TradesResponse> {
    return this.get<TradesResponse>(
      `/onchain/networks/${encodeURIComponent(network)}/pools/${encodeURIComponent(pool)}/trades`,
      {
        trading_period: opts.tradingPeriod,
        cursor: opts.cursor,
        per_page: opts.perPage,
        token: opts.token,
        trade_volume_in_usd_greater_than: opts.tradeVolumeInUsdGreaterThan,
        include_anomalous: opts.includeAnomalous,
      },
      { ttlSec: opts.ttlSec ?? 600 },
    );
  }

  /** Pool category listing, e.g. "pump-fun". */
  getCategoryPools(categoryId: string, opts: { page?: number; sort?: string; include?: string } & RequestOptions = {}) {
    return this.get<JsonApiListResponse<JsonApiPool>>(
      `/onchain/categories/${encodeURIComponent(categoryId)}/pools`,
      { page: opts.page ?? 1, sort: opts.sort, include: opts.include ?? "base_token,quote_token,dex" },
      opts,
    );
  }
}

/** Exponential backoff with jitter: 1s, 2s, 4s ... capped at 60s. */
export function backoffMs(attempt: number): number {
  const base = Math.min(60_000, 1000 * 2 ** attempt);
  return base + Math.floor(Math.random() * 250);
}

// ---------------------------------------------------------------- file cache (Node only)

/** sha1 of the full request URL (the API key is a header, so it never reaches disk). */
async function cacheFile(dir: string, url: string): Promise<string> {
  // Dynamic import keeps node:* modules out of browser bundles.
  const crypto = await import("node:crypto");
  const path = await import("node:path");
  return path.join(dir, `${crypto.createHash("sha1").update(url).digest("hex")}.json`);
}

async function cacheRead(dir: string, url: string, ttlSec: number, nowMs: number): Promise<unknown | undefined> {
  if (!isNodeRuntime()) return undefined;
  const fs = await import("node:fs/promises");
  const file = await cacheFile(dir, url);
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as CachedBody;
    if (parsed.url !== url) return undefined; // hash collision or stale layout
    if (Number.isFinite(ttlSec) && nowMs - parsed.fetchedAt > ttlSec * 1000) return undefined;
    return parsed.body;
  } catch {
    return undefined;
  }
}

async function cacheWrite(dir: string, url: string, body: unknown, nowMs: number): Promise<void> {
  if (!isNodeRuntime()) return;
  const fs = await import("node:fs/promises");
  await fs.mkdir(dir, { recursive: true });
  const file = await cacheFile(dir, url);
  const payload: CachedBody = { url, fetchedAt: nowMs, body };
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(payload));
  await fs.rename(tmp, file); // atomic on POSIX; safe when a run is interrupted
}
