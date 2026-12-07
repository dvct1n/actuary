// Point-in-time features for the survival model. Uses only candles with t <= observation time.
import type { PoolFeatures, PoolRecord, UnixSec } from "../types";
import { COINGECKO_DEATH_CONFIG } from "./death";
import { DAY, lastIndexAtOrBefore, poolStartT, reserveAt, stdev, toDailyBars, type PoolWithHistory } from "./util";

/**
 * Defaults when security data is missing. Unknown is treated conservatively:
 * - top10HolderPct: 50 (a middling, slightly concentrated holder base)
 * - mintRenounced / freezeRenounced: 0 (not known to be renounced => assume the dev can still mint/freeze)
 */
export const SECURITY_DEFAULTS = { top10HolderPct: 50, mintRenounced: 0, freezeRenounced: 0 } as const;

export const FEATURE_NAMES: (keyof PoolFeatures)[] = [
  "ageDays",
  "logLiquidityUsd",
  "logVolume24hUsd",
  "volToLiq",
  "top10HolderPct",
  "mintRenounced",
  "freezeRenounced",
  "ret7d",
  "vol7d",
  "daysSilent",
  "drawdownFromPeak",
  "daysSincePeak",
];

/**
 * Snapshot-time token security features: the dataset only has the values read when the snapshot was taken, so they
 * are not point-in-time for any past day. Masked in the shipped and backtest models (docs/METHODOLOGY.md).
 */
export const SECURITY_FEATURES: (keyof PoolFeatures)[] = ["top10HolderPct", "mintRenounced", "freezeRenounced"];
/** Liquidity features: the historical TVL is a proxy anchored at the snapshot reserve (leaks later rugs). Masked. */
export const LIQUIDITY_FEATURES: (keyof PoolFeatures)[] = ["logLiquidityUsd", "volToLiq"];

/** Volume (USD) a daily bar needs to count as activity for daysSilent: the death rule's floor. */
export const ACTIVE_DAY_USD = COINGECKO_DEATH_CONFIG.minActiveVolumeUsd ?? 100;

/**
 * Compute PoolFeatures at observation time t (unix seconds).
 * - ageDays: (t - createdAt)/86400, >= 0.
 * - logLiquidityUsd: ln(1 + TVL_t). TVL_t from reserveHistory if present, else the
 *   constant-product sqrt-price proxy (see util.reserveAt; anchored at the snapshot).
 *   If t is at/after the last candle the proxy equals the snapshot reserveUsd exactly.
 * - logVolume24hUsd: ln(1 + sum of candle volume with t-24h < candle.t <= t).
 * - volToLiq: volume24h / max(TVL_t, 1).
 * - ret7d: ln(close_t / close_{t-7d}); close_{t-7d} = last daily close at or before t-7d,
 *   or the first close if the pool is younger than 7 days. 0 with < 2 closes.
 * - vol7d: sample stdev of daily log returns of daily closes in [t-7d, t]. 0 with < 2 returns.
 * - security: from pool.security (snapshot values; assumed static), defaults above.
 * - daysSilent: floor((t - close time of the last daily bar with volume >= ACTIVE_DAY_USD) / 1 day), using bars <= t;
 *   the first bar stands in when no bar was active (as in the death rule). 0 without bars.
 * - drawdownFromPeak: 1 - last close / max close (bars <= t). 0 without bars.
 * - daysSincePeak: (t - close time of the bar with the max close) / 1 day. 0 without bars.
 * If no candle exists at or before t, price features are 0 and liquidity is 0.
 */
export function computeFeatures(pool: PoolWithHistory, t: UnixSec): PoolFeatures {
  // Filter BEFORE resampling so later intraday candles cannot leak into the bar of day t.
  const bars = toDailyBars(pool.candles.filter((c) => c.t <= t));

  const ageDays = Math.max(0, (t - poolStartT(pool as PoolRecord)) / DAY);

  const liq = pool.reserveHistory?.length || bars.length ? reserveAt(pool, t) : 0;

  // 24h volume from raw candles (handles intraday candles too).
  let vol24 = 0;
  for (const c of pool.candles) if (c.t <= t && c.t > t - DAY) vol24 += Math.max(0, c.v);

  let ret7d = 0;
  let vol7d = 0;
  if (bars.length >= 2) {
    const last = bars[bars.length - 1];
    let j = lastIndexAtOrBefore(bars, t - 7 * DAY);
    if (j < 0) j = 0;
    if (j < bars.length - 1) ret7d = Math.log(last.c / bars[j].c);
    const window = bars.filter((b) => b.t >= t - 7 * DAY);
    const rets: number[] = [];
    for (let k = 1; k < window.length; k++) rets.push(Math.log(window[k].c / window[k - 1].c));
    vol7d = stdev(rets);
  }

  let daysSilent = 0;
  let drawdownFromPeak = 0;
  let daysSincePeak = 0;
  if (bars.length) {
    let la = 0;
    for (let i = bars.length - 1; i >= 0; i--)
      if (!(bars[i].v < ACTIVE_DAY_USD)) {
        la = i;
        break;
      }
    daysSilent = Math.max(0, Math.floor((t - bars[la].t) / DAY));
    let pk = 0;
    for (let i = 1; i < bars.length; i++) if (bars[i].c >= bars[pk].c) pk = i;
    drawdownFromPeak = Math.max(0, 1 - bars[bars.length - 1].c / bars[pk].c);
    daysSincePeak = Math.max(0, (t - bars[pk].t) / DAY);
  }

  const sec = pool.security ?? {};
  return {
    ageDays,
    logLiquidityUsd: Math.log1p(Math.max(0, liq)),
    logVolume24hUsd: Math.log1p(vol24),
    volToLiq: vol24 / Math.max(liq, 1),
    top10HolderPct:
      typeof sec.top10HolderPct === "number" && Number.isFinite(sec.top10HolderPct)
        ? sec.top10HolderPct
        : SECURITY_DEFAULTS.top10HolderPct,
    mintRenounced:
      sec.mintAuthorityRenounced === undefined ? SECURITY_DEFAULTS.mintRenounced : sec.mintAuthorityRenounced ? 1 : 0,
    freezeRenounced:
      sec.freezeAuthorityRenounced === undefined
        ? SECURITY_DEFAULTS.freezeRenounced
        : sec.freezeAuthorityRenounced
          ? 1
          : 0,
    ret7d: Number.isFinite(ret7d) ? ret7d : 0,
    vol7d: Number.isFinite(vol7d) ? vol7d : 0,
    daysSilent,
    drawdownFromPeak: Number.isFinite(drawdownFromPeak) ? drawdownFromPeak : 0,
    daysSincePeak,
  };
}

/** Features "now": at the last candle (or createdAt if no candles). */
export function currentFeatures(pool: PoolWithHistory): PoolFeatures {
  let t = pool.createdAt;
  for (const c of pool.candles) if (c.t > t) t = c.t;
  return computeFeatures(pool, t);
}
