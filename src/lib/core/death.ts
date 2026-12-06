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
  /**
   * Days whose total volume is below this (USD) do not count as activity for the inactivity rule
   * (nor for censorAtLastActivity). Real data: dead pools keep receiving sporadic dust trades
   * ($0.01-$10, bots), which reset a "no candle" clock forever. Default 0 (any candle is activity).
   * A pool that never had an active day is treated as alive only on its first day.
   */
  minActiveVolumeUsd: number;
  /**
   * Dex ids whose pools are launchpad bonding curves (pump.fun, Meteora DBC, LaunchLab...).
   * A curve that fills "graduates": trading moves to a new AMM pool and the curve pool goes
   * silent. That silence is a success, not a death, so an inactivity death on such a pool is
   * re-labelled as right-censored ("migrated") when its last close looks like a filled curve
   * (see graduationNearPeakFrac / graduationMinMultiple). Matched case-insensitively against pool.dex.
   */
  bondingCurveDexes: string[];
  /**
   * When the pool is not dead, end follow-up at the last candle's day (last t + 1 day) instead
   * of asOf. A pool silent for fewer than maxInactiveDays before asOf may already be dead; only
   * its last trade proves it was alive, so counting the silent days as survival biases hazards
   * down near the end of the data (and near a train/test split). Default false (follow-up to asOf).
   */
  censorAtLastActivity: boolean;
  /** Graduation heuristic: last close >= this fraction of the peak close. Default 0.5. */
  graduationNearPeakFrac: number;
  /**
   * ...and last close >= this multiple of the first open (a filled pump.fun curve prices the
   * token ~15x its starting price). Default 5. Stops a one-day curve that simply died from
   * looking "near its peak".
   */
  graduationMinMultiple: number;
}

export const DEFAULT_DEATH_CONFIG: DeathConfig = {
  crashFrac: 0.05,
  recoveryFrac: 0.1,
  minReserveUsd: 1_000,
  maxInactiveDays: 14,
  minActiveVolumeUsd: 0,
  censorAtLastActivity: false,
  bondingCurveDexes: ["pump-fun", "meteora-dbc", "raydium-launchlab", "moonshot", "bags-fm"],
  graduationNearPeakFrac: 0.5,
  graduationMinMultiple: 5,
};

/**
 * Death definition used for models trained on CoinGecko snapshots (scripts/train.ts): a day only
 * counts as alive with >= $100 of volume, and follow-up of a live pool ends at its last active day.
 * Use the same config wherever a death label must match the trained model.
 */
export const COINGECKO_DEATH_CONFIG: Partial<DeathConfig> = { minActiveVolumeUsd: 100, censorAtLastActivity: true };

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
  /**
   * Bonding-curve pool that went silent after (apparently) filling its curve: trading moved to
   * another pool. Not a death; follow-up ends (right-censored) at censorT.
   */
  migrated?: boolean;
  /** End of follow-up when it is earlier than asOf (migrated pools; censorAtLastActivity). */
  censorT?: UnixSec | null;
}

export interface DetectDeathOptions {
  reserves?: ReservePoint[];
  /** Start of life; defaults to the first candle t. */
  startT?: UnixSec;
  /** End of observation window (e.g. data snapshot time). Defaults to the last candle t. */
  asOf?: UnixSec;
  config?: Partial<DeathConfig>;
  /** The pool is a launchpad bonding curve (enables the graduation rule). poolDeath sets it from pool.dex. */
  bondingCurve?: boolean;
}

/**
 * Detect death from a candle series (+ optional reserve history).
 * Candles are resampled to daily closes first (works for daily or intraday input).
 *
 * Crash rule: died at the first day i where close_i <= crashFrac * peak_i
 * (peak_i = running max close up to and including i) AND every later close is
 * < recoveryFrac * peak_i. A crash on the very last day counts (nothing recovered).
 * Liquidity rule: first reserve point < minReserveUsd with no later point >= minReserveUsd.
 * Inactivity rule: see DeathConfig.maxInactiveDays (only when asOf is given); with
 * minActiveVolumeUsd > 0, dust days do not count as activity, so death is dated at the last
 * active day + 1 day.
 * The earliest of the triggered rules wins.
 * Graduation: with opts.bondingCurve, an inactivity death whose last close is near the peak and
 * far above the first open is returned as censored at last bar + 1 day, migrated = true.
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

  // Last active bar (daily volume >= minActiveVolumeUsd; NaN volume counts as active).
  // Never active: the pool is only known to exist on its first bar.
  let lastActive = 0;
  for (let i = bars.length - 1; i >= 0; i--)
    if (!(bars[i].v < cfg.minActiveVolumeUsd)) {
      lastActive = i;
      break;
    }
  const lastActiveT = bars.length ? bars[lastActive].t : startT;

  // Inactivity rule.
  if (opts.asOf !== undefined && bars.length > 0 && Number.isFinite(cfg.maxInactiveDays)) {
    if (opts.asOf - lastActiveT > cfg.maxInactiveDays * DAY) {
      consider(lastActiveT + DAY, "inactive", bars[lastActive].c);
    }
  }

  const b = best as { t: UnixSec; cause: DeathCause; price: number | null } | null;
  if (b && b.cause === "inactive" && opts.bondingCurve && bars.length > 0) {
    let peak = 0;
    for (let i = 0; i <= lastActive; i++) peak = Math.max(peak, bars[i].c);
    const lastC = bars[lastActive].c;
    const firstO = bars[0].o > 0 ? bars[0].o : bars[0].c;
    if (lastC >= cfg.graduationNearPeakFrac * peak && lastC >= cfg.graduationMinMultiple * firstO) {
      const censorT = Math.min(b.t, endT);
      return {
        died: false,
        deathT: null,
        durationDays: Math.max(0, (censorT - startT) / DAY),
        censored: true,
        cause: null,
        deathPrice: null,
        migrated: true,
        censorT,
      };
    }
  }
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
  if (cfg.censorAtLastActivity && bars.length > 0 && lastActiveT + DAY < endT) {
    const censorT = lastActiveT + DAY;
    return {
      died: false,
      deathT: null,
      durationDays: Math.max(0, (censorT - startT) / DAY),
      censored: true,
      cause: null,
      deathPrice: null,
      censorT,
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

/** true when pool.dex is one of cfg.bondingCurveDexes (case-insensitive). */
export function isBondingCurveDex(dex: string | undefined, config: Partial<DeathConfig> = {}): boolean {
  const list = config.bondingCurveDexes ?? DEFAULT_DEATH_CONFIG.bondingCurveDexes;
  const d = (dex ?? "").toLowerCase();
  return list.some((x) => x.toLowerCase() === d);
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
    bondingCurve: isBondingCurveDex(pool.dex, opts.config),
  });
}
