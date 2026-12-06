// Pure perp-funding / basis / premium maths for the Hedge & RWA monitor.
//
// UNITS (verified live against CoinGecko /derivatives and /derivatives/exchanges/{id}):
//  - `funding_rate` is a PERCENT per funding interval, not a fraction. Binance SOLUSDT shows 0.008
//    (= 0.008% = 0.00008), the classic 0.01% default shows as 0.01, and 3-decimal rounding is visible
//    on the exchange endpoint. CoinGecko does NOT report the funding interval. Most CEX perps settle
//    every 8h; Hyperliquid settles hourly (its baseline 0.00125%/h shows up as 0.001), so we map
//    the interval per venue (an assumption, flagged in the UI).
//  - `index_basis_percentage` is (index - last) / index * 100, i.e. the SIGN IS INVERTED versus the usual
//    "perp premium" convention (checked on 360+ perps across 3 venues: 0 sign disagreements after
//    negating). We expose basisPct = (last - index) / index * 100 = -index_basis_percentage.
import { hedgeFundingCost } from "../core/cost";

export const DEFAULT_FUNDING_INTERVAL_HOURS = 8;

/** Funding interval (hours) per CoinGecko derivatives exchange id. Assumed, not reported by CoinGecko. */
export const FUNDING_INTERVAL_HOURS: Record<string, number> = {
  hyperliquid: 1,
};

export function fundingIntervalHours(exchangeId: string): number {
  return FUNDING_INTERVAL_HOURS[exchangeId] ?? DEFAULT_FUNDING_INTERVAL_HOURS;
}

/** CoinGecko funding_rate (percent per interval) -> fraction per interval. */
export function fundingPctToFraction(fundingRatePct: number): number {
  return fundingRatePct / 100;
}

/** Normalize to the core model's unit: fraction per 8h. */
export function ratePer8hFraction(fundingRatePct: number, intervalHours: number): number {
  return (fundingRatePct / 100) * (8 / intervalHours);
}

/** Simple (non-compounded) annualized funding as a fraction: rate * (24/interval) * 365. */
export function annualizedFunding(fundingRatePct: number, intervalHours: number): number {
  return (fundingRatePct / 100) * (24 / intervalHours) * 365;
}

/** Compounded annualized funding (APY), fraction. */
export function annualizedFundingCompounded(fundingRatePct: number, intervalHours: number): number {
  const n = (24 / intervalHours) * 365;
  return (1 + fundingRatePct / 100) ** n - 1;
}

/** Perp basis in %, conventional sign (positive = perp trades above index). Input is CoinGecko's inverted field. */
export function basisPctFromCoinGecko(indexBasisPercentage: number): number {
  const b = -indexBasisPercentage;
  return Object.is(b, -0) ? 0 : b;
}

export function basisPct(last: number, index: number): number {
  return index > 0 ? ((last - index) / index) * 100 : NaN;
}

export type HedgeSide = "long" | "short";

export interface HedgeCost {
  /** USD paid over the horizon (negative = received), via core hedgeFundingCost. */
  usd: number;
  /** usd as % of notional. */
  pctOfNotional: number;
  /** Annualized cost as % of notional (sign as `usd`). */
  annualizedPct: number;
  ratePer8h: number;
}

/**
 * Funding cost of holding a perp hedge for `days`. A hedge of a long spot/LP exposure is a SHORT perp:
 * positive funding means the short RECEIVES (negative cost). Delegates to core hedgeFundingCost.
 */
export function fundingHedgeCost(
  notionalUsd: number,
  fundingRatePct: number,
  intervalHours: number,
  days: number,
  side: HedgeSide = "short",
): HedgeCost {
  const r8 = ratePer8hFraction(fundingRatePct, intervalHours);
  const usd = hedgeFundingCost(notionalUsd, r8, days, side);
  const sign = side === "long" ? 1 : -1;
  const ann = sign * annualizedFunding(fundingRatePct, intervalHours) * 100;
  return {
    usd,
    pctOfNotional: notionalUsd > 0 ? (usd / notionalUsd) * 100 : 0,
    annualizedPct: Object.is(ann, -0) ? 0 : ann,
    ratePer8h: r8,
  };
}

/**
 * Delta of a 50/50 constant-product LP position at the current price: half the position value is the
 * volatile token. This is the notional a delta-neutral perp hedge would short TODAY; it drifts as the
 * price moves (negative gamma / IL) and does not cover pool death. Concentrated pools differ.
 */
export function lpHedgeNotional(positionUsd: number): number {
  return Math.max(0, positionUsd) / 2;
}

export function weightedMean(values: { x: number; w: number }[]): number | null {
  let sw = 0;
  let s = 0;
  for (const v of values) {
    if (!Number.isFinite(v.x) || !(v.w > 0)) continue;
    sw += v.w;
    s += v.x * v.w;
  }
  return sw > 0 ? s / sw : null;
}

export function median(xs: number[]): number | null {
  const a = xs.filter(Number.isFinite).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Premium (+) / discount (-) of `price` over `reference`, in %. */
export function premiumPct(price: number, reference: number): number | null {
  if (!(price > 0) || !(reference > 0)) return null;
  return (price / reference - 1) * 100;
}

/** Regular US equity session (Mon-Fri 09:30-16:00 America/New_York). Holidays are NOT modelled. */
export function usEquityMarketOpen(at: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wd = get("weekday");
  if (wd === "Sat" || wd === "Sun") return false;
  const mins = (Number(get("hour")) % 24) * 60 + Number(get("minute"));
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

/** xStock symbol on CoinGecko ("nvdax") -> underlying ticker ("NVDA"). */
export function xStockTicker(symbol: string): string {
  const s = symbol.toUpperCase();
  return s.endsWith("X") && s.length > 1 ? s.slice(0, -1) : s;
}

/** Perp base symbols seen on venues for stocks: "AAPL", "IO:AAPL", "AAPLSTOCK", "xyz:AAPL". */
export function perpBaseToTicker(base: string): string {
  let b = base.toUpperCase();
  const colon = b.lastIndexOf(":");
  if (colon >= 0) b = b.slice(colon + 1);
  if (b.endsWith("STOCK") && b.length > 5) b = b.slice(0, -5);
  return b;
}

/** Match a perp base like 1000BONK / kBONK / BONK to a token symbol. */
export function perpBaseMatchesToken(base: string, token: string): boolean {
  const b = base.toUpperCase();
  const t = token.toUpperCase();
  return b === t || b === `1000${t}` || b === `K${t}` || b === `1M${t}` || b === `1000000${t}`;
}
