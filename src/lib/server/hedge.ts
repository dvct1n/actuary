// Hedge & RWA monitor (server only). Everything is live CoinGecko data; nothing is synthesized.
import { CoinGeckoClient } from "@/lib/coingecko";
import { hedgeFundingCost } from "@/lib/core/cost";
import {
  annualizedFunding,
  basisPctFromCoinGecko,
  fundingHedgeCost,
  fundingIntervalHours,
  median,
  perpBaseMatchesToken,
  perpBaseToTicker,
  premiumPct,
  usEquityMarketOpen,
  weightedMean,
  xStockTicker,
  type HedgeSide,
} from "@/lib/hedge/funding";

const BASE = "solana";

/** Derivatives venues queried (CoinGecko /derivatives/exchanges/{id}). Chosen by perp coverage of Solana tokens. */
export const VENUES: { id: string; label: string }[] = [
  { id: "binance_futures", label: "Binance" },
  { id: "okex_swap", label: "OKX" },
  { id: "bybit", label: "Bybit" },
  { id: "hyperliquid", label: "Hyperliquid" },
  { id: "gate_futures", label: "Gate" },
  { id: "bitget_futures", label: "Bitget" },
  { id: "mxc_futures", label: "MEXC" },
  { id: "kumex", label: "KuCoin" },
  { id: "bingx_futures", label: "BingX" },
  { id: "aster", label: "Aster" },
];

export const CANDIDATE_TOKENS = ["SOL", "JUP", "BONK", "WIF", "JTO", "RAY", "PYTH", "W", "TRUMP", "RENDER", "TNSR", "DRIFT", "ORCA", "POPCAT", "MEW"];

export const FUNDING_UNITS_NOTE =
  "CoinGecko funding_rate is a percent per funding interval (e.g. 0.008 = 0.008%). The interval is not reported: 8h is assumed for every venue except Hyperliquid (1h, inferred from its 0.00125%/h baseline). Annualized = rate x (24/interval) x 365, simple (no compounding). The exchange endpoint rounds funding to 3 decimals (0.001% per 8h = 1.1% APR resolution); where the global /derivatives list (top 100 tickers only) has the same contract, its more precise value is used.";
export const BASIS_NOTE =
  "Basis = (perp price - index) / index. CoinGecko's index_basis_percentage has the opposite sign ((index - price)/index); it is negated here (checked on 360+ perps, no disagreements). Positive basis = perp above index. Prices are rounded by CoinGecko, so basis for sub-cent tokens is only as precise as CoinGecko's own field.";

export interface PerpTicker {
  exchangeId: string;
  market: string;
  symbol: string;
  base: string;
  target: string;
  last: number | null;
  index: number | null;
  basisPct: number | null;
  fundingRatePct: number | null;
  fundingPrecise: boolean;
  oiUsd: number;
  volumeUsd: number;
  rwaId: string | null;
  tradeUrl: string | null;
}

interface RawExchTicker {
  symbol: string;
  base: string;
  target: string;
  rwa_id?: string | null;
  trade_url?: string | null;
  contract_type: string;
  last: number | null;
  index: number | null;
  index_basis_percentage: number | null;
  funding_rate: number | null;
  open_interest_usd: number | null;
  converted_volume?: { usd?: string | number };
}
interface RawGlobalTicker {
  exchange_id: string;
  symbol: string;
  funding_rate: number | null;
}

let client: CoinGeckoClient | null = null;
function cg(): CoinGeckoClient {
  // Many small independent calls per request: raise the local ceiling (the Pro plan allows far more than 30/min).
  if (!client) client = new CoinGeckoClient({ cacheDir: null, maxRetries: 2, timeoutMs: 25_000, maxRequestsPerMinute: 240 });
  return client;
}

// ---- tiny TTL cache with in-flight de-duplication --------------------------------------------
const mem = new Map<string, { at: number; v: Promise<unknown> }>();
function cached<T>(key: string, ttlMs: number, f: () => Promise<T>): Promise<T> {
  const hit = mem.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.v as Promise<T>;
  const v = f();
  mem.set(key, { at: Date.now(), v });
  v.catch(() => {
    if (mem.get(key)?.v === v) mem.delete(key);
  });
  return v;
}

const num = (x: unknown): number | null => {
  const n = typeof x === "string" ? Number(x) : (x as number);
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

// ---- derivatives --------------------------------------------------------------------------------
export interface DerivSnapshot {
  tickers: PerpTicker[];
  venuesOk: string[];
  venuesFailed: { id: string; error: string }[];
  fetchedAt: number;
  globalTickers: number;
}

function loadDerivatives(): Promise<DerivSnapshot> {
  const p = cached("derivs", 60_000, async () => {
    const c = cg();
    const [global, ...ex] = await Promise.allSettled([
      c.get<RawGlobalTicker[]>("/derivatives", {}, { ttlSec: 0 }),
      ...VENUES.map((v) => c.get<{ name: string; tickers?: RawExchTicker[] }>(`/derivatives/exchanges/${v.id}`, { include_tickers: "unexpired" }, { ttlSec: 0 })),
    ]);
    const precise = new Map<string, number>();
    let globalTickers = 0;
    if (global.status === "fulfilled" && Array.isArray(global.value)) {
      globalTickers = global.value.length;
      for (const g of global.value) {
        const f = num(g.funding_rate);
        if (f !== null) precise.set(`${g.exchange_id}|${g.symbol}`, f);
      }
    }
    const tickers: PerpTicker[] = [];
    const venuesOk: string[] = [];
    const venuesFailed: { id: string; error: string }[] = [];
    ex.forEach((r, i) => {
      const v = VENUES[i];
      if (r.status !== "fulfilled") {
        venuesFailed.push({ id: v.id, error: r.reason instanceof Error ? r.reason.message.replace(/https?:\/\/\S+/g, "").slice(0, 120) : "failed" });
        return;
      }
      venuesOk.push(v.id);
      for (const t of r.value.tickers ?? []) {
        if (t.contract_type !== "perpetual") continue;
        const p = precise.get(`${v.id}|${t.symbol}`);
        const fr = p ?? num(t.funding_rate);
        const ib = num(t.index_basis_percentage);
        tickers.push({
          exchangeId: v.id,
          market: v.label,
          symbol: t.symbol,
          base: t.base,
          target: t.target,
          last: num(t.last),
          index: num(t.index),
          basisPct: ib === null ? null : basisPctFromCoinGecko(ib),
          fundingRatePct: fr,
          fundingPrecise: p !== undefined,
          oiUsd: num(t.open_interest_usd) ?? 0,
          volumeUsd: num(t.converted_volume?.usd) ?? 0,
          rwaId: t.rwa_id ?? null,
          tradeUrl: t.trade_url ?? null,
        });
      }
    });
    if (!tickers.length) throw new Error("CoinGecko derivatives data unavailable");
    return { tickers, venuesOk, venuesFailed, fetchedAt: Date.now(), globalTickers };
  });
  // A snapshot with failed venues is shared with concurrent callers but not kept: the next request retries those venues.
  void p.then((snap) => {
    if (snap.venuesFailed.length && mem.get("derivs")?.v === p) mem.delete("derivs");
  }, () => undefined);
  return p;
}

export interface PerpRow {
  market: string;
  exchangeId: string;
  symbol: string;
  quote: string;
  price: number | null;
  index: number | null;
  basisPct: number | null;
  fundingRatePct: number | null;
  fundingPrecise: boolean;
  intervalHours: number;
  annualizedFundingPct: number | null;
  hedge: { usd: number; pctOfNotional: number; annualizedPct: number; ratePer8h: number } | null;
  oiUsd: number;
  volume24hUsd: number;
  tradeUrl: string | null;
}

export interface PerpsResponse {
  token: string;
  tokens: { token: string; venues: number; oiUsd: number }[];
  rows: PerpRow[];
  summary: {
    venues: number;
    oiUsd: number;
    oiWeightedFundingAnnualizedPct: number | null;
    oiWeightedBasisPct: number | null;
    /** Highest annualized funding among venues with >= 2% of total OI (a short hedge receives the most there). */
    bestShort: { market: string; symbol: string; annualizedPct: number } | null;
  };
  hedge: { notionalUsd: number; days: number; side: HedgeSide; weighted: { usd: number; annualizedPct: number } | null };
  coverage: { venuesQueried: number; venuesOk: string[]; venuesFailed: { id: string; error: string }[]; globalTickers: number; fetchedAt: number; note: string };
  notes: string[];
}

/** The requested token has no perpetual market on the tracked venues (HTTP 400). Carries the tokens that do. */
export class UnsupportedTokenError extends Error {
  constructor(
    token: string,
    readonly tokens: { token: string; venues: number; oiUsd: number }[],
  ) {
    super(`No perpetual futures found for ${token} on the tracked venues. Pick one of: ${tokens.map((t) => t.token).join(", ") || "none available right now"}.`);
  }
}

export async function getPerps(token: string, notionalUsd: number, days: number, side: HedgeSide): Promise<PerpsResponse> {
  const snap = await loadDerivatives();
  const tok = token.toUpperCase();
  const byToken = (t: string) => snap.tickers.filter((x) => perpBaseMatchesToken(x.base, t) && x.oiUsd > 0 && x.fundingRatePct !== null && !x.rwaId);
  const tokens = CANDIDATE_TOKENS.map((t) => {
    const rows = byToken(t);
    return { token: t, venues: new Set(rows.map((r) => r.exchangeId)).size, oiUsd: rows.reduce((a, r) => a + r.oiUsd, 0) };
  }).filter((t) => t.venues > 0);

  const rows: PerpRow[] = byToken(tok)
    .sort((a, b) => b.oiUsd - a.oiUsd)
    .map((t) => {
      const interval = fundingIntervalHours(t.exchangeId);
      const f = t.fundingRatePct as number;
      return {
        market: t.market,
        exchangeId: t.exchangeId,
        symbol: t.symbol,
        quote: t.target,
        price: t.last,
        index: t.index,
        basisPct: t.basisPct,
        fundingRatePct: f,
        fundingPrecise: t.fundingPrecise,
        intervalHours: interval,
        annualizedFundingPct: annualizedFunding(f, interval) * 100,
        hedge: fundingHedgeCost(notionalUsd, f, interval, days, side),
        oiUsd: t.oiUsd,
        volume24hUsd: t.volumeUsd,
        tradeUrl: t.tradeUrl,
      };
    });
  const wf = weightedMean(rows.map((r) => ({ x: r.annualizedFundingPct ?? NaN, w: r.oiUsd })));
  const wb = weightedMean(rows.map((r) => ({ x: r.basisPct ?? NaN, w: r.oiUsd })));
  const totalOi = rows.reduce((a, r) => a + r.oiUsd, 0);
  // Ignore venues with < 2% of total OI (illiquid contracts would otherwise win on noise).
  const best = rows.filter((r) => r.oiUsd >= 0.02 * totalOi).reduce<PerpRow | null>((m, r) => (m === null || (r.annualizedFundingPct ?? -Infinity) > (m.annualizedFundingPct ?? -Infinity) ? r : m), null);
  const weightedHedge =
    wf === null
      ? null
      : (() => {
          // OI-weighted blended rate, converted to the core model's unit (fraction per 8h).
          const r8 = wf / 100 / (3 * 365);
          const sign = side === "long" ? 1 : -1;
          const usd = hedgeFundingCost(notionalUsd, r8, days, side);
          return { usd: Object.is(usd, -0) ? 0 : usd, annualizedPct: sign * wf };
        })();

  // Unknown symbols (not a candidate and no perp rows) are an input error, not an empty table.
  if (!rows.length && !CANDIDATE_TOKENS.includes(tok)) throw new UnsupportedTokenError(tok, tokens);

  const notes = [FUNDING_UNITS_NOTE, BASIS_NOTE];
  if (rows.length && rows.some((r) => !r.fundingPrecise)) notes.push("Funding for rows without 'precise' marking is rounded to 3 decimals by CoinGecko.");
  notes.push(
    "A hedge of a long exposure is a SHORT perp: positive funding is received by the short (negative cost). Funding changes every interval; this is today's rate held flat, not a forecast. Perp hedges carry basis, liquidation and venue risk.",
  );
  return {
    token: tok,
    tokens,
    rows,
    summary: {
      venues: new Set(rows.map((r) => r.exchangeId)).size,
      oiUsd: rows.reduce((a, r) => a + r.oiUsd, 0),
      oiWeightedFundingAnnualizedPct: wf,
      oiWeightedBasisPct: wb,
      bestShort: best && best.annualizedFundingPct !== null ? { market: best.market, symbol: best.symbol, annualizedPct: best.annualizedFundingPct } : null,
    },
    hedge: { notionalUsd, days, side, weighted: weightedHedge },
    coverage: {
      venuesQueried: VENUES.length,
      venuesOk: snap.venuesOk,
      venuesFailed: snap.venuesFailed,
      globalTickers: snap.globalTickers,
      fetchedAt: snap.fetchedAt,
      note: `${VENUES.length} venues queried via /derivatives/exchanges/{id} (the global /derivatives list is capped at ${snap.globalTickers || 100} tickers). Perps with zero open interest or no funding value are hidden.`,
    },
    notes,
  };
}

// ---- xStocks --------------------------------------------------------------------------------------
export interface XStockRow {
  id: string;
  symbol: string;
  name: string;
  ticker: string;
  mint: string;
  onchainPrice: number | null;
  cgPrice: number | null;
  /** Underlying reference from derivatives index (median across perp venues), if any perp exists. */
  underlying: { price: number; venues: string[]; spreadPct: number } | null;
  premiumVsUnderlyingPct: number | null;
  premiumVsCgPct: number | null;
  liquidityUsd: number | null;
  onchainVolume24hUsd: number | null;
  cgVolume24hUsd: number | null;
  warnings: string[];
}

export interface XStocksResponse {
  rows: XStockRow[];
  marketOpen: boolean;
  asOf: number;
  comparison: {
    primary: string;
    secondary: string;
  };
  coverage: {
    category: string;
    categoryCoins: number;
    withSolanaMint: number;
    withOnchainPrice: number;
    withUnderlyingReference: number;
  };
  caveats: string[];
}

interface MarketCoin {
  id: string;
  symbol: string;
  name: string;
  current_price: number | null;
  total_volume: number | null;
}
const MIN_LIQUIDITY_USD = 50_000;

async function solanaMintMap(): Promise<Map<string, string>> {
  return cached("coinlist", 6 * 3600_000, async () => {
    const list = await cg().get<{ id: string; platforms?: Record<string, string | null> }[]>("/coins/list", { include_platform: true }, { ttlSec: 0 });
    const m = new Map<string, string>();
    for (const c of list) {
      const a = c.platforms?.solana;
      if (a) m.set(c.id, a);
    }
    return m;
  });
}

async function categoryMarkets(category: string): Promise<MarketCoin[]> {
  return cached(`cat:${category}`, 120_000, async () => {
    const out: MarketCoin[] = [];
    for (let page = 1; page <= 4; page++) {
      const r = await cg().get<MarketCoin[]>("/coins/markets", { vs_currency: "usd", category, per_page: 250, page, order: "market_cap_desc" }, { ttlSec: 0 });
      out.push(...r);
      if (r.length < 250) break;
    }
    return out;
  });
}

export const XSTOCKS_CATEGORY = "xstocks-ecosystem";

export async function getXStocks(): Promise<XStocksResponse> {
  const [markets, mints, snap] = await Promise.all([categoryMarkets(XSTOCKS_CATEGORY), solanaMintMap(), loadDerivatives().catch(() => null)]);
  const withMint = markets.map((m) => ({ m, mint: mints.get(m.id) })).filter((x): x is { m: MarketCoin; mint: string } => !!x.mint);

  const prices = new Map<string, { price: number | null; reserve: number | null; vol: number | null }>();
  for (let i = 0; i < withMint.length; i += 100) {
    const chunk = withMint.slice(i, i + 100).map((x) => x.mint);
    const r = await cg().getSimplePrice(BASE, chunk, { ttlSec: 0 });
    const a = r.data.attributes;
    for (const addr of chunk) prices.set(addr, { price: num(a.token_prices?.[addr]), reserve: num(a.total_reserve_in_usd?.[addr]), vol: num(a.h24_volume_usd?.[addr]) });
  }

  // Underlying reference: indices of stock perps (rwa_id set), grouped by ticker.
  const idxByTicker = new Map<string, { index: number; market: string }[]>();
  for (const t of snap?.tickers ?? []) {
    if (!t.rwaId || !(t.index && t.index > 0)) continue;
    const k = perpBaseToTicker(t.base);
    const arr = idxByTicker.get(k) ?? [];
    arr.push({ index: t.index, market: t.market });
    idxByTicker.set(k, arr);
  }

  const now = new Date();
  const marketOpen = usEquityMarketOpen(now);
  const rows: XStockRow[] = withMint.map(({ m, mint }) => {
    const p = prices.get(mint);
    const ticker = xStockTicker(m.symbol);
    const ix = idxByTicker.get(ticker);
    let underlying: XStockRow["underlying"] = null;
    if (ix?.length) {
      const med = median(ix.map((x) => x.index)) as number;
      const lo = Math.min(...ix.map((x) => x.index));
      const hi = Math.max(...ix.map((x) => x.index));
      underlying = { price: med, venues: [...new Set(ix.map((x) => x.market))], spreadPct: med > 0 ? ((hi - lo) / med) * 100 : 0 };
    }
    const onchain = p?.price ?? null;
    const warnings: string[] = [];
    if (onchain === null) warnings.push("no onchain price");
    if ((p?.reserve ?? 0) < MIN_LIQUIDITY_USD) warnings.push(`thin liquidity (< $${MIN_LIQUIDITY_USD / 1000}k): premium is noise`);
    if (underlying && underlying.spreadPct > 1) warnings.push("perp indices disagree by > 1%");
    return {
      id: m.id,
      symbol: m.symbol.toUpperCase(),
      name: m.name,
      ticker,
      mint,
      onchainPrice: onchain,
      cgPrice: m.current_price,
      underlying,
      premiumVsUnderlyingPct: onchain !== null && underlying ? premiumPct(onchain, underlying.price) : null,
      premiumVsCgPct: onchain !== null && m.current_price ? premiumPct(onchain, m.current_price) : null,
      liquidityUsd: p?.reserve ?? null,
      onchainVolume24hUsd: p?.vol ?? null,
      cgVolume24hUsd: m.total_volume,
      warnings,
    };
  });
  rows.sort((a, b) => (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1));

  return {
    rows,
    marketOpen,
    asOf: Date.now(),
    comparison: {
      primary:
        "Onchain Solana DEX price (CoinGecko onchain simple token price) vs the underlying stock's index price from CoinGecko derivatives (median of the index field across perp venues listing the ticker).",
      secondary:
        "Onchain Solana DEX price vs the CoinGecko aggregated price of the same xStock (cross-venue premium, not a premium to the stock).",
    },
    coverage: {
      category: XSTOCKS_CATEGORY,
      categoryCoins: markets.length,
      withSolanaMint: withMint.length,
      withOnchainPrice: rows.filter((r) => r.onchainPrice !== null).length,
      withUnderlyingReference: rows.filter((r) => r.underlying).length,
    },
    caveats: [
      "CoinGecko exposes no direct spot price for the underlying stock. The underlying reference is the index price of exchange perpetuals on that stock (only for tickers with a perp; tokens without one show the cross-venue comparison only, never an invented reference).",
      marketOpen
        ? "US regular session appears open (holidays not modelled)."
        : "US regular session is closed now (weekend/after hours; holidays not modelled): perp indices can be stale or off-hours quotes, and DEX prices can drift from the last close, so premiums here are not arbitrageable.",
      "xStocks are tracker certificates (Backed/xStocks). Dividends and corporate actions can change the token-per-share ratio, which shows up as a persistent premium or discount.",
      `Premium is flagged as noise when pool liquidity is below $${MIN_LIQUIDITY_USD.toLocaleString("en-US")}. Onchain liquidity is the total reserve across the token's pools as reported by CoinGecko.`,
    ],
  };
}
