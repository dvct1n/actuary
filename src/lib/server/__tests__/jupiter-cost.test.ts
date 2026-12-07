import { describe, expect, it } from "vitest";
import { MAX_SEARCH_QUOTES, SOL_MINT, failReason, fetchJupiterCost, searchMaxSize } from "../jupiter-cost";

const TOK = "3sjNoCnkkhWPVXYGDtem8rCciHSGc9jSFZuUAzKbvRVp";

/** Constant-product pool with `depthUsd` per side, fee f: impact beyond a $1 quote. */
function cpImpact(depthUsd: number, usd: number): number {
  const rate = (x: number) => depthUsd / (depthUsd + x); // output per input at mid, relative
  return (1 - rate(usd) / rate(1)) * 100;
}

describe("searchMaxSize", () => {
  it("finds a size just under the cap within the request bound", async () => {
    let calls = 0;
    const r = await searchMaxSize(
      async (usd) => {
        calls++;
        return cpImpact(500_000, usd);
      },
      { sizeUsd: 100, impactPct: cpImpact(500_000, 100) },
      2,
      0.6, // a deliberately wrong exponent: the secant step corrects it
      1000,
    );
    expect(r).not.toBeNull();
    expect(calls).toBeLessThanOrEqual(MAX_SEARCH_QUOTES);
    expect(r!.method).toBe("jupiter-search");
    expect(r!.impactPct!).toBeLessThanOrEqual(2);
    // True cap for this pool: X/(x+X) = 2%  ->  X ~ 0.0204 x (beyond the $1 quote, almost the same)
    const truth = (0.02 / 0.98) * 500_000;
    expect(r!.sizeUsd).toBeGreaterThan(0.8 * truth);
    expect(r!.sizeUsd).toBeLessThanOrEqual(truth * 1.001);
  });
  it("interpolates when no probe lands near the cap, and returns null without data", async () => {
    const over = await searchMaxSize(async () => 50, { sizeUsd: 100, impactPct: 10 }, 2, 1, 10, 2);
    expect(over?.method).toBe("jupiter-interpolated");
    expect(over!.sizeUsd).toBeLessThan(100);
    expect(await searchMaxSize(async () => null, { sizeUsd: 100, impactPct: 0 }, 2, 1, 1000)).toBeNull();
  });
});

describe("fetchJupiterCost", () => {
  const solUsd = 200;
  const tokUsd = 0.01; // 6 decimals
  const depthUsd = 1_000_000;
  function fakeFetch(opts: { failQuotes?: boolean; propVenue?: boolean; failTiny?: boolean } = {}) {
    const urls: string[] = [];
    const f = (async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/price/v3")) return new Response(JSON.stringify({ [SOL_MINT]: { usdPrice: solUsd }, [TOK]: { usdPrice: tokUsd } }));
      if (opts.failQuotes) return new Response("no route", { status: 400 });
      const u = new URL(url);
      const lamports = Number(u.searchParams.get("amount"));
      if (opts.failTiny && lamports < 1e8) return new Response("no route", { status: 400 });
      const usd = (lamports / 1e9) * solUsd;
      // A prop venue that beats the mid by 0.5% but only fills up to $2 (only without a dexes= filter).
      const prop = opts.propVenue && usd <= 2 && !u.searchParams.has("dexes");
      const outUsd = prop ? usd * 1.005 : usd * (1 - 0.0025) * (depthUsd / (depthUsd + usd));
      const out = Math.floor((outUsd / tokUsd) * 1e6);
      const swapInfo = prop ? { label: "PropAMM", ammKey: "p" } : { label: "Raydium", ammKey: "x" };
      return new Response(
        JSON.stringify({ inputMint: SOL_MINT, outputMint: TOK, inAmount: String(lamports), outAmount: String(out), priceImpactPct: "0.001", slippageBps: 50, routePlan: [{ percent: 100, swapInfo }] }),
      );
    }) as typeof fetch;
    return { f, urls };
  }
  it("measures impact vs a $1 quote, all-in cost vs the Price API mid, and a bounded cap search", async () => {
    const { f, urls } = fakeFetch();
    const r = await fetchJupiterCost({ tokenMint: TOK, sizeUsd: 10_000, maxImpactPct: 2, modelB: 1, modelCapUsd: 20_000, fetchImpl: f });
    expect(r).not.toBeNull();
    expect(r!.inputSymbol).toBe("SOL");
    expect(r!.priceImpactPct).toBeCloseTo(cpImpact(depthUsd, 10_000), 3);
    expect(r!.slippagePct!).toBeCloseTo((1 - (1 - 0.0025) * (depthUsd / (depthUsd + 10_000))) * 100, 3);
    expect(r!.jupiterFieldImpactPct).toBeCloseTo(0.1, 10);
    expect(r!.routeLabels).toEqual(["Raydium"]);
    expect(r!.impactCapMethod).toBe("jupiter-search");
    expect(r!.impactCapUsd!).toBeGreaterThan(15_000);
    expect(r!.impactCapUsd!).toBeLessThan(21_000);
    expect(urls.filter((u) => u.includes("/quote")).length).toBeLessThanOrEqual(2 + MAX_SEARCH_QUOTES);
    expect(r!.quotes).toBe(urls.filter((u) => u.includes("/quote")).length);
  });
  it("re-quotes the $1 reference on the trade's own DEXes when the $1 route differs", async () => {
    const { f, urls } = fakeFetch({ propVenue: true });
    const r = await fetchJupiterCost({ tokenMint: TOK, sizeUsd: 100, maxImpactPct: 2, modelB: 1, modelCapUsd: 20_000, fetchImpl: f });
    expect(r!.priceImpactPct).toBeCloseTo(cpImpact(depthUsd, 100), 3);
    expect(urls.some((u) => u.includes("dexes=Raydium") && u.includes("onlyDirectRoutes=true"))).toBe(true);
  });
  it("falls back to Jupiter's own impact field when no $1 quote comes back", async () => {
    const { f } = fakeFetch({ failTiny: true });
    const r = await fetchJupiterCost({ tokenMint: TOK, sizeUsd: 10_000, maxImpactPct: 2, modelB: 1, modelCapUsd: 20_000, fetchImpl: f });
    expect(r!.impactMethod).toBe("jupiter-field");
    expect(r!.priceImpactPct).toBeCloseTo(0.1, 10);
    expect(r!.slippagePct).toBeNull();
  });
  it("returns null when Jupiter has no route (the card falls back to the model)", async () => {
    const { f } = fakeFetch({ failQuotes: true });
    const diag: { reason?: string } = {};
    expect(await fetchJupiterCost({ tokenMint: TOK, sizeUsd: 100, maxImpactPct: 2, modelB: 1, modelCapUsd: 1000, fetchImpl: f, diag })).toBeNull();
    expect(diag.reason).toMatch(/no route/);
  });
  it("names why Jupiter failed", () => {
    expect(failReason(new Error("Jupiter HTTP 429"))).toMatch(/rate-limited/);
    expect(failReason(new Error("Jupiter HTTP 502"))).toBe("Jupiter answered HTTP 502");
    expect(failReason(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toMatch(/in time/);
  });
});
