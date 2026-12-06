// Pool "death" definition: the actuarial event the whole app is about.
import type { Candle, PoolRecord, UnixSec } from "../types";
import { DAY, poolStartT, toDailyBars, type PoolWithHistory, type ReservePoint } from "./util";

export interface DeathConfig {
  /** Death if daily close <= crashFrac * running peak close. Default 0.05 (a >95% crash). */
  crashFrac: number;
  /** ...and no later close recovers above recoveryFrac * that peak. Default 0.10. */
  recoveryFrac: number;
  /** Death if reserve (TVL) falls below this and never recovers above it. Default $1,000. Only used when a reserve series is given. */
  minReserveUsd: number;
  /**
   * Inactivity death: if `asOf` is given and the pool has had no candle for more than
   * this many days before asOf, it is dead from (last candle + 1 day). Default 14.
   * CoinGecko omits candles for days without trades, so dead pools often just stop.
   * Set to Infinity to disable.
   */
  maxInactiveDays: number;
}

export const DEFAULT_DEATH_CONFIG: DeathConfig = {
  crashFrac: 0.05,
  recoveryFrac: 0.1,
  minReserveUsd: 1_000,
  maxInactiveDays: 14,
};

export type DeathCause = "crash" | "liquidity" | "inactive";

export interface DeathResult {
  died: boolean;
  /** Unix seconds of death (first day the death condition holds), null if alive/censored. */
  deathT: UnixSec | null;
  /** Days from start to death (if died) or to end of observation (if censored). */
  durationDays: number;
  /** true when the pool was still alive at the end of observation (right-censored). */
  censored: boolean;
  cause: DeathCause | null;
  /** Price (daily close) at death, when died; useful to mark positions. */
  deathPrice: number | null;
}

export interface DetectDeathOptions {
  reserves?: ReservePoint[];
  /** Start of life; defaults to the first candle t. */
  startT?: UnixSec;
  /** End of observation window (e.g. data snapshot time). Defaults to the last candle t. */
  asOf?: UnixSec;
  config?: Partial<DeathConfig>;
}

/**
 * Detect death from a candle series (+ optional reserve history).
 * Candles are resampled to daily closes first (works for daily or intraday input).
 *
 * Crash rule: died at the first day i where close_i <= crashFrac * peak_i
 * (peak_i = running max close up to and including i) AND every later close is
 * < recoveryFrac * peak_i. A crash on the very last day counts (nothing recovered).
 * Liquidity rule: first reserve point < minReserveUsd with no later point >= minReserveUsd.
 * Inactivity rule: see DeathConfig.maxInactiveDays (only when asOf is given).
 * The earliest of the triggered rules wins.
 */
export function detectDeath(candles: Candle[], opts: DetectDeathOptions = {}): DeathResult {
  const cfg = { ...DEFAULT_DEATH_CONFIG, ...(opts.config ?? {}) };
  const bars = toDailyBars(candles);
  const startT = opts.startT ?? (bars.length ? bars[0].t : 0);
  const lastT = bars.length ? bars[bars.length - 1].t : startT;
  const endT = Math.max(opts.asOf ?? lastT, lastT);

  let best: { t: UnixSec; cause: DeathCause; price: number | null } | null = null;
  const consider = (t: UnixSec, cause: DeathCause, price: number | null) => {
    if (!best || t < best.t) best = { t, cause, price };
  };

  // Crash rule. suffixMax[i] = max close over bars i..end.
  if (bars.length > 0) {
    const n = bars.length;
    const suffixMax = new Array<number>(n + 1);
    suffixMax[n] = Number.NEGATIVE_INFINITY;
    for (let i = n - 1; i >= 0; i--) suffixMax[i] = Math.max(bars[i].c, suffixMax[i + 1]);
    let peak = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < n; i++) {
      peak = Math.max(peak, bars[i].c);
      if (bars[i].c <= cfg.crashFrac * peak && suffixMax[i + 1] < cfg.recoveryFrac * peak) {
        consider(bars[i].t, "crash", bars[i].c);
        break;
      }
    }
  }

  // Liquidity rule.
  if (opts.reserves && opts.reserves.length > 0) {
    const rs = [...opts.reserves].sort((a, b) => a.t - b.t);
    // Earliest index i such that r_i .. r_end are all < minReserveUsd (never recovers).
    let candidate: ReservePoint | null = null;
    for (let i = rs.length - 1; i >= 0 && rs[i].reserveUsd < cfg.minReserveUsd; i--) candidate = rs[i];
    if (candidate) {
      const j = bars.findIndex((b) => b.t >= candidate!.t);
      const price = j >= 0 ? bars[j].c : bars.length ? bars[bars.length - 1].c : null;
      consider(candidate.t, "liquidity", price);
    }
  }

  // Inactivity rule.
  if (opts.asOf !== undefined && bars.length > 0 && Number.isFinite(cfg.maxInactiveDays)) {
    if (opts.asOf - lastT > cfg.maxInactiveDays * DAY) {
      consider(lastT + DAY, "inactive", bars[bars.length - 1].c);
    }
  }

  const b = best as { t: UnixSec; cause: DeathCause; price: number | null } | null;
  if (b) {
    return {
      died: true,
      deathT: b.t,
      durationDays: Math.max(0, (b.t - startT) / DAY),
      censored: false,
      cause: b.cause,
      deathPrice: b.price,
    };
  }
  return {
    died: false,
    deathT: null,
    durationDays: Math.max(0, (endT - startT) / DAY),
    censored: true,
    cause: null,
    deathPrice: null,
  };
}

/** Convenience: death of a PoolRecord, starting at its creation time. */
export function poolDeath(
  pool: PoolWithHistory,
  opts: { asOf?: UnixSec; config?: Partial<DeathConfig> } = {},
): DeathResult {
  return detectDeath(pool.candles, {
    reserves: pool.reserveHistory,
    startT: poolStartT(pool as PoolRecord),
    asOf: opts.asOf,
    config: opts.config,
  });
}
