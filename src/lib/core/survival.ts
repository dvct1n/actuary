// Survival analysis: Kaplan-Meier (with Greenwood CIs), stratified KM, and a
// discrete-horizon logistic death model (one L2 logistic regression per horizon).
import type { DeathProbabilities, PoolFeatures, PoolRecord, SurvivalPoint, UnixSec } from "../types";
import { deadSpellAt, nextDeclarationAfter, poolDeath, poolDeathTimeline, type DeathConfig } from "./death";
import { computeFeatures, FEATURE_NAMES, LIQUIDITY_FEATURES, SECURITY_FEATURES } from "./features";
import { hashCanonical } from "./receipt";
import { clamp, DAY, poolStartT, reserveAt, toDailyBars, type PoolWithHistory } from "./util";

// ====================================================================== Kaplan-Meier

export interface SurvivalSample {
  /** Time to event or censoring, in days. */
  durationDays: number;
  /** true = death observed; false = right-censored. */
  event: boolean;
}

export interface KMPoint extends SurvivalPoint {
  /** Censored observations with time exactly t (they are counted at risk at t). */
  censored: number;
  /** Greenwood variance of S(t). */
  variance: number;
  lower: number;
  upper: number;
}

export interface KMResult {
  /** Step function knots: t=0 (s=1) followed by every distinct event time. */
  points: KMPoint[];
  n: number;
  events: number;
  confidence: number;
  ciMethod: "plain" | "loglog";
}

/** Two-sided standard normal quantile for a confidence level (Acklam's inverse normal CDF). */
export function normalQuantile(p: number): number {
  if (p <= 0) return Number.NEGATIVE_INFINITY;
  if (p >= 1) return Number.POSITIVE_INFINITY;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  let q: number;
  let r: number;
  if (p < pl) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= 1 - pl) {
    q = p - 0.5;
    r = q * q;
    return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

/**
 * Kaplan-Meier product-limit estimator with right censoring.
 *   S(t) = prod_{t_i <= t} (1 - d_i / n_i)
 * n_i = number with duration >= t_i (censored-at-t_i are still at risk at t_i: the
 * usual convention "events precede censoring at tied times").
 * Greenwood: Var[S(t)] = S(t)^2 * sum_{t_i <= t} d_i / (n_i (n_i - d_i)).
 * CI: "plain" = S +/- z*sqrt(Var) clamped to [0,1]; "loglog" = S^exp(+/- z*se), se = sqrt(sum)/|ln S|.
 */
export function kaplanMeier(
  samples: SurvivalSample[],
  opts: { confidence?: number; ci?: "plain" | "loglog" } = {},
): KMResult {
  const confidence = opts.confidence ?? 0.95;
  const ciMethod = opts.ci ?? "plain";
  const z = normalQuantile(1 - (1 - confidence) / 2);
  const clean = samples.filter((s) => Number.isFinite(s.durationDays) && s.durationDays >= 0);
  const n = clean.length;
  // Group by time.
  const byTime = new Map<number, { d: number; c: number }>();
  for (const s of clean) {
    const g = byTime.get(s.durationDays) ?? { d: 0, c: 0 };
    if (s.event) g.d++;
    else g.c++;
    byTime.set(s.durationDays, g);
  }
  const times = [...byTime.keys()].sort((a, b) => a - b);
  const points: KMPoint[] = [{ t: 0, s: 1, atRisk: n, events: 0, censored: 0, variance: 0, lower: 1, upper: 1 }];
  let atRisk = n;
  let s = 1;
  let gw = 0;
  let totalEvents = 0;
  for (const t of times) {
    const { d, c } = byTime.get(t)!;
    if (d > 0) {
      s *= 1 - d / atRisk;
      gw += atRisk - d > 0 ? d / (atRisk * (atRisk - d)) : Number.POSITIVE_INFINITY;
      totalEvents += d;
      const variance = s > 0 ? s * s * gw : 0;
      let lower: number;
      let upper: number;
      if (s <= 0) {
        lower = 0;
        upper = 0;
      } else if (ciMethod === "loglog" && s < 1) {
        const se = Math.sqrt(gw) / Math.abs(Math.log(s));
        lower = Math.pow(s, Math.exp(z * se));
        upper = Math.pow(s, Math.exp(-z * se));
      } else {
        const half = z * Math.sqrt(variance);
        lower = clamp(s - half, 0, 1);
        upper = clamp(s + half, 0, 1);
      }
      const pt: KMPoint = { t, s, atRisk, events: d, censored: c, variance, lower, upper };
      if (t === 0) points[0] = pt;
      else points.push(pt);
    }
    atRisk -= d + c;
  }
  return { points, n, events: totalEvents, confidence, ciMethod };
}

/** S(t) lookup on a KM step function (right-continuous: drops at event times). */
export function survivalAt(km: KMResult, t: number): number {
  let s = 1;
  for (const p of km.points) {
    if (p.t <= t) s = p.s;
    else break;
  }
  return s;
}

/** Conditional death probability P(T <= t+h | T > t) = 1 - S(t+h)/S(t) from a KM curve. */
export function conditionalDeathProb(km: KMResult, t: number, h: number): number {
  const st = survivalAt(km, t);
  if (st <= 0) return 1;
  return clamp(1 - survivalAt(km, t + h) / st, 0, 1);
}

/** Median survival time: first t with S(t) <= 0.5, or null if never reached. */
export function medianSurvival(km: KMResult): number | null {
  for (const p of km.points) if (p.s <= 0.5) return p.t;
  return null;
}

/** Plain SurvivalPoint[] (contract type) from a KM result. */
export function toSurvivalPoints(km: KMResult): SurvivalPoint[] {
  return km.points.map(({ t, s, atRisk, events }) => ({ t, s, atRisk, events }));
}

/** Stratified KM: one curve per stratum key. Keys are sorted for determinism. */
export function kaplanMeierStratified<T extends SurvivalSample>(
  samples: T[],
  stratumOf: (s: T) => string,
  opts: { confidence?: number; ci?: "plain" | "loglog" } = {},
): Record<string, KMResult> {
  const groups = new Map<string, T[]>();
  for (const s of samples) {
    const k = stratumOf(s);
    const g = groups.get(k);
    if (g) g.push(s);
    else groups.set(k, [s]);
  }
  const out: Record<string, KMResult> = {};
  for (const k of [...groups.keys()].sort()) out[k] = kaplanMeier(groups.get(k)!, opts);
  return out;
}

/** Standard liquidity bucket labels for stratification (USD). */
export function liquidityBucket(usd: number): string {
  if (!(usd >= 10_000)) return "a:<$10k";
  if (usd < 100_000) return "b:$10k-100k";
  if (usd < 1_000_000) return "c:$100k-1M";
  return "d:>=$1M";
}

export interface PoolSurvivalSample extends SurvivalSample {
  address: string;
  /** Features at a fixed early age (strataAgeDays) for stratification. */
  features: PoolFeatures;
}

/**
 * One survival sample per pool (duration from creation to death or censoring),
 * with features measured at `featureAgeDays` after creation (default 1) for stratification.
 * Pools that died before featureAgeDays get features at their death time.
 */
export function poolSurvivalSamples(
  pools: PoolWithHistory[],
  opts: { asOf?: UnixSec; deathConfig?: Partial<DeathConfig>; featureAgeDays?: number } = {},
): PoolSurvivalSample[] {
  const fa = opts.featureAgeDays ?? 1;
  return pools.map((p) => {
    const d = poolDeath(p, { asOf: opts.asOf, config: opts.deathConfig });
    let ft = poolStartT(p as PoolRecord) + fa * DAY;
    if (d.deathT !== null) ft = Math.min(ft, d.deathT);
    return { address: p.address, durationDays: d.durationDays, event: d.died, features: computeFeatures(p, ft) };
  });
}

// ====================================================================== Discrete-horizon logistic model

export const HORIZONS = [1, 7, 30] as const;
export type Horizon = (typeof HORIZONS)[number];

/** Bump when designVector changes; part of the model hash. */
export const TRANSFORM_VERSION = "v2";
export const DESIGN_NAMES = [
  "log1p(ageDays)",
  "logLiquidityUsd",
  "logVolume24hUsd",
  "log1p(volToLiq)",
  "top10HolderPct/100",
  "mintRenounced",
  "freezeRenounced",
  "ret7d",
  "vol7d",
  "log1p(daysSilent)",
  "1[daysSilent>=7]",
  "1[daysSilent>=13]",
  "log(close/peak)",
  "log1p(daysSincePeak)",
];

/** Fixed (unlearned) feature transform; clips keep extreme memecoin values from dominating. */
export function designVector(f: PoolFeatures): number[] {
  return [
    Math.log1p(Math.max(0, f.ageDays)),
    f.logLiquidityUsd,
    f.logVolume24hUsd,
    Math.log1p(clamp(f.volToLiq, 0, 1000)),
    clamp(f.top10HolderPct, 0, 100) / 100,
    f.mintRenounced,
    f.freezeRenounced,
    clamp(f.ret7d, -10, 10),
    clamp(f.vol7d, 0, 5),
    Math.log1p(clamp(f.daysSilent ?? 0, 0, 60)),
    // Steps where the inactivity rule (14 silent days) can fire within the 7-day / 1-day horizon.
    (f.daysSilent ?? 0) >= 7 ? 1 : 0,
    (f.daysSilent ?? 0) >= 13 ? 1 : 0,
    // Clipped at the crash rule's 5%: a pool below it is dead by the rule, so training never sees deeper drawdowns.
    Math.log(clamp(1 - (f.drawdownFromPeak ?? 0), 0.05, 1)),
    Math.log1p(clamp(f.daysSincePeak ?? 0, 0, 1000)),
  ].map((x) => (Number.isFinite(x) ? x : 0));
}

export interface LogisticModel {
  /** Coefficients on STANDARDIZED design features. */
  weights: number[];
  bias: number;
  mean: number[];
  std: number[];
  l2: number;
  n: number;
  nPos: number;
  iterations: number;
  converged: boolean;
}

function sigmoid(z: number): number {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

/** Solve A x = b (A square) by Gaussian elimination with partial pivoting. */
export function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-14) throw new Error("singular matrix");
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = col + 1; r < n; r++) {
      const f = M[r][col] / M[col][col];
      if (f === 0) continue;
      for (let k = col; k <= n; k++) M[r][k] -= f * M[col][k];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

/**
 * L2-regularized logistic regression by IRLS / Newton with step halving.
 * Minimizes  -sum[y log p + (1-y) log(1-p)] + (l2/2)*||w||^2  (intercept not penalized),
 * on features standardized with the training mean/std (stored in the model).
 * Degenerate labels (all 0 or all 1): weights 0, bias = logit((nPos+0.5)/(n+1)).
 */
export function trainLogistic(
  X: number[][],
  y: number[],
  opts: { l2?: number; maxIter?: number; tol?: number } = {},
): LogisticModel {
  const l2 = opts.l2 ?? 1;
  const maxIter = opts.maxIter ?? 100;
  const tol = opts.tol ?? 1e-9;
  const n = X.length;
  const p = n ? X[0].length : 0;
  const mean = new Array<number>(p).fill(0);
  const std = new Array<number>(p).fill(1);
  for (let j = 0; j < p; j++) {
    let m = 0;
    for (let i = 0; i < n; i++) m += X[i][j];
    m = n ? m / n : 0;
    let v = 0;
    for (let i = 0; i < n; i++) v += (X[i][j] - m) ** 2;
    const sd = n > 1 ? Math.sqrt(v / (n - 1)) : 0;
    mean[j] = m;
    std[j] = sd > 1e-12 ? sd : 1;
  }
  const nPos = y.reduce((a, b) => a + (b > 0.5 ? 1 : 0), 0);
  if (n === 0 || nPos === 0 || nPos === n) {
    const rate = (nPos + 0.5) / (n + 1);
    return { weights: new Array(p).fill(0), bias: Math.log(rate / (1 - rate)), mean, std, l2, n, nPos, iterations: 0, converged: true };
  }
  const Z = X.map((row) => [1, ...row.map((x, j) => (x - mean[j]) / std[j])]);
  const d = p + 1;
  let beta = new Array<number>(d).fill(0);
  beta[0] = Math.log(nPos / (n - nPos));
  const objective = (bt: number[]) => {
    let ll = 0;
    for (let i = 0; i < n; i++) {
      let eta = 0;
      for (let k = 0; k < d; k++) eta += Z[i][k] * bt[k];
      // log(1+e^eta) - y*eta, computed stably
      const sp = eta > 0 ? eta + Math.log1p(Math.exp(-eta)) : Math.log1p(Math.exp(eta));
      ll += sp - y[i] * eta;
    }
    let pen = 0;
    for (let k = 1; k < d; k++) pen += bt[k] * bt[k];
    return ll + 0.5 * l2 * pen;
  };
  let obj = objective(beta);
  let iter = 0;
  let converged = false;
  for (; iter < maxIter; iter++) {
    const g = new Array<number>(d).fill(0);
    const H: number[][] = Array.from({ length: d }, () => new Array<number>(d).fill(0));
    for (let i = 0; i < n; i++) {
      let eta = 0;
      for (let k = 0; k < d; k++) eta += Z[i][k] * beta[k];
      const pi = sigmoid(eta);
      const w = Math.max(pi * (1 - pi), 1e-12);
      const r = pi - y[i];
      const zi = Z[i];
      for (let a = 0; a < d; a++) {
        g[a] += zi[a] * r;
        const wa = w * zi[a];
        for (let b = a; b < d; b++) H[a][b] += wa * zi[b];
      }
    }
    for (let a = 0; a < d; a++) for (let b = 0; b < a; b++) H[a][b] = H[b][a];
    for (let k = 1; k < d; k++) {
      g[k] += l2 * beta[k];
      H[k][k] += l2;
    }
    H[0][0] += 1e-9; // keep the intercept direction well-conditioned
    let step: number[];
    try {
      step = solveLinear(H, g);
    } catch {
      break;
    }
    let t = 1;
    let next = beta;
    let nextObj = obj;
    for (let h = 0; h < 30; h++) {
      const cand = beta.map((b, k) => b - t * step[k]);
      const co = objective(cand);
      if (co <= obj + 1e-12) {
        next = cand;
        nextObj = co;
        break;
      }
      t /= 2;
    }
    const delta = Math.abs(obj - nextObj);
    beta = next;
    obj = nextObj;
    if (delta < tol * (1 + Math.abs(obj))) {
      converged = true;
      iter++;
      break;
    }
  }
  return { weights: beta.slice(1), bias: beta[0], mean, std, l2, n, nPos, iterations: iter, converged };
}

export function predictLogistic(m: LogisticModel, x: number[]): number {
  let eta = m.bias;
  for (let j = 0; j < m.weights.length; j++) eta += m.weights[j] * ((x[j] - m.mean[j]) / m.std[j]);
  return sigmoid(eta);
}

/** Coefficients on the ORIGINAL (unstandardized) design scale: beta_j / std_j. */
export function rawCoefficients(m: LogisticModel): number[] {
  return m.weights.map((w, j) => w / m.std[j]);
}

// ---------------------------------------------------------------- training set

export interface Observation {
  address: string;
  /** Observation time (unix seconds). Features use data <= t only. */
  t: UnixSec;
  features: PoolFeatures;
  /** Death observed after t (within the data window). */
  died: boolean;
  /** Days from t to death (if died) or to end of follow-up (if censored). */
  daysToEvent: number;
}

/**
 * Discrete-horizon label: 1 if died within H days of the observation,
 * 0 if survived H days with follow-up >= H days, null if censored before H (excluded).
 */
export function labelAt(o: Observation, horizonDays: number): 0 | 1 | null {
  if (o.died && o.daysToEvent <= horizonDays) return 1;
  if (o.daysToEvent >= horizonDays) return 0;
  return null;
}

export interface TrainingSetOptions {
  /** End of observation window; enables the inactivity death rule. Defaults to each pool's last candle. */
  asOf?: UnixSec;
  deathConfig?: Partial<DeathConfig>;
  /** Cap observations per pool (earliest first) so long-lived pools do not dominate. Default Infinity. */
  maxObsPerPool?: number;
  /** Only observe during the first windowDays after the first bar. Default Infinity. */
  windowDays?: number;
  /**
   * "hindsight" (v1, default): death dated by detectDeath on the full data; observations only before it, and only up to
   * the last candle. "pointInTime": the event is the next point-in-time declaration (deathTimeline: the moment the
   * rule fires on the data known then); observations on every scheduled day the pool is not dead point-in-time, up
   * to asOf, silent days included; follow-up ends at asOf (or at a curve's migration).
   */
  labels?: "hindsight" | "pointInTime";
}

/**
 * Samples observation times per pool at first-candle-time + k*stepDays (k = 0, 1, ...),
 * only while the pool is alive (t < deathT) and t <= end of data. Features at t use only
 * candles <= t; the label is computed from the (later) death outcome.
 */
export function buildTrainingSet(
  pools: PoolWithHistory[],
  observationStepDays = 7,
  opts: TrainingSetOptions = {},
): Observation[] {
  if (!(observationStepDays > 0)) throw new Error("observationStepDays must be > 0");
  const out: Observation[] = [];
  const cap = opts.maxObsPerPool ?? Number.POSITIVE_INFINITY;
  const sorted = [...pools].sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  const win = (opts.windowDays ?? Number.POSITIVE_INFINITY) * DAY;
  for (const pool of sorted) {
    const bars = toDailyBars(pool.candles);
    if (bars.length === 0) continue;
    if (opts.labels === "pointInTime") {
      const tl = poolDeathTimeline(pool, { asOf: opts.asOf ?? bars[bars.length - 1].t, config: opts.deathConfig });
      const endT = tl.migratedT ?? tl.asOf;
      let count = 0;
      for (let t = bars[0].t; t < endT && t < bars[0].t + win && count < cap; t += observationStepDays * DAY) {
        if (deadSpellAt(tl, t)) continue; // dead point-in-time at t: nothing to predict
        const next = nextDeclarationAfter(tl, t);
        const daysToEvent = ((next ? next.fromT : endT) - t) / DAY;
        out.push({ address: pool.address, t, features: computeFeatures(pool, t), died: next !== null, daysToEvent });
        count++;
      }
      continue;
    }
    const d = poolDeath(pool, { asOf: opts.asOf, config: opts.deathConfig });
    const lastT = bars[bars.length - 1].t;
    const endT = Math.max(lastT, opts.asOf ?? lastT);
    let count = 0;
    // Migrated (graduated) curves: follow-up ends at censorT; no observations at/after it.
    for (let t = bars[0].t; t <= lastT && t < bars[0].t + win && count < cap; t += observationStepDays * DAY) {
      if (d.censorT != null && t >= d.censorT) break;
      if (d.deathT !== null && t >= d.deathT) break;
      const daysToEvent = ((d.deathT ?? d.censorT ?? endT) - t) / DAY;
      if (daysToEvent <= 0) break; // no follow-up left: carries no label information
      out.push({ address: pool.address, t, features: computeFeatures(pool, t), died: d.died, daysToEvent });
      count++;
    }
  }
  return out;
}

/** Observation schedule of the shipped recipe: daily for the first DENSE_OBS_DAYS days after the first bar, weekly after. */
export const DENSE_OBS_DAYS = 14;

/**
 * The shipped observation recipe (scripts/train.ts and the backtest's out-of-time model, lib/server/split.ts):
 * daily observations for the first DENSE_OBS_DAYS days of a pool's life, weekly after, with the given label mode.
 */
export function buildScheduledObservations(
  pools: PoolWithHistory[],
  asOf: UnixSec,
  opts: { deathConfig?: Partial<DeathConfig>; labels?: "hindsight" | "pointInTime" } = {},
): Observation[] {
  const o = { asOf, deathConfig: opts.deathConfig, labels: opts.labels };
  const dense = buildTrainingSet(pools, 1, { ...o, windowDays: DENSE_OBS_DAYS });
  const firstT = new Map<string, number>();
  for (const p of pools) if (p.candles.length) firstT.set(p.address, Math.min(...p.candles.map((c) => c.t)));
  const sparse = buildTrainingSet(pools, 7, o).filter((x) => (x.t - firstT.get(x.address)!) / DAY >= DENSE_OBS_DAYS);
  return [...dense, ...sparse];
}

/** Set masked features to 0 (their learned weight is then exactly 0, so predictions ignore them). */
export function maskObservations(obs: Observation[], masked: readonly (keyof PoolFeatures)[]): Observation[] {
  if (!masked.length) return obs;
  return obs.map((o) => {
    const f = { ...o.features };
    for (const k of masked) f[k] = 0;
    return { ...o, features: f };
  });
}

/**
 * Features masked in the point-in-time model (shipped and backtest): the liquidity proxy (anchored at the snapshot
 * reserve) and the token security values (read at snapshot time). Every remaining feature uses candles <= t only.
 */
export const POINT_IN_TIME_MASK: readonly (keyof PoolFeatures)[] = [...LIQUIDITY_FEATURES, ...SECURITY_FEATURES];

// ---------------------------------------------------------------- survival model

export interface SurvivalModel {
  kind: "actuary-discrete-horizon-logit";
  transformVersion: string;
  featureNames: string[];
  designNames: string[];
  horizons: Record<"1" | "7" | "30", LogisticModel>;
  /** Latest data time used in training (unix sec); backtests must start at/after this. */
  trainedUntil: UnixSec | null;
  nObservations: number;
  /** "am-" + first 16 hex chars of sha256(canonical JSON of everything above). */
  modelVersion: string;
}

export function computeModelVersion(m: Omit<SurvivalModel, "modelVersion">): string {
  return "am-" + hashCanonical(m).slice(0, 16);
}

/**
 * Train one logistic model per horizon 1/7/30 days (L2 default 1 on standardized features).
 * trainedUntil: labels look ahead up to the end of follow-up, so by default it is the
 * latest end-of-follow-up among observations (= end of the data used). Pass it explicitly
 * (e.g. the split time) when training on a time split.
 */
export function trainSurvivalModel(
  observations: Observation[],
  opts: { l2?: number; trainedUntil?: UnixSec | null } = {},
): SurvivalModel {
  const horizons = {} as Record<"1" | "7" | "30", LogisticModel>;
  for (const h of HORIZONS) {
    const X: number[][] = [];
    const y: number[] = [];
    for (const o of observations) {
      const lab = labelAt(o, h);
      if (lab === null) continue;
      X.push(designVector(o.features));
      y.push(lab);
    }
    horizons[String(h) as "1" | "7" | "30"] = trainLogistic(X, y, { l2: opts.l2 ?? 1 });
  }
  let trainedUntil: UnixSec | null = opts.trainedUntil ?? null;
  if (opts.trainedUntil === undefined && observations.length) {
    let mx = Number.NEGATIVE_INFINITY;
    for (const o of observations) mx = Math.max(mx, o.t + o.daysToEvent * DAY);
    trainedUntil = Math.round(mx);
  }
  const body: Omit<SurvivalModel, "modelVersion"> = {
    kind: "actuary-discrete-horizon-logit",
    transformVersion: TRANSFORM_VERSION,
    featureNames: FEATURE_NAMES as string[],
    designNames: DESIGN_NAMES,
    horizons,
    trainedUntil,
    nObservations: observations.length,
  };
  return { ...body, modelVersion: computeModelVersion(body) };
}

/** Raw (non-monotonized) per-horizon probabilities. */
export function predictRaw(model: SurvivalModel, f: PoolFeatures): DeathProbabilities {
  const x = designVector(f);
  return {
    p1d: predictLogistic(model.horizons["1"], x),
    p7d: predictLogistic(model.horizons["7"], x),
    p30d: predictLogistic(model.horizons["30"], x),
  };
}

/**
 * Death probabilities with monotonicity enforced: p1 <= p7 <= p30
 * (a cumulative probability cannot shrink with the horizon). Uses a running max.
 */
export function predictDeath(model: SurvivalModel, f: PoolFeatures): DeathProbabilities {
  const r = predictRaw(model, f);
  const p1d = clamp(r.p1d, 0, 1);
  const p7d = Math.max(p1d, clamp(r.p7d, 0, 1));
  const p30d = Math.max(p7d, clamp(r.p30d, 0, 1));
  return { p1d, p7d, p30d };
}

export function serializeModel(m: SurvivalModel): string {
  return JSON.stringify(m);
}

/** Parse and verify the modelVersion hash. Throws if the JSON was altered. */
export function deserializeModel(json: string): SurvivalModel {
  const m = JSON.parse(json) as SurvivalModel;
  const { modelVersion, ...body } = m;
  if (computeModelVersion(body) !== modelVersion) throw new Error("modelVersion hash mismatch");
  return m;
}

// ---------------------------------------------------------------- evaluation

/** ROC AUC via the Mann-Whitney U statistic with average ranks for ties. NaN if one class is empty. */
export function auc(scores: number[], labels: number[]): number {
  const idx = scores.map((s, i) => ({ s, y: labels[i] })).sort((a, b) => a.s - b.s);
  const n = idx.length;
  const ranks = new Array<number>(n);
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && idx[j + 1].s === idx[i].s) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[k] = r;
    i = j + 1;
  }
  let nPos = 0;
  let sumPos = 0;
  for (let i = 0; i < n; i++) {
    if (idx[i].y > 0.5) {
      nPos++;
      sumPos += ranks[i];
    }
  }
  const nNeg = n - nPos;
  if (nPos === 0 || nNeg === 0) return Number.NaN;
  return (sumPos - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

/** Brier score: mean (p - y)^2. */
export function brier(preds: number[], labels: number[]): number {
  if (!preds.length) return Number.NaN;
  let s = 0;
  for (let i = 0; i < preds.length; i++) s += (preds[i] - labels[i]) ** 2;
  return s / preds.length;
}

export interface CalibrationBucket {
  lo: number;
  hi: number;
  count: number;
  meanPred: number;
  observedRate: number;
}

/** Equal-width probability bins; empty bins are omitted. p = 1 falls in the last bin. */
export function calibration(preds: number[], labels: number[], bins = 10): CalibrationBucket[] {
  const acc = Array.from({ length: bins }, () => ({ n: 0, sp: 0, sy: 0 }));
  for (let i = 0; i < preds.length; i++) {
    const b = Math.min(bins - 1, Math.max(0, Math.floor(preds[i] * bins)));
    acc[b].n++;
    acc[b].sp += preds[i];
    acc[b].sy += labels[i];
  }
  const out: CalibrationBucket[] = [];
  acc.forEach((a, b) => {
    if (a.n) out.push({ lo: b / bins, hi: (b + 1) / bins, count: a.n, meanPred: a.sp / a.n, observedRate: a.sy / a.n });
  });
  return out;
}

export interface HorizonEvaluation {
  horizonDays: number;
  n: number;
  nPos: number;
  baseRate: number;
  auc: number;
  brier: number;
  /** Brier of always predicting the base rate (skill reference). */
  brierBaseline: number;
  calibration: CalibrationBucket[];
}

/** Evaluate a model on (ideally out-of-time) observations, per horizon, using monotonized predictions. */
export function evaluateModel(model: SurvivalModel, observations: Observation[], bins = 10): HorizonEvaluation[] {
  const preds = observations.map((o) => predictDeath(model, o.features));
  return HORIZONS.map((h) => {
    const ps: number[] = [];
    const ys: number[] = [];
    observations.forEach((o, i) => {
      const lab = labelAt(o, h);
      if (lab === null) return;
      const p = h === 1 ? preds[i].p1d : h === 7 ? preds[i].p7d : preds[i].p30d;
      ps.push(p);
      ys.push(lab);
    });
    const nPos = ys.reduce((a, b) => a + b, 0);
    const base = ys.length ? nPos / ys.length : Number.NaN;
    return {
      horizonDays: h,
      n: ys.length,
      nPos,
      baseRate: base,
      auc: auc(ps, ys),
      brier: brier(ps, ys),
      brierBaseline: brier(ps.map(() => base), ys),
      calibration: calibration(ps, ys, bins),
    };
  });
}

/** Simple time split: truncate every pool's data at splitT (and drop pools created after it). */
export function truncatePoolsAt(pools: PoolWithHistory[], splitT: UnixSec): PoolWithHistory[] {
  return pools
    .filter((p) => poolStartT(p as PoolRecord) <= splitT)
    .map((p) => {
      const candles = p.candles.filter((c) => c.t <= splitT);
      const reserveHistory = p.reserveHistory?.filter((r) => r.t <= splitT);
      // Re-anchor the snapshot reserve at splitT so the truncated record looks like a snapshot taken then.
      const reserveUsd = candles.length ? reserveAt(p, splitT) : 0;
      return { ...p, candles, reserveHistory, reserveUsd };
    })
    .filter((p) => p.candles.length > 0);
}
