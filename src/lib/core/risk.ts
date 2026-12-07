// Risk metrics: drawdown, historical VaR/CVaR, risk of ruin (seeded Monte Carlo), death-aware Kelly sizing.
import { DEFAULT_FEE_PCT, maxSizeForImpact } from "./cost";
import { mulberry32 } from "./util";

export interface DrawdownResult {
  /** Largest peak-to-trough fall, as a positive % of the peak (25 = fell 25%). 0 if never below a peak. */
  maxDrawdownPct: number;
  peakIndex: number;
  troughIndex: number;
}

/** Max drawdown of an equity curve (values, not returns). */
export function maxDrawdown(equity: number[]): DrawdownResult {
  let peak = Number.NEGATIVE_INFINITY;
  let peakIdx = 0;
  let best = 0;
  let bestPeak = 0;
  let bestTrough = 0;
  for (let i = 0; i < equity.length; i++) {
    const v = equity[i];
    if (v > peak) {
      peak = v;
      peakIdx = i;
    }
    if (peak > 0) {
      const dd = (peak - v) / peak;
      if (dd > best) {
        best = dd;
        bestPeak = peakIdx;
        bestTrough = i;
      }
    }
  }
  return { maxDrawdownPct: best * 100, peakIndex: bestPeak, troughIndex: bestTrough };
}

export interface VarResult {
  /** Value at Risk: loss (as a positive fraction, -return) not exceeded with prob alpha. */
  var: number;
  /** Conditional VaR / Expected Shortfall: mean loss in the worst (1-alpha) tail. */
  cvar: number;
  /** Tail size in observations, n*(1-alpha) (may be fractional). */
  tailSize: number;
}

/**
 * Historical VaR / CVaR at level alpha (e.g. 0.95) from a list of returns (fractions).
 * Losses L = -r sorted worst first; tail mass m = n*(1-alpha).
 *   VaR  = the ceil(m)-th worst loss
 *   CVaR = (sum of floor(m) worst losses + (m - floor(m)) * next loss) / m
 * (the Acerbi-Tasche empirical expected shortfall; for integer m it is the mean of the m worst).
 * If m < 1, CVaR = VaR = the worst loss.
 */
export function historicalVarCvar(returns: number[], alpha = 0.95): VarResult {
  const xs = returns.filter((r) => Number.isFinite(r));
  const n = xs.length;
  if (n === 0) return { var: 0, cvar: 0, tailSize: 0 };
  const losses = xs.map((r) => -r).sort((a, b) => b - a);
  const m = n * (1 - alpha);
  if (m < 1) return { var: losses[0], cvar: losses[0], tailSize: m };
  const k = Math.floor(m + 1e-9);
  let s = 0;
  for (let i = 0; i < k; i++) s += losses[i];
  const frac = m - k;
  if (frac > 1e-9 && k < n) s += frac * losses[k];
  const varIdx = Math.min(n - 1, Math.ceil(m - 1e-9) - 1);
  return { var: losses[varIdx], cvar: s / m, tailSize: m };
}

// ---------------------------------------------------------------- Kelly

export interface KellyInput {
  /** P(win | pool survives the trade). */
  p: number;
  /** Net payoff per $1 staked on a win (b=1 -> doubles). */
  b: number;
  /** P(pool dies during the trade). */
  d: number;
  /** Fraction of stake recoverable after death (default 0 -> death loses 100%). */
  recoveryFrac?: number;
  /** Fraction of stake lost on an ordinary loss (default 1, the classic Kelly bet; < 1 for a stop-loss). */
  lossFrac?: number;
  /** Max fraction of bankroll (default 1; no leverage). */
  cap?: number;
  /** Fractional-Kelly multiplier (default 1 = full Kelly; 0.5 = half Kelly). */
  multiplier?: number;
}

export interface KellyResult {
  /** Final fraction of bankroll: clamp(multiplier * fullKelly, 0, cap). */
  fraction: number;
  /** Unclamped growth-optimal fraction (on [0, 1)). */
  fullKelly: number;
  /** Expected log growth per trade at `fraction`. */
  expectedLogGrowth: number;
  /** Expected arithmetic return per $1 staked. */
  edge: number;
}

/**
 * Expected log growth per trade with outcomes:
 *   death  (prob d):          1 - (1-rec) f
 *   win    (prob (1-d) p):    1 + b f
 *   loss   (prob (1-d)(1-p)): 1 - l f
 * G(f) = (1-d) p ln(1+bf) + (1-d)(1-p) ln(1-lf) + d ln(1-(1-rec) f)
 */
export function expectedLogGrowth(i: KellyInput, f: number): number {
  const L = 1 - (i.recoveryFrac ?? 0);
  const l = i.lossFrac ?? 1;
  const q = 1 - i.p;
  const term = (prob: number, x: number) => (prob === 0 ? 0 : prob * Math.log(x));
  return term((1 - i.d) * i.p, 1 + i.b * f) + term((1 - i.d) * q, 1 - l * f) + term(i.d, 1 - L * f);
}

/**
 * Death-aware Kelly. G(f) is concave, so the optimum solves G'(f) = 0:
 *   G'(f) = (1-d) p b/(1+bf) - (1-d) q l/(1-lf) - d (1-rec)/(1-(1-rec) f)
 * found by bisection on [0, 1). With d = 0 and l = 1 this is the classic f* = (p b - q)/b.
 * The optimum is non-increasing in d (death only adds a negative term to G').
 */
export function deathAwareKelly(i: KellyInput): KellyResult {
  const L = 1 - (i.recoveryFrac ?? 0);
  const l = i.lossFrac ?? 1;
  const q = 1 - i.p;
  const cap = i.cap ?? 1;
  const mult = i.multiplier ?? 1;
  const dG = (f: number) => (1 - i.d) * ((i.p * i.b) / (1 + i.b * f) - (q * l) / (1 - l * f)) - (i.d * L) / (1 - L * f);
  let full: number;
  const hiMax = 1 - 1e-12;
  if (!(i.b > 0) || dG(0) <= 0) full = 0;
  else if (dG(hiMax) >= 0) full = hiMax;
  else {
    let lo = 0;
    let hi = hiMax;
    for (let k = 0; k < 200; k++) {
      const mid = (lo + hi) / 2;
      if (dG(mid) > 0) lo = mid;
      else hi = mid;
    }
    full = (lo + hi) / 2;
  }
  const fraction = Math.min(Math.max(0, mult * full), Math.max(0, cap));
  const edge = (1 - i.d) * (i.p * i.b - q * l) - i.d * L;
  return { fraction, fullKelly: full, expectedLogGrowth: expectedLogGrowth(i, fraction), edge };
}

export interface KellySizeInput extends KellyInput {
  bankrollUsd: number;
  /** Pool TVL, for the price-impact cap. */
  reserveUsd: number;
  feePct?: number;
  /** Maximum acceptable curve price impact, % (default 2). */
  maxImpactPct?: number;
  /** Impact cap in USD from a better source (Jupiter search or the calibrated model); overrides the constant-product cap. */
  impactCapUsd?: number;
}

export interface KellySize extends KellyResult {
  kellyUsd: number;
  impactCapUsd: number;
  maxSizeUsd: number;
  binding: "kelly" | "impact";
}

/** maxSizeUsd = min(fraction * bankroll, largest size with price impact <= maxImpactPct). */
export function deathAwareKellySize(i: KellySizeInput): KellySize {
  const k = deathAwareKelly(i);
  const kellyUsd = k.fraction * Math.max(0, i.bankrollUsd);
  const impactCapUsd =
    i.impactCapUsd !== undefined && i.impactCapUsd >= 0 && !Number.isNaN(i.impactCapUsd)
      ? i.impactCapUsd
      : maxSizeForImpact(i.reserveUsd, i.maxImpactPct ?? 2, i.feePct ?? DEFAULT_FEE_PCT);
  const binding = impactCapUsd < kellyUsd ? "impact" : "kelly";
  return { ...k, kellyUsd, impactCapUsd, maxSizeUsd: Math.min(kellyUsd, impactCapUsd), binding };
}

// ---------------------------------------------------------------- risk of ruin

export interface RuinInput extends KellyInput {
  /** Fraction of CURRENT equity staked per trade. */
  fraction: number;
  nTrades: number;
  nSims?: number;
  /** Ruin = equity falls to <= ruinLevel * initial at any point (default 0.5). */
  ruinLevel?: number;
  seed?: number;
}

export interface RuinResult {
  probRuin: number;
  medianFinal: number;
  meanFinal: number;
  nSims: number;
}

/** Monte Carlo risk of ruin with the same 3-outcome trade model as the Kelly sizing. Deterministic per seed. */
export function riskOfRuin(i: RuinInput): RuinResult {
  const rng = mulberry32(i.seed ?? 1);
  const nSims = i.nSims ?? 10_000;
  const ruin = i.ruinLevel ?? 0.5;
  const L = 1 - (i.recoveryFrac ?? 0);
  const l = i.lossFrac ?? 1;
  const finals: number[] = [];
  let ruined = 0;
  for (let s = 0; s < nSims; s++) {
    let eq = 1;
    let hit = false;
    for (let k = 0; k < i.nTrades; k++) {
      const u = rng();
      let r: number;
      if (u < i.d) r = -L;
      else if (u < i.d + (1 - i.d) * i.p) r = i.b;
      else r = -l;
      eq *= 1 + i.fraction * r;
      if (eq <= ruin) {
        hit = true;
      }
    }
    if (hit) ruined++;
    finals.push(eq);
  }
  finals.sort((a, b) => a - b);
  const mid = finals.length >> 1;
  const median = finals.length % 2 ? finals[mid] : (finals[mid - 1] + finals[mid]) / 2;
  return { probRuin: ruined / nSims, medianFinal: median, meanFinal: finals.reduce((a, b) => a + b, 0) / nSims, nSims };
}
