// LP Lab maths. Pure, deterministic. IL itself is imported from core (impermanentLoss).
import { DEFAULT_FEE_PCT, impermanentLoss } from "../core";

/** Default LP fee (%) by dex id when CoinGecko gives no pool_fee_percentage. Documented assumptions. */
export const DEX_DEFAULT_FEE_PCT: Record<string, number> = {
  raydium: 0.25, // AMM v4 standard pool
  "raydium-clmm": 0.25, // most common CLMM tier (0.01-2% exist)
  "raydium-cp": 0.25,
  orca: 0.3, // Whirlpool 0.30% is the modal tier for volatile pairs
  meteora: 0.25, // DLMM base fee varies 0.01-5%
  "meteora-dlmm": 0.25,
  pumpswap: 0.2, // 0.20% LP fee (+0.05% protocol)
};
export const FALLBACK_FEE_PCT = DEFAULT_FEE_PCT;
const CLMM_DEXES = ["orca", "meteora", "raydium-clmm"];

export function defaultFeePct(dex: string): number {
  return DEX_DEFAULT_FEE_PCT[dex.toLowerCase()] ?? FALLBACK_FEE_PCT;
}
export function isConcentrated(dex: string): boolean {
  const d = dex.toLowerCase();
  return CLMM_DEXES.some((x) => d === x || d.startsWith(x));
}

/** Sample stdev of daily log returns from ascending closes. 0 if < 2 returns. */
export function realizedDailyVol(closes: number[]): number {
  const r: number[] = [];
  for (let i = 1; i < closes.length; i++) if (closes[i] > 0 && closes[i - 1] > 0) r.push(Math.log(closes[i] / closes[i - 1]));
  if (r.length < 2) return 0;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
}

/**
 * Expected IL (a fraction <= 0) over `days` for a constant-product 50/50 LP when the price ratio
 * r = P_T/P_0 is lognormal with a martingale drift: ln r ~ N(-s^2/2, s^2), s = dailySigma*sqrt(days)
 * (so E[r] = 1). Evaluated by midpoint integration over z in [-8, 8] (4000 steps), deterministic.
 * sigma = 0 gives exactly 0. Closed-form check: for small s, E[IL] ~ -s^2/8.
 */
export function expectedIL(dailySigma: number, days: number): number {
  const s = Math.max(0, dailySigma) * Math.sqrt(Math.max(0, days));
  if (s === 0) return 0;
  const n = 4000;
  const lo = -8;
  const hi = 8;
  const h = (hi - lo) / n;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const z = lo + (i + 0.5) * h;
    const w = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
    acc += w * impermanentLoss(Math.exp(s * z - 0.5 * s * s)) * h;
  }
  return acc;
}

/**
 * Death probability at an arbitrary horizon from the model's p1d/p7d/p30d. Cumulative hazard
 * H(t) = -ln(1-p(t)) is interpolated linearly through (0,0),(1,H1),(7,H7),(30,H30) and extrapolated
 * past 30d at the 7d->30d slope (hazard held constant). Returns a probability in [0, 1].
 */
export function deathProbAt(days: number, p: { p1d: number; p7d: number; p30d: number }): number {
  const H = (x: number) => -Math.log(1 - Math.min(0.999999, Math.max(0, x)));
  const pts: [number, number][] = [[0, 0], [1, H(p.p1d)], [7, Math.max(H(p.p1d), H(p.p7d))], [30, Math.max(H(p.p7d), H(p.p30d))]];
  const t = Math.max(0, days);
  let h: number;
  if (t >= 30) {
    const slope = (pts[3][1] - pts[2][1]) / 23;
    h = pts[3][1] + slope * (t - 30);
  } else {
    let i = 1;
    while (t > pts[i][0]) i++;
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    h = y0 + ((y1 - y0) * (t - x0)) / (x1 - x0);
  }
  return 1 - Math.exp(-h);
}

export interface LpScenarioInput {
  positionUsd: number;
  tvlUsd: number;
  /** Average daily volume (USD) assumed over the horizon. */
  dailyVolumeUsd: number;
  feePct: number;
  days: number;
  pDeath: number;
  recoveryFrac: number;
  /** Either a fixed price ratio P_T/P_0 (among survivors) or expected IL from volatility. */
  priceRatio?: number;
  dailySigma?: number;
}

export interface LpScenario {
  feeShare: number;
  feesUsd: number;
  ilUsd: number;
  deathLossUsd: number;
  evUsd: number;
  evPct: number;
  feeAprPct: number;
  pDeath: number;
}

/**
 * Net EV of an LP position over the horizon.
 *  share      = position / (tvl + position)         (our deposit dilutes the pool)
 *  fees       = dailyVolume * fee * share * days * (1 - pDeath/2)   (fees only while alive; death uniform in window)
 *  IL         = (1 - pDeath) * position * IL        (survivors; IL fixed-ratio or E[IL] from sigma)
 *  deathLoss  = pDeath * position * (1 - recovery)
 *  EV         = fees + IL - deathLoss  (IL <= 0)
 */
export function lpScenario(i: LpScenarioInput): LpScenario {
  const pD = Math.min(1, Math.max(0, i.pDeath));
  const share = i.positionUsd > 0 ? i.positionUsd / (Math.max(0, i.tvlUsd) + i.positionUsd) : 0;
  const daily = (i.dailyVolumeUsd * i.feePct) / 100 * share;
  const feesUsd = daily * i.days * (1 - pD / 2);
  const il = i.priceRatio !== undefined ? impermanentLoss(i.priceRatio) : expectedIL(i.dailySigma ?? 0, i.days);
  const ilUsd = (1 - pD) * i.positionUsd * il;
  const deathLossUsd = pD * i.positionUsd * (1 - i.recoveryFrac);
  const evUsd = feesUsd + ilUsd - deathLossUsd;
  return {
    feeShare: share,
    feesUsd,
    ilUsd,
    deathLossUsd,
    evUsd,
    evPct: i.positionUsd > 0 ? (evUsd / i.positionUsd) * 100 : 0,
    feeAprPct: i.positionUsd > 0 ? ((daily * 365) / i.positionUsd) * 100 : 0,
    pDeath: pD,
  };
}

/**
 * Smallest horizon (days, 0.25 steps up to maxDays) where EV >= 0, or null if EV stays negative.
 * `scenarioAt(days)` supplies the full scenario (horizon-dependent pDeath and E[IL]).
 */
export const BREAK_EVEN_STEP_DAYS = 0.25;

export function breakEvenDays(scenarioAt: (days: number) => LpScenario, maxDays = 365): number | null {
  // The first step is the floor: a result of BREAK_EVEN_STEP_DAYS means "EV >= 0 already at the first step" (shown as "< 0.25 d").
  for (let d = BREAK_EVEN_STEP_DAYS; d <= maxDays; d += BREAK_EVEN_STEP_DAYS) if (scenarioAt(d).evUsd >= 0) return d;
  return null;
}
