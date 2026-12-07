// Out-of-time survival model for backtests: trained ONLY on candles <= splitT, with point-in-time labels (the pool is
// declared dead by the app's rule within h days, judged on the data known at each moment) and point-in-time features
// (liquidity proxy and snapshot-time token security masked). Same recipe as scripts/train.ts (observation schedule,
// death config, labels, masked features), only with a truncated history. See docs/METHODOLOGY.md.
import {
  COINGECKO_DEATH_CONFIG,
  DAY,
  POINT_IN_TIME_MASK,
  buildScheduledObservations,
  maskObservations,
  trainSurvivalModel,
  truncatePoolsAt,
  type BacktestOptions,
  type DeathConfig,
  type PoolWithHistory,
  type SurvivalModel,
} from "@/lib/core";
import type { PoolFeatures } from "@/lib/types";

export const TRAIN_FRAC = 0.7;
/** Same death rule as scripts/train.ts. */
export const DEATH_CFG: Partial<DeathConfig> = COINGECKO_DEATH_CONFIG;

export interface BacktestSplit {
  splitT: number;
  model: SurvivalModel;
  options: BacktestOptions;
  trainPools: number;
  maskedFeatures: string[];
}

/**
 * Masked features are set to 0 in training (weight exactly 0), as in scripts/train.ts. The masked list always includes
 * POINT_IN_TIME_MASK (liquidity proxy, snapshot security), whatever the caller passes.
 */
export function makeSplit(pools: PoolWithHistory[], asOf: number, masked: string[] = [...POINT_IN_TIME_MASK]): BacktestSplit {
  let tMin = Infinity;
  for (const p of pools) if (p.candles.length) tMin = Math.min(tMin, p.candles[0].t);
  const splitT = Math.floor((tMin + (asOf - tMin) * TRAIN_FRAC) / DAY) * DAY;
  const trainPools = truncatePoolsAt(pools, splitT);
  const mask = [...new Set([...POINT_IN_TIME_MASK, ...masked])] as (keyof PoolFeatures)[];
  const obs = maskObservations(buildScheduledObservations(trainPools, splitT, { deathConfig: DEATH_CFG, labels: "pointInTime" }), mask);
  const model = trainSurvivalModel(obs, { trainedUntil: splitT });
  return {
    splitT,
    model,
    trainPools: trainPools.length,
    maskedFeatures: mask,
    options: { model, startT: splitT, endT: asOf, deathConfig: DEATH_CFG },
  };
}
