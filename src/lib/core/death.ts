// Pool "death" definition: the actuarial event the whole app is about.
import type { Candle, PoolRecord, UnixSec } from "../types";
import { DAY, lastIndexAtOrBefore, poolStartT, toDailyBars, type PoolWithHistory, type ReservePoint } from "./util";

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

// ====================================================================== point-in-time death state

/**
 * A spell during which the pool is dead by the app's rule judged point-in-time: at every t in [fromT, toT) the hindsight
 * rule (`detectDeath` with asOf = t on the candles up to t) says dead. toT = null: still dead at asOf.
 */
export interface DeathSpell {
  /** First moment the rule fires (the declaration; observable then). */
  fromT: UnixSec;
  /** First moment it stops holding (a later active day, or a close back above recoveryFrac x the peak); null = never by asOf. */
  toT: UnixSec | null;
  cause: DeathCause;
  /** Close of the last daily bar at or before fromT: the last price a holder saw when the rule fired. */
  price: number;
}

/**
 * Point-in-time death history of one pool, up to asOf. Everything in it at time t depends only on data up to t,
 * so two pools with identical candles up to t get the same state and the same spells starting at or before t.
 */
export interface DeathTimeline {
  /** Disjoint, sorted dead spells (overlapping crash / inactivity spells are merged; the earlier start names the cause). */
  spells: DeathSpell[];
  /**
   * Bonding curve whose silence was judged a graduation (detectDeath's rule, applied when the silence reaches
   * maxInactiveDays): follow-up ends here (right-censored), and no spell starts at or after it.
   */
  migratedT: UnixSec | null;
  asOf: UnixSec;
}

/**
 * Point-in-time death state (see DeathSpell). Rules, each judged with data up to t only:
 * - Crash: the close of a bar i is <= crashFrac x running peak close, and no close after i (up to t) is back
 *   >= recoveryFrac x that peak. It fires at the close of bar i (a >95% drawdown is visible then) and holds until a
 *   recovery close. The hindsight rule's "never recovers" is replaced by "has not recovered yet".
 * - Inactivity: t - (close of the last bar with volume >= minActiveVolumeUsd, else the first bar) >= maxInactiveDays.
 *   It fires at lastActive + maxInactiveDays and holds until the next active bar. (detectDeath uses a strict ">", which
 *   differs only at that exact instant.)
 * - Liquidity (reserve history only): from a reserve point < minReserveUsd until the next point >= minReserveUsd.
 * - Graduation (opts.bondingCurve): when an inactivity spell starts and the last active close is >= graduationNearPeakFrac
 *   x the peak so far and >= graduationMinMultiple x the first open, the curve migrated: migratedT = that time.
 */
export function deathTimeline(candles: Candle[], opts: DetectDeathOptions = {}): DeathTimeline {
  const cfg = { ...DEFAULT_DEATH_CONFIG, ...(opts.config ?? {}) };
  const all = toDailyBars(candles);
  const asOf = opts.asOf ?? (all.length ? all[all.length - 1].t : (opts.startT ?? 0));
  const bars = all.filter((b) => b.t <= asOf);
  const n = bars.length;
  const raw: DeathSpell[] = [];
  const priceAt = (t: UnixSec): number => {
    const i = lastIndexAtOrBefore(bars, t);
    return i >= 0 ? bars[i].c : n ? bars[0].c : Number.NaN;
  };
  let migratedT: UnixSec | null = null;
  if (n > 0) {
    // Crash spells. Consecutive crash days under the same peak share the same recovery bar.
    let peak = Number.NEGATIVE_INFINITY;
    let curPeak = Number.NaN;
    let curEnd = -1; // index of the recovery bar of the open spell (n = none)
    for (let i = 0; i < n; i++) {
      peak = Math.max(peak, bars[i].c);
      if (!(bars[i].c <= cfg.crashFrac * peak)) continue;
      if (peak === curPeak && i < curEnd) continue; // inside a spell already recorded for this peak
      let j = i + 1;
      while (j < n && bars[j].c < cfg.recoveryFrac * peak) j++;
      raw.push({ fromT: bars[i].t, toT: j < n ? bars[j].t : null, cause: "crash", price: bars[i].c });
      curPeak = peak;
      curEnd = j;
    }
    // Inactivity spells: every silence of >= maxInactiveDays after an active bar (the first bar counts as active).
    if (Number.isFinite(cfg.maxInactiveDays)) {
      const lim = cfg.maxInactiveDays * DAY;
      const firstO = bars[0].o > 0 ? bars[0].o : bars[0].c;
      let ref = 0;
      let pk = bars[0].c;
      let refPeak = pk;
      const silence = (refIdx: number, nextT: UnixSec | null): boolean => {
        const fromT = bars[refIdx].t + lim;
        if (!(fromT <= asOf) || (nextT !== null && !(nextT > fromT))) return false;
        if (opts.bondingCurve) {
          const lastC = bars[refIdx].c;
          if (lastC >= cfg.graduationNearPeakFrac * refPeak && lastC >= cfg.graduationMinMultiple * firstO) {
            migratedT = fromT;
            return true;
          }
        }
        raw.push({ fromT, toT: nextT, cause: "inactive", price: priceAt(fromT) });
        return false;
      };
      let stop = false;
      for (let i = 1; i < n && !stop; i++) {
        pk = Math.max(pk, bars[i].c);
        if (bars[i].v < cfg.minActiveVolumeUsd) continue;
        stop = silence(ref, bars[i].t);
        ref = i;
        refPeak = pk;
      }
      if (!stop) silence(ref, null);
    }
    // Liquidity spells.
    if (opts.reserves?.length) {
      const rs = [...opts.reserves].filter((r) => r.t <= asOf).sort((a, b) => a.t - b.t);
      for (let i = 0; i < rs.length; i++) {
        if (!(rs[i].reserveUsd < cfg.minReserveUsd) || (i > 0 && rs[i - 1].reserveUsd < cfg.minReserveUsd)) continue;
        let j = i + 1;
        while (j < rs.length && rs[j].reserveUsd < cfg.minReserveUsd) j++;
        raw.push({ fromT: rs[i].t, toT: j < rs.length ? rs[j].t : null, cause: "liquidity", price: priceAt(rs[i].t) });
      }
    }
  }
  // Merge overlaps; drop everything from the migration on.
  const order: Record<DeathCause, number> = { crash: 0, liquidity: 1, inactive: 2 };
  raw.sort((a, b) => a.fromT - b.fromT || order[a.cause] - order[b.cause]);
  const spells: DeathSpell[] = [];
  const mig = migratedT as UnixSec | null;
  for (const s of raw) {
    if (mig !== null && s.fromT >= mig) break;
    const last = spells[spells.length - 1];
    if (last && (last.toT === null || s.fromT < last.toT)) {
      if (last.toT !== null && (s.toT === null || s.toT > last.toT)) last.toT = s.toT;
      continue;
    }
    spells.push({ ...s });
  }
  if (mig !== null) {
    const last = spells[spells.length - 1];
    if (last && (last.toT === null || last.toT > mig)) last.toT = mig;
  }
  return { spells, migratedT: mig, asOf };
}

/** Convenience: deathTimeline of a pool (start at creation, bonding-curve rule from pool.dex). */
export function poolDeathTimeline(pool: PoolWithHistory, opts: { asOf?: UnixSec; config?: Partial<DeathConfig> } = {}): DeathTimeline {
  return deathTimeline(pool.candles, {
    reserves: pool.reserveHistory,
    startT: poolStartT(pool as PoolRecord),
    asOf: opts.asOf,
    config: opts.config,
    bondingCurve: isBondingCurveDex(pool.dex, opts.config),
  });
}

/** The spell the pool is in at time t (dead point-in-time at t), or null. */
export function deadSpellAt(tl: DeathTimeline, t: UnixSec): DeathSpell | null {
  if (t > tl.asOf) return null;
  for (const s of tl.spells) {
    if (s.fromT > t) break;
    if (s.toT === null || t < s.toT) return s;
  }
  return null;
}

/** First declaration strictly after t (the next spell start in (t, asOf]), or null. */
export function nextDeclarationAfter(tl: DeathTimeline, t: UnixSec): DeathSpell | null {
  for (const s of tl.spells) if (s.fromT > t) return s;
  return null;
}
