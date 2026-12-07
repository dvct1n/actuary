// Out-of-time survival model for backtests: trained ONLY on candles <= splitT. Not fully lookahead-free: token security
// features (top-10 holder share, mint/freeze authority) are snapshot-time values (see docs/METHODOLOGY.md).
// Mirrors scripts/train.ts (observation schedule, death config, masked features) so the backtest model
// is the same recipe as the shipped one, only with a truncated history.
import {
  COINGECKO_DEATH_CONFIG,
  DAY,
  buildTrainingSet,
  trainSurvivalModel,
  truncatePoolsAt,
  type BacktestOptions,
  type DeathConfig,
  type Observation,
  type PoolWithHistory,
  type SurvivalModel,
} from "@/lib/core";
import type { PoolFeatures } from "@/lib/types";

export const TRAIN_FRAC = 0.7;
const DENSE_DAYS = 14;
/** Same death rule as scripts/train.ts. */
export const DEATH_CFG: Partial<DeathConfig> = COINGECKO_DEATH_CONFIG;

export interface BacktestSplit {
  splitT: number;
  model: SurvivalModel;
  options: BacktestOptions;
  trainPools: number;
  maskedFeatures: string[];
}

function buildObs(pools: PoolWithHistory[], asOf: number): Observation[] {
  const dense = buildTrainingSet(pools, 1, { asOf, maxObsPerPool: DENSE_DAYS, deathConfig: DEATH_CFG });
  const firstT = new Map<string, number>();
  for (const p of pools) if (p.candles.length) firstT.set(p.address, p.candles[0].t);
  const sparse = buildTrainingSet(pools, 7, { asOf, deathConfig: DEATH_CFG }).filter(
    (o) => (o.t - firstT.get(o.address)!) / DAY >= DENSE_DAYS,
  );
  return [...dense, ...sparse];
}

/** Masked features are set to 0 in training (weight exactly 0), as in scripts/train.ts. */
export function makeSplit(pools: PoolWithHistory[], asOf: number, masked: string[]): BacktestSplit {
  let tMin = Infinity;
  for (const p of pools) if (p.candles.length) tMin = Math.min(tMin, p.candles[0].t);
  const splitT = Math.floor((tMin + (asOf - tMin) * TRAIN_FRAC) / DAY) * DAY;
  const trainPools = truncatePoolsAt(pools, splitT);
  const obs = buildObs(trainPools, splitT).map((o) => {
    const f = { ...o.features } as Record<string, number>;
    for (const k of masked) f[k] = 0;
    return { ...o, features: f as unknown as PoolFeatures };
  });
  const model = trainSurvivalModel(obs, { trainedUntil: splitT });
  return {
    splitT,
    model,
    trainPools: trainPools.length,
    maskedFeatures: masked,
    options: { model, startT: splitT, endT: asOf, deathConfig: DEATH_CFG },
  };
}
