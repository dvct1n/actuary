// Small shared helpers for the core models. Pure, deterministic, no deps.
import type { Candle, PoolRecord, UnixSec } from "../types";

export const DAY: number = 86_400;

/** Deterministic PRNG (mulberry32). Returns floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal draw via Box-Muller using the supplied uniform RNG. */
export function randNormal(rng: () => number): number {
  let u = 0;
  while (u <= 1e-12) u = rng();
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** Sample standard deviation (n-1 denominator). 0 when fewer than 2 values. */
export function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return Math.sqrt(s / (xs.length - 1));
}

/**
 * Resample candles (daily or intraday) to one bar per UTC day.
 * Bar t = the t of the LAST candle in that day (so no information from later in
 * the day leaks into an earlier timestamp); o = first open, c = last close,
 * h/l = extremes, v = summed volume. Input need not be sorted.
 */
export function toDailyBars(candles: Candle[]): Candle[] {
  const sorted = [...candles].filter((c) => Number.isFinite(c.c) && c.c > 0).sort((a, b) => a.t - b.t);
  const out: Candle[] = [];
  let curDay = Number.NaN;
  for (const k of sorted) {
    const day = Math.floor(k.t / DAY);
    const last = out[out.length - 1];
    if (day === curDay && last) {
      last.t = k.t;
      last.c = k.c;
      last.h = Math.max(last.h, k.h);
      last.l = Math.min(last.l, k.l);
      last.v += k.v;
    } else {
      curDay = day;
      out.push({ t: k.t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v });
    }
  }
  return out;
}

/** Index of the last element with t <= time in an ascending array, or -1. */
export function lastIndexAtOrBefore(arr: { t: number }[], time: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].t <= time) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** A historical reserve (TVL) observation. */
export interface ReservePoint {
  t: UnixSec;
  reserveUsd: number;
}

/**
 * PoolRecord plus an optional reserve history. types.ts has only the latest
 * reserve; if the data layer can provide a history, attach it here and all
 * models will prefer it (and become strictly lookahead-free for liquidity).
 */
export type PoolWithHistory = PoolRecord & { reserveHistory?: ReservePoint[] };

/**
 * Pool liquidity (USD TVL) at time t.
 * 1) If `reserveHistory` is present: last observation at or before t.
 * 2) Otherwise a constant-product proxy: with no liquidity adds/removes,
 *    TVL = 2*sqrt(k*P) so TVL_t = TVL_now * sqrt(P_t / P_now), anchored at the
 *    snapshot's `reserveUsd` and the last candle close.
 *    CAVEAT: the anchor is the snapshot (end-of-data) state, a mild lookahead in
 *    the liquidity LEVEL. Liquidity removals (rugs) after t leak into the proxy.
 */
export function reserveAt(pool: PoolWithHistory, t: UnixSec): number {
  const hist = pool.reserveHistory;
  if (hist && hist.length > 0) {
    const sorted = isSortedByT(hist) ? hist : [...hist].sort((a, b) => a.t - b.t);
    const i = lastIndexAtOrBefore(sorted, t);
    return i >= 0 ? Math.max(0, sorted[i].reserveUsd) : 0;
  }
  // Latest raw candle at or before t, and latest overall (no resampling, so an intraday
  // candle later on the same day cannot hide or alter the price known at t).
  let atT: Candle | null = null;
  let last: Candle | null = null;
  for (const c of pool.candles) {
    if (!(c.c > 0)) continue;
    if (c.t <= t && (!atT || c.t >= atT.t)) atT = c;
    if (!last || c.t >= last.t) last = c;
  }
  if (!last) return Math.max(0, pool.reserveUsd);
  if (!atT) return 0;
  return Math.max(0, pool.reserveUsd) * Math.sqrt(atT.c / last.c);
}

function isSortedByT(a: { t: number }[]): boolean {
  for (let i = 1; i < a.length; i++) if (a[i].t < a[i - 1].t) return false;
  return true;
}

/** Pool start time: createdAt if sane, else first candle. */
export function poolStartT(pool: PoolRecord): UnixSec {
  let first = Number.POSITIVE_INFINITY;
  for (const c of pool.candles) if (c.t < first) first = c.t;
  if (!Number.isFinite(first)) first = pool.createdAt;
  if (Number.isFinite(pool.createdAt) && pool.createdAt > 0) return Math.min(pool.createdAt, first);
  return first;
}

/** Sum of candle volume (USD) with t - days*DAY < candle.t <= t. Uses only data known at t. */
export function trailingVolumeUsd(pool: PoolRecord, t: UnixSec, days = 1): number {
  let v = 0;
  for (const c of pool.candles) if (c.t <= t && c.t > t - days * DAY && Number.isFinite(c.v) && c.v > 0) v += c.v;
  return v;
}

/**
 * Upper bound on daily turnover (24h volume / TVL) used to floor the liquidity proxy.
 * Calibrated on the 2026-12-06 CoinGecko snapshot cross-section (295 Solana pools with TVL > $1k and
 * 24h volume > $100): turnover p50 0.06, p90 0.58, p95 1.9, p99 6.2. 5 sits between p95 and p99, so the
 * floor binds only when the sqrt-price proxy is implausibly small for the volume that actually traded.
 * It is one global constant (no per-pool future information).
 */
export const MAX_DAILY_TURNOVER = 5;

/**
 * Liquidity (USD TVL) used for execution costs at time t.
 * - With a reserve history: that history (reserveAt).
 * - Otherwise the sqrt-price proxy (reserveAt), floored at trailing-24h volume / MAX_DAILY_TURNOVER.
 *   The proxy assumes constant k anchored at the snapshot reserve. For a pool that later pumped it gives a
 *   tiny historical TVL (exact only if no liquidity was ever added); the floor stops that from producing
 *   absurd slippage on a pool that demonstrably traded large volume. The floor only ever RAISES the
 *   estimate, i.e. it can only make honest-mode costs smaller (it never inflates the graveyard effect).
 */
export function liquidityEstimate(pool: PoolWithHistory, t: UnixSec): number {
  const r = reserveAt(pool, t);
  if (pool.reserveHistory && pool.reserveHistory.length > 0) return r;
  return Math.max(r, trailingVolumeUsd(pool, t, 1) / MAX_DAILY_TURNOVER);
}
