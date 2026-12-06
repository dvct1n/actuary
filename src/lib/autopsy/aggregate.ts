// Pure aggregation of priced swaps into the autopsy summary.
import type { Swap } from "./swaps";

export interface PricedSwap extends Swap {
  refPriceUsd: number;
  costUsd: number;
  costPct: number;
}

export interface TokenExposure {
  token: string;
  symbol: string;
  pool: string;
  dex: string;
  buys: number;
  sells: number;
  boughtUsd: number;
  soldUsd: number;
  boughtTokens: number;
  soldTokens: number;
  costUsd: number;
  /** pool death result; null when unknown (no candles). */
  died: boolean | null;
  deathT: number | null;
  deathCause: string | null;
  /** Model p7d/p30d of the pool now (only meaningful when alive). */
  p7d: number | null;
  p30d: number | null;
  /** Last known price (USD) and the open-position estimate from this window's flows. */
  priceUsd: number | null;
  openTokens: number;
  openValueUsd: number;
}

export interface Summary {
  swapsFetched: number;
  swapsAnalyzed: number; // priced and in totals
  volumeUsd: number; // of analyzed swaps
  totalCostUsd: number;
  /** Sum of trades that cost money / of trades that beat the reference (both positive numbers). */
  adverseCostUsd: number;
  favorableUsd: number;
  medianCostPct: number | null;
  costBps: number;
  worst: PricedSwap[];
  capitalBoughtUsd: number;
  capitalIntoDeadPoolsUsd: number;
  pctCapitalIntoDeadPools: number;
  openValueUsd: number;
  openWeightedP7d: number | null;
}

export function worstTrades(swaps: PricedSwap[], n = 5): PricedSwap[] {
  return [...swaps].sort((a, b) => b.costUsd - a.costUsd).slice(0, n);
}

/**
 * Capital deployed = USD of BUYS. A buy is "into a dead pool" when the pool's detected death
 * happened after the buy (or the pool is dead at all and the buy time is unknown to precede it).
 * Buys at/after deathT are not counted (the pool was already dead; that is a different failure).
 */
export function deadPoolCapital(buys: { usd: number; t: number; pool: string }[], deathT: Map<string, number | null>): { boughtUsd: number; deadUsd: number } {
  let boughtUsd = 0;
  let deadUsd = 0;
  for (const b of buys) {
    boughtUsd += b.usd;
    const d = deathT.get(b.pool);
    if (d != null && b.t <= d) deadUsd += b.usd;
  }
  return { boughtUsd, deadUsd };
}

/** Open-value-weighted mean p7d over positions with a model estimate. */
export function weightedP7d(rows: { openValueUsd: number; p7d: number | null }[]): number | null {
  let w = 0;
  let s = 0;
  for (const r of rows) {
    if (r.p7d == null || !(r.openValueUsd > 0)) continue;
    w += r.openValueUsd;
    s += r.openValueUsd * r.p7d;
  }
  return w > 0 ? s / w : null;
}

/** One-line coverage note. No swaps -> an explicit empty-state sentence; skip reasons only when there are any. */
export function coverageNote(analyzed: number, fetched: number, truncated: boolean, skipped: Record<string, number>): string {
  if (fetched === 0) return "No swaps found in this window.";
  const reasons = Object.entries(skipped).filter(([, v]) => v > 0);
  const total = reasons.reduce((a, [, v]) => a + v, 0);
  const more = truncated ? " (wallet has more; only the newest were fetched)" : "";
  const why = reasons.length ? `: ${reasons.map(([k, v]) => `${v} ${k.replace(/_/g, " ")}`).join(", ")}` : "";
  return `Analyzed ${analyzed} of ${fetched} swaps${more}; ${total} skipped${why}.`;
}
