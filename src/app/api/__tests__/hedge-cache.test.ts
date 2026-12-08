// /api/hedge caching: failed venues are never cached; the last good panel is served (marked stale) when CoinGecko fails.
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoinGeckoError } from "@/lib/coingecko";

const getPerps = vi.fn();
const getXStocks = vi.fn();
vi.mock("@/lib/server/hedge", async (orig) => ({ ...(await orig<typeof import("@/lib/server/hedge")>()), getPerps, getXStocks }));

const perps = (failed: { id: string; error: string }[]) => ({ token: "SOL", rows: [], tokens: [], coverage: { venuesFailed: failed } });

afterEach(() => vi.useRealTimers());

describe("GET /api/hedge cache", () => {
  it("a perps panel with a failed venue is no-store and recomputed next time; stale fallback after a 429", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const { GET } = await import("../hedge/route");
    const call = () => GET(new Request("http://x/api/hedge?panel=perps&token=SOL"));

    getPerps.mockResolvedValueOnce(perps([{ id: "binance_futures", error: "rate limited" }]));
    const a = await call();
    expect(a.headers.get("cache-control")).toBe("no-store");
    expect(a.headers.get("vercel-cdn-cache-control")).toBeNull();

    getPerps.mockResolvedValueOnce(perps([]));
    const b = await call();
    expect(getPerps).toHaveBeenCalledTimes(2);
    expect(b.headers.get("vercel-cdn-cache-control")).toMatch(/max-age=120/);

    vi.setSystemTime(120_000);
    getPerps.mockRejectedValueOnce(new CoinGeckoError("HTTP 429", 429, "u"));
    const c = await call();
    const j = await c.json();
    expect(j.perps).toBeDefined();
    expect(j.perpsServed.status).toBe("stale");
    expect(j.perpsError).toBeUndefined();
    expect(c.headers.get("cache-control")).toBe("no-store");
  });
});
