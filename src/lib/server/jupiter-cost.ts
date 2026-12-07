// Live Jupiter cost for the risk card (server-side): executable quotes for the requested size, the impact measured against a
// $1 quote on the same route, and a bounded search for the largest size under the impact cap. Quotes only; never builds a swap.
import { maxSizeFromAnchor } from "@/lib/core";

export const JUP_BASE = "https://lite-api.jup.ag";
export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Reference size for the impact measurement: impact = 1 - rate(size) / rate($1). */
export const TINY_USD = 1;
/** At most this many extra quotes for the max-size search. */
export const MAX_SEARCH_QUOTES = 4;
/** Per-request timeout and the overall budget for the whole Jupiter block, ms. */
export const JUP_TIMEOUT_MS = 2500;
export const JUP_BUDGET_MS = 6000;

export interface JupQuoteRaw {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  priceImpactPct: string;
  slippageBps: number;
  routePlan?: Array<{ percent?: number; swapInfo?: { label?: string; ammKey?: string } }>;
  [k: string]: unknown;
}

export interface JupiterCost {
  inputMint: string;
  inputSymbol: "SOL" | "USDC";
  /** USD per whole input unit used to size the quote. */
  inputUsd: number;
  sizeUsd: number;
  /** Raw quote for the requested size (the client uses it for the paper trade and the optional mainnet swap). */
  quote: JupQuoteRaw;
  /** 1 - rate(size) / rate($1) on Jupiter's route, %. Fees cancel; this is the price impact of the size. */
  priceImpactPct: number;
  /** Jupiter's own priceImpactPct field, % (for reference; it includes fees, see docs/METHODOLOGY.md). */
  jupiterFieldImpactPct: number;
  /** How priceImpactPct was measured: against a $1 quote on the same DEXes, or Jupiter's field when no $1 quote came back. */
  impactMethod: "vs-1usd-quote" | "jupiter-field";
  /** 1 - output value at Jupiter's Price API mid / input value, % (fee + impact + route). null without a token price. */
  slippagePct: number | null;
  routeLabels: string[];
  /** Largest size (USD) whose Jupiter-quoted impact is <= the cap; null when the search could not run. */
  impactCapUsd: number | null;
  impactCapMethod: "jupiter-search" | "jupiter-interpolated" | null;
  /** Impact Jupiter quoted at impactCapUsd (when method is jupiter-search), %. */
  impactCapQuotedImpactPct: number | null;
  quotes: number;
  latencyMs: number;
}

type Fetch = typeof fetch;

export interface JupiterCostInput {
  tokenMint: string;
  sizeUsd: number;
  maxImpactPct: number;
  /** Family exponent b of the calibrated model (first search step), and the calibrated cap as a fallback guess. */
  modelB: number;
  modelCapUsd: number;
  fetchImpl?: Fetch;
  now?: () => number;
  timeoutMs?: number;
  budgetMs?: number;
  /** Filled with a short user-facing reason when the result is null. */
  diag?: { reason?: string };
}

async function getJson(f: Fetch, url: string, timeoutMs: number): Promise<unknown> {
  let r = await f(url, { signal: AbortSignal.timeout(timeoutMs), cache: "no-store" } as RequestInit);
  if (r.status === 429) {
    // One short retry on a rate limit (the public lite-api throttles bursts).
    await new Promise((res) => setTimeout(res, 300));
    r = await f(url, { signal: AbortSignal.timeout(timeoutMs), cache: "no-store" } as RequestInit);
  }
  if (!r.ok) throw new Error(`Jupiter HTTP ${r.status}`);
  return r.json();
}

/** USD prices from Jupiter's Price API v3 (null for ids without a price). */
export async function jupiterPrices(ids: string[], f: Fetch = fetch, timeoutMs = JUP_TIMEOUT_MS): Promise<Record<string, number | null>> {
  const j = (await getJson(f, `${JUP_BASE}/price/v3?ids=${ids.join(",")}`, timeoutMs)) as Record<string, { usdPrice?: number }>;
  const out: Record<string, number | null> = {};
  for (const id of ids) out[id] = typeof j?.[id]?.usdPrice === "number" && j[id].usdPrice! > 0 ? j[id].usdPrice! : null;
  return out;
}

export function quoteUrl(inputMint: string, outputMint: string, amount: number): string {
  const u = new URL(`${JUP_BASE}/swap/v1/quote`);
  u.searchParams.set("inputMint", inputMint);
  u.searchParams.set("outputMint", outputMint);
  u.searchParams.set("amount", String(Math.max(1, Math.floor(amount))));
  u.searchParams.set("slippageBps", "50");
  return u.toString();
}

/** impact (fraction) -> u = i/(1-i), the quantity the power law is linear in (log-log). */
const uOf = (impactPct: number) => impactPct / 100 / (1 - impactPct / 100);

export interface SearchPoint {
  sizeUsd: number;
  impactPct: number;
}

/**
 * Bounded search for the largest size whose impact is <= capPct, given an impact oracle (Jupiter quotes) and an anchor point.
 * Steps in log-log space (u = i/(1-i) against size) aiming at 93% of the cap: the first step from the anchor with the model
 * exponent b, then secant steps on the last two points. Stops when a probe lands in [0.85 cap, cap].
 * Result: that probe ("jupiter-search": a size Jupiter actually quoted under the cap); else the log-log interpolation
 * between the largest point under the cap and the smallest above it, or anchor scaling from the smallest point above
 * ("jupiter-interpolated"); else the largest quoted size, all under the cap (a conservative lower bound).
 */
export async function searchMaxSize(
  impactAt: (sizeUsd: number) => Promise<number | null>,
  anchor: SearchPoint,
  capPct: number,
  b: number,
  fallbackGuessUsd: number,
  maxQuotes = MAX_SEARCH_QUOTES,
  maxUsd = 1e9,
): Promise<{ sizeUsd: number; method: "jupiter-search" | "jupiter-interpolated"; impactPct: number | null; probes: SearchPoint[] } | null> {
  const aim = 0.93 * capPct;
  const probes: SearchPoint[] = [];
  const usable = (p: SearchPoint) => p.impactPct > 0 && p.impactPct < 100;
  const pts: SearchPoint[] = usable(anchor) ? [anchor] : [];
  let guess = pts.length ? maxSizeFromAnchor(anchor.sizeUsd, anchor.impactPct, aim, b) : fallbackGuessUsd;
  for (let k = 0; k < maxQuotes; k++) {
    if (!Number.isFinite(guess) || !(guess > 0)) break;
    guess = Math.min(maxUsd, Math.max(1, guess));
    if ([anchor, ...probes].some((p) => Math.abs(p.sizeUsd / guess - 1) < 0.005)) break;
    const imp = await impactAt(guess);
    if (imp === null || !Number.isFinite(imp)) break;
    const p = { sizeUsd: guess, impactPct: Math.max(0, imp) };
    probes.push(p);
    if (p.impactPct <= capPct && (p.impactPct >= 0.85 * capPct || guess >= maxUsd)) break;
    if (usable(p)) pts.push(p);
    const last = pts[pts.length - 1];
    if (!last) {
      guess = guess * 10; // no measurable impact yet: step up an order of magnitude
      continue;
    }
    let bLoc = b;
    if (pts.length >= 2) {
      const prev = pts[pts.length - 2];
      const db = Math.log(uOf(last.impactPct) / uOf(prev.impactPct)) / Math.log(last.sizeUsd / prev.sizeUsd);
      if (Number.isFinite(db) && db > 0) bLoc = Math.min(3, Math.max(0.3, db));
    }
    guess = maxSizeFromAnchor(last.sizeUsd, last.impactPct, aim, bLoc);
  }
  if (!probes.length) return null;
  const all = [anchor, ...probes];
  const under = all.filter((p) => p.impactPct <= capPct).sort((x, y) => y.sizeUsd - x.sizeUsd)[0];
  const over = all.filter((p) => p.impactPct > capPct && p.impactPct < 100 && (!under || p.sizeUsd > under.sizeUsd)).sort((x, y) => x.sizeUsd - y.sizeUsd)[0];
  if (under && under.impactPct >= 0.85 * capPct) return { sizeUsd: under.sizeUsd, method: "jupiter-search", impactPct: under.impactPct, probes };
  if (over) {
    let est: number;
    if (under && usable(under)) {
      const bb = Math.log(uOf(over.impactPct) / uOf(under.impactPct)) / Math.log(over.sizeUsd / under.sizeUsd);
      est = bb > 0 && Number.isFinite(bb) ? maxSizeFromAnchor(under.sizeUsd, under.impactPct, capPct, bb) : NaN;
    } else est = maxSizeFromAnchor(over.sizeUsd, over.impactPct, capPct, b);
    if (Number.isFinite(est)) {
      const lo = under ? under.sizeUsd : 0;
      return { sizeUsd: Math.min(over.sizeUsd, Math.max(lo, est)), method: "jupiter-interpolated", impactPct: null, probes };
    }
  }
  if (under) return { sizeUsd: under.sizeUsd, method: "jupiter-search", impactPct: under.impactPct, probes };
  return null;
}

/**
 * Jupiter cost for buying `tokenMint` with SOL (USDC when the token is SOL) for sizeUsd. Returns null when Jupiter fails
 * (no route, timeout, HTTP error): the caller falls back to the model.
 * Requests: 1 price + 2 quotes (+1 restricted $1 quote when the $1 route differs) + <= 4 search quotes.
 */
export async function fetchJupiterCost(x: JupiterCostInput): Promise<JupiterCost | null> {
  const f = x.fetchImpl ?? fetch;
  const now = x.now ?? Date.now;
  const t0 = now();
  const timeout = x.timeoutMs ?? JUP_TIMEOUT_MS;
  const deadline = t0 + (x.budgetMs ?? JUP_BUDGET_MS);
  const inputMint = x.tokenMint === SOL_MINT ? USDC_MINT : SOL_MINT;
  const decimals = inputMint === SOL_MINT ? 9 : 6;
  let quotes = 0;
  try {
    const px = await jupiterPrices(inputMint === SOL_MINT ? [SOL_MINT, x.tokenMint] : [x.tokenMint], f, timeout);
    const inputUsd = inputMint === SOL_MINT ? px[SOL_MINT] : 1;
    if (!inputUsd) {
      if (x.diag) x.diag.reason = "Jupiter's Price API returned no SOL price";
      return null;
    }
    const units = (usd: number) => (usd / inputUsd) * 10 ** decimals;
    const quoteAt = async (usd: number, restrict?: { dexes: string; direct: boolean }): Promise<JupQuoteRaw> => {
      quotes++;
      const u = new URL(quoteUrl(inputMint, x.tokenMint, units(usd)));
      if (restrict) {
        u.searchParams.set("dexes", restrict.dexes);
        if (restrict.direct) u.searchParams.set("onlyDirectRoutes", "true");
      }
      const q = (await getJson(f, u.toString(), Math.min(timeout, Math.max(200, deadline - now())))) as JupQuoteRaw;
      if (!q?.outAmount || !(Number(q.outAmount) > 0)) throw new Error("Jupiter returned no route");
      return q;
    };
    const usdIn = (q: JupQuoteRaw) => (Number(q.inAmount) / 10 ** decimals) * inputUsd;
    const rate = (q: JupQuoteRaw) => Number(q.outAmount) / usdIn(q); // token units per USD
    const [tinyR, mainR] = await Promise.allSettled([quoteAt(TINY_USD), quoteAt(x.sizeUsd)]);
    if (mainR.status === "rejected") {
      if (x.diag) x.diag.reason = failReason(mainR.reason);
      return null;
    }
    const main = mainR.value;
    // Without a $1 quote (no route for $1, error) Jupiter's own priceImpactPct field stands in (it includes fees).
    const tiny0 = tinyR.status === "fulfilled" ? tinyR.value : null;
    // The $1 reference must sit on the same venues as the trade: else a tiny-capacity venue that beats the mid for $1
    // (e.g. a prop AMM) would read as impact. Re-quote $1 restricted to the trade's DEXes when the routes differ.
    const keys = (q: JupQuoteRaw) => (q.routePlan ?? []).map((r) => r.swapInfo?.ammKey ?? "").sort().join(",");
    const labels = [...new Set((main.routePlan ?? []).map((r) => r.swapInfo?.label).filter((l): l is string => !!l))];
    let tiny = tiny0;
    if ((!tiny0 || keys(tiny0) !== keys(main)) && labels.length) {
      try {
        tiny = await quoteAt(TINY_USD, { dexes: labels.join(","), direct: (main.routePlan ?? []).length === 1 });
      } catch {
        tiny = tiny0;
      }
    }
    const fieldPct = Number(main.priceImpactPct) * 100;
    const tinyRate = tiny ? rate(tiny) : NaN;
    const impactOf = (q: JupQuoteRaw) => (tiny ? Math.max(0, (1 - rate(q) / tinyRate) * 100) : Math.max(0, Number(q.priceImpactPct) * 100));
    const priceImpactPct = impactOf(main);
    if (!Number.isFinite(priceImpactPct) || !Number.isFinite(fieldPct)) {
      if (x.diag) x.diag.reason = "Jupiter's quote could not be read";
      return null;
    }
    // All-in vs Jupiter's Price API mid: needs the token's USD price and decimals (from the tiny quote and the price).
    const tokUsd = px[x.tokenMint];
    let slippagePct: number | null = null;
    if (tokUsd && tiny) {
      // token decimals are unknown here; infer the units-per-token scale from the $1 quote and the mid price
      const unitsPerToken = 10 ** Math.round(Math.log10((tinyRate * tokUsd) as number));
      const outUsd = (Number(main.outAmount) / unitsPerToken) * tokUsd;
      const s = (1 - outUsd / usdIn(main)) * 100;
      // Guard against a wrong decimals inference (would be off by a power of 10).
      if (Number.isFinite(s) && s > -5 && s < 100) slippagePct = s;
    }
    const search = await searchMaxSize(
      async (usd) => {
        if (now() > deadline - 300) return null;
        try {
          return impactOf(await quoteAt(usd));
        } catch {
          return null;
        }
      },
      { sizeUsd: x.sizeUsd, impactPct: priceImpactPct },
      x.maxImpactPct,
      x.modelB,
      x.modelCapUsd,
    );
    return {
      inputMint,
      inputSymbol: inputMint === SOL_MINT ? "SOL" : "USDC",
      inputUsd,
      sizeUsd: x.sizeUsd,
      quote: main,
      priceImpactPct,
      jupiterFieldImpactPct: fieldPct,
      impactMethod: tiny ? "vs-1usd-quote" : "jupiter-field",
      slippagePct,
      routeLabels: labels,
      impactCapUsd: search ? search.sizeUsd : null,
      impactCapMethod: search ? search.method : null,
      impactCapQuotedImpactPct: search ? search.impactPct : null,
      quotes,
      latencyMs: now() - t0,
    };
  } catch (e) {
    if (x.diag) x.diag.reason = failReason(e);
    return null;
  }
}

/** Short user-facing reason for a failed Jupiter call. */
export function failReason(e: unknown): string {
  const m = String((e as Error)?.message ?? e);
  if (/no route/i.test(m)) return "Jupiter found no route for this token and size";
  if (/HTTP 400/.test(m)) return "Jupiter found no route for this token and size (HTTP 400)";
  if (/HTTP 429/.test(m)) return "Jupiter rate-limited the request (HTTP 429)";
  if (/HTTP \d+/.test(m)) return `Jupiter answered ${m.match(/HTTP \d+/)![0]}`;
  if (/timeout|abort/i.test(m)) return "Jupiter did not answer in time";
  return "Jupiter request failed";
}

export interface PoolFeeMeasurement {
  /** One-way taker fee implied by a tiny buy + sell on the pool itself: 1 - sqrt(returned / spent), %. */
  takerFeePct: number;
  /** true when the tiny round trip lost more than 20%: the reported reserve is not tradable depth, or a transfer fee applies. */
  pathological: boolean;
  label: string;
  quotes: number;
}

/**
 * Measure a pool's taker fee with two Jupiter quotes restricted to the pool (onlyDirectRoutes + the DEX's labels; the route's
 * ammKey must be the pool): buy with 0.01 SOL (or 1 USDC), sell the tokens back. Includes a negligible tiny-trade impact.
 * null when the DEX has no Jupiter label, Jupiter routes elsewhere, or fails.
 */
export async function measurePoolFee(
  pool: { address: string; dex: string; baseToken: { address: string }; quoteToken: { address: string } },
  dexLabels: string | undefined,
  f: Fetch = fetch,
  timeoutMs = JUP_TIMEOUT_MS,
): Promise<PoolFeeMeasurement | null> {
  if (!dexLabels) return null;
  const sides = [pool.baseToken.address, pool.quoteToken.address];
  const quoteMint = sides.includes(SOL_MINT) ? SOL_MINT : sides.includes(USDC_MINT) ? USDC_MINT : null;
  if (!quoteMint) return null;
  const token = sides.find((m) => m !== quoteMint);
  if (!token || token === quoteMint) return null;
  const direct = (inMint: string, outMint: string, amount: number) => {
    const u = new URL(quoteUrl(inMint, outMint, amount));
    u.searchParams.set("onlyDirectRoutes", "true");
    u.searchParams.set("dexes", dexLabels);
    return u.toString();
  };
  const onPool = (q: JupQuoteRaw) => q.routePlan?.length === 1 && q.routePlan[0].swapInfo?.ammKey === pool.address;
  try {
    const spent = quoteMint === SOL_MINT ? 10_000_000 : 1_000_000;
    const buy = (await getJson(f, direct(quoteMint, token, spent), timeoutMs)) as JupQuoteRaw;
    if (!onPool(buy) || !(Number(buy.outAmount) > 0)) return null;
    const sell = (await getJson(f, direct(token, quoteMint, Number(buy.outAmount)), timeoutMs)) as JupQuoteRaw;
    if (!onPool(sell)) return null;
    const back = Number(sell.outAmount) / Number(buy.inAmount);
    const takerFeePct = (1 - Math.sqrt(Math.max(0, back))) * 100;
    return { takerFeePct, pathological: back < 0.8, label: buy.routePlan?.[0]?.swapInfo?.label ?? "", quotes: 2 };
  } catch {
    return null;
  }
}

export interface PoolProbe {
  /** One-way taker fee from a $1 buy + sell on the pool, %. null when the pool has no sell route (bonding curves). */
  feePct: number | null;
  /** $1 round trip on the pool lost more than 20%: the reported reserve is not tradable depth (or a transfer fee). */
  pathological: boolean;
  /** One buy on the pool near 1% of TVL: impact beyond the $1 buy, %. null when it did not come back. */
  anchor: { sizeUsd: number; impactPct: number } | null;
  label: string;
  quotes: number;
  latencyMs: number;
}

/** Size of the anchor quote: 1% of TVL, between $10 and $1M. */
export const probeAnchorUsd = (reserveUsd: number) => Math.min(1e6, Math.max(10, 0.01 * reserveUsd));

/**
 * Probe the pool itself with Jupiter quotes restricted to it (onlyDirectRoutes + the DEX's labels; the route's ammKey must be
 * the pool): a $1 buy and the matching sell (taker fee, pathological check) and one buy near 1% of TVL (anchor for the
 * per-pool depth curve). 3 quotes; null when the DEX has no Jupiter label, the pool is not quoted on itself, or Jupiter fails.
 */
export async function probePool(
  pool: { address: string; reserveUsd: number; baseToken: { address: string }; quoteToken: { address: string } },
  dexLabels: string | undefined,
  inputUsd: number,
  f: Fetch = fetch,
  timeoutMs = JUP_TIMEOUT_MS,
  now: () => number = Date.now,
): Promise<PoolProbe | null> {
  const t0 = now();
  if (!dexLabels || !(inputUsd > 0)) return null;
  const sides = [pool.baseToken.address, pool.quoteToken.address];
  const quoteMint = sides.includes(SOL_MINT) ? SOL_MINT : sides.includes(USDC_MINT) ? USDC_MINT : null;
  if (!quoteMint) return null;
  const token = sides.find((m) => m !== quoteMint);
  if (!token) return null;
  const usdPerUnit = (quoteMint === SOL_MINT ? inputUsd : 1) / 10 ** (quoteMint === SOL_MINT ? 9 : 6);
  const direct = (inMint: string, outMint: string, amount: number) => {
    const u = new URL(quoteUrl(inMint, outMint, amount));
    u.searchParams.set("onlyDirectRoutes", "true");
    u.searchParams.set("dexes", dexLabels);
    return u.toString();
  };
  const onPool = (q: JupQuoteRaw) => q?.routePlan?.length === 1 && q.routePlan[0].swapInfo?.ammKey === pool.address && Number(q.outAmount) > 0;
  let quotes = 0;
  const get = async (url: string) => {
    quotes++;
    return (await getJson(f, url, timeoutMs)) as JupQuoteRaw;
  };
  try {
    const anchorUsd = probeAnchorUsd(pool.reserveUsd);
    const [buy, anch] = await Promise.all([get(direct(quoteMint, token, 1 / usdPerUnit)), get(direct(quoteMint, token, anchorUsd / usdPerUnit)).catch(() => null)]);
    if (!onPool(buy)) return null;
    const rate = (q: JupQuoteRaw) => Number(q.outAmount) / (Number(q.inAmount) * usdPerUnit); // token units per USD
    const anchor = anch && onPool(anch) ? { sizeUsd: Number(anch.inAmount) * usdPerUnit, impactPct: Math.max(0, (1 - rate(anch) / rate(buy)) * 100) } : null;
    let feePct: number | null = null;
    let pathological = false;
    try {
      const sell = await get(direct(token, quoteMint, Number(buy.outAmount)));
      if (onPool(sell)) {
        const back = Number(sell.outAmount) / Number(buy.inAmount);
        feePct = (1 - Math.sqrt(Math.max(0, back))) * 100;
        pathological = back < 0.8;
      }
    } catch {
      /* no sell route (bonding curve): fee unknown */
    }
    return { feePct, pathological, anchor, label: buy.routePlan?.[0]?.swapInfo?.label ?? "", quotes, latencyMs: now() - t0 };
  } catch {
    return null;
  }
}
