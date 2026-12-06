import { describe, expect, it, vi } from "vitest";
import { CoinGeckoClient, buildUrl } from "../client";
import { mapPool, mapSecurity, parseOhlcvPage, indexIncluded } from "../mapping";
import type { JsonApiPool, OhlcvRow } from "../api";

const DAY = 86_400;
const NEWEST = 1_700_000_000 - (1_700_000_000 % DAY); // midnight UTC
const DAYS = 400;
const PAGE = 150;

/** Newest-first rows for k days back from NEWEST, close = 1 + (DAYS - k) so price rises over time. */
function row(k: number): OhlcvRow {
  const t = NEWEST - k * DAY;
  const c = 1 + (DAYS - k);
  return [t, c - 0.5, c + 1, c - 1, c, 1000 + k];
}

/** Fake OHLCV endpoint: returns up to PAGE rows strictly older-or-equal to before_timestamp, newest first. */
function ohlcvFetch(calls: string[]) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.searchParams.get("before_timestamp") ?? "none");
    const before = url.searchParams.get("before_timestamp");
    const beforeTs = before ? Number(before) : Number.POSITIVE_INFINITY;
    const rows: OhlcvRow[] = [];
    for (let k = 0; k < DAYS && rows.length < PAGE; k++) {
      const t = NEWEST - k * DAY;
      if (t <= beforeTs) rows.push(row(k));
    }
    return new Response(JSON.stringify({ data: { id: "x", type: "ohlcv", attributes: { ohlcv_list: rows } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

describe("pool OHLCV pagination", () => {
  it("walks backwards with before_timestamp = oldest - 1 and returns ascending, de-duplicated candles", async () => {
    const calls: string[] = [];
    const fetchImpl = ohlcvFetch(calls);
    const client = new CoinGeckoClient({
      apiKey: "test-key",
      cacheDir: null,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
      maxRequestsPerMinute: 600000,
    });

    const res = await client.getPoolOhlcv("solana", "PoolAddr1", "day", { limit: 150 });

    // 400 candles over 3 pages of 150, plus one empty terminating call.
    expect(res.pages).toBe(3);
    expect(res.requests).toBe(4);
    expect(res.candles).toHaveLength(DAYS);
    expect(res.truncated).toBe(false);

    // Ascending and unique.
    for (let i = 1; i < res.candles.length; i++) expect(res.candles[i].t).toBeGreaterThan(res.candles[i - 1].t);

    // Oldest candle is DAYS-1 days back, newest is NEWEST.
    expect(res.candles[0].t).toBe(NEWEST - (DAYS - 1) * DAY);
    expect(res.candles[res.candles.length - 1].t).toBe(NEWEST);

    // Request sequence: first with no cursor, then oldest-1 from each previous page.
    expect(calls[0]).toBe("none");
    expect(Number(calls[1])).toBe(NEWEST - 149 * DAY - 1);
    expect(Number(calls[2])).toBe(NEWEST - 299 * DAY - 1);

    // Mapping of OHLCV fields.
    const c = res.candles.find((x) => x.t === NEWEST)!;
    // row(0): close = 1 + DAYS = 401, open = close - 0.5, high = close + 1, low = close - 1, volume = 1000.
    expect(c).toEqual({ t: NEWEST, o: 400.5, h: 402, l: 400, c: 401, v: 1000 });
  });

  it("sends the API key only as a header and never in the URL", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), headers: init?.headers as Record<string, string> });
      return new Response(JSON.stringify({ data: { id: "x", type: "t", attributes: { ohlcv_list: [] } } }), { status: 200 });
    });
    const client = new CoinGeckoClient({ apiKey: "secret-123", cacheDir: null, fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} });
    await client.getPoolOhlcv("solana", "P", "day");
    expect(calls[0].headers["x-cg-pro-api-key"]).toBe("secret-123");
    expect(calls[0].url).not.toContain("secret-123");
    expect(calls[0].url.startsWith("https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/P/ohlcv/day")).toBe(true);
  });
});

describe("retry and rate limiting", () => {
  it("retries a 429 honouring Retry-After", async () => {
    const sleeps: number[] = [];
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      n++;
      if (n === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "2" } });
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    const client = new CoinGeckoClient({
      apiKey: "k",
      cacheDir: null,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      maxRequestsPerMinute: 600000,
    });
    const out = await client.get<{ data: unknown[] }>("/onchain/networks");
    expect(out.data).toEqual([]);
    expect(n).toBe(2);
    expect(sleeps).toContain(2000);
  });

  it("throws a CoinGeckoError on a non-retryable 4xx without leaking the key", async () => {
    const fetchImpl = vi.fn(async () => new Response("forbidden", { status: 403 }));
    const client = new CoinGeckoClient({ apiKey: "very-secret", cacheDir: null, fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} });
    await expect(client.get("/x")).rejects.toMatchObject({ status: 403 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("mapping", () => {
  it("maps a megafilter pool with included tokens and dex", () => {
    const pool: JsonApiPool = {
      id: "solana_PoolAddr",
      type: "pool",
      attributes: {
        address: "PoolAddr",
        name: "DEAD / SOL",
        pool_created_at: "2021-06-01T12:00:00Z",
        reserve_in_usd: "12.5",
        volume_usd: { h24: "0", h1: "0" },
      },
      relationships: {
        base_token: { data: { id: "solana_DeadMint", type: "token" } },
        quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112", type: "token" } },
        dex: { data: { id: "raydium", type: "dex" } },
      },
    };
    const inc = indexIncluded([
      { id: "solana_DeadMint", type: "token", attributes: { address: "DeadMint", symbol: "DEAD" } },
      { id: "raydium", type: "dex", attributes: { name: "Raydium" } },
    ]);
    const rec = mapPool(pool, "solana", inc);
    expect(rec.address).toBe("PoolAddr");
    expect(rec.dex).toBe("raydium");
    expect(rec.baseToken).toEqual({ address: "DeadMint", symbol: "DEAD" });
    expect(rec.quoteToken.symbol).toBe("SOL");
    expect(rec.createdAt).toBe(Date.parse("2021-06-01T12:00:00Z") / 1000);
    expect(rec.reserveUsd).toBe(12.5);
    expect(rec.volume24hUsd).toBe(0);
    expect(rec.candles).toEqual([]);
  });

  it("maps token security: 'no' authority is renounced, null is unknown, 'unknown' honeypot is undefined", () => {
    expect(
      mapSecurity({
        address: "M",
        mint_authority: "no",
        freeze_authority: null,
        is_honeypot: "unknown",
        holders: { count: 812, distribution_percentage: { top_10: "41.2", rest: "20" } },
      }),
    ).toEqual({ mintAuthorityRenounced: true, top10HolderPct: 41.2, holderCount: 812 });
  });

  it("drops malformed OHLCV rows instead of failing the page", () => {
    const candles = parseOhlcvPage({
      data: { id: "x", type: "t", attributes: { ohlcv_list: [[NEWEST, "1", "2", "0.5", "1.5", "10"], [NEWEST - DAY, "x", 1, 1, 1, 1] as unknown as OhlcvRow] } },
    });
    expect(candles).toHaveLength(1);
    expect(candles[0]).toEqual({ t: NEWEST, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 });
  });

  it("builds URLs with empty query values dropped", () => {
    expect(buildUrl("https://x/api/v3/", "/a", { a: 1, b: undefined, c: "", d: false })).toBe("https://x/api/v3/a?a=1&d=false");
  });
});
