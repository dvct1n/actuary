// Resampling statistics for backtest claims: cluster (block) bootstrap, percentile intervals, and multiple-testing
// corrections over many strategy settings (White's Reality Check, Hansen's SPA, Romano-Wolf stepdown).
// Pure and deterministic for a given seed. Used by scripts/stats.ts; see docs/METHODOLOGY.md, "Statistical tests".
import { mulberry32 } from "./util";

/**
 * Cluster bootstrap weights: B draws of nClusters clusters with replacement, each returned as the multiplicity of every
 * cluster (an Int32Array summing to nClusters). Deterministic per seed.
 */
export function clusterBootstrapWeights(nClusters: number, B: number, seed: number): Int32Array[] {
  const rng = mulberry32(seed);
  const out: Int32Array[] = [];
  for (let b = 0; b < B; b++) {
    const w = new Int32Array(nClusters);
    for (let i = 0; i < nClusters; i++) w[Math.floor(rng() * nClusters)]++;
    out.push(w);
  }
  return out;
}

/** Percentile of a sample (linear interpolation, q in [0, 1]). */
export function empiricalQuantile(xs: readonly number[], q: number): number {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return NaN;
  const pos = (s.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** Equal-tailed percentile interval. */
export function percentileCI(xs: readonly number[], level = 0.95): [number, number] {
  const a = (1 - level) / 2;
  return [empiricalQuantile(xs, a), empiricalQuantile(xs, 1 - a)];
}

export function sampleSd(xs: readonly number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / n;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1));
}

export interface MultipleTestInput {
  /** Observed statistic per setting (H0 for each: true mean <= 0). */
  d: readonly number[];
  /** Bootstrap replicates: dStar[b][s] for replicate b, setting s (same resampled clusters for every setting). */
  dStar: readonly (readonly number[])[];
  /** Number of independent clusters behind each statistic (Hansen's SPA threshold uses log log n). */
  nClusters: number;
}

export interface MultipleTestResult {
  /** Studentised statistics t_s = d_s / sd*(d_s). */
  t: number[];
  /** One-sided bootstrap p-value of each setting on its own (no correction). */
  rawP: number[];
  /** White's Reality Check p-value (studentised, all settings re-centred): H0 "no setting has a positive mean". */
  whiteRcP: number;
  /** Hansen's SPA p-value (consistent version): like RC, but clearly bad settings are not re-centred. */
  hansenSpaP: number;
  /** Romano-Wolf stepdown adjusted p-values (control the family-wise error rate), per setting. */
  romanoWolfP: number[];
}

/**
 * Multiple-testing over S settings that share one bootstrap (clusters resampled jointly, so the cross-setting
 * dependence is kept). All tests are one-sided (H1: mean > 0) on studentised statistics.
 */
export function multipleTests(x: MultipleTestInput): MultipleTestResult {
  const S = x.d.length;
  const B = x.dStar.length;
  const sd = new Array<number>(S);
  for (let s = 0; s < S; s++) {
    const col: number[] = [];
    for (let b = 0; b < B; b++) col.push(x.dStar[b][s]);
    sd[s] = sampleSd(col) || 1e-12;
  }
  const t = x.d.map((d, s) => d / sd[s]);
  // Centred bootstrap statistics (the null distribution): (d* - d) / sd.
  const z = x.dStar.map((row) => row.map((v, s) => (v - x.d[s]) / sd[s]));
  const rawP = t.map((ts, s) => (z.filter((row) => row[s] >= ts).length + 1) / (B + 1));
  const tMax = Math.max(...t);
  const whiteRcP = (z.filter((row) => Math.max(...row) >= tMax).length + 1) / (B + 1);
  // Hansen (2005) SPA_c: settings with t_s <= -sqrt(2 log log n) are centred at their (negative) mean, not at 0.
  const thr = -Math.sqrt(2 * Math.log(Math.log(Math.max(3, x.nClusters))));
  const spaStat = Math.max(0, tMax);
  const zSpa = x.dStar.map((row) => row.map((v, s) => (v - (t[s] <= thr ? 0 : x.d[s])) / sd[s]));
  const hansenSpaP = (zSpa.filter((row) => Math.max(0, ...row) >= spaStat).length + 1) / (B + 1);
  // Romano-Wolf stepdown: order by t, p_adj(k) = max_{j <= k} P*(max over settings j.. of z >= t_(j)).
  const order = t.map((v, i) => [v, i] as const).sort((a, b) => b[0] - a[0]).map(([, i]) => i);
  const romanoWolfP = new Array<number>(S);
  // Suffix maxima of z over the ordered settings, per replicate.
  const suffixMax: Float64Array[] = z.map((row) => {
    const m = new Float64Array(S + 1);
    m[S] = -Infinity;
    for (let k = S - 1; k >= 0; k--) m[k] = Math.max(m[k + 1], row[order[k]]);
    return m;
  });
  let running = 0;
  for (let k = 0; k < S; k++) {
    const tk = t[order[k]];
    let c = 0;
    for (let b = 0; b < B; b++) if (suffixMax[b][k] >= tk) c++;
    running = Math.max(running, (c + 1) / (B + 1));
    romanoWolfP[order[k]] = running;
  }
  return { t, rawP, whiteRcP, hansenSpaP, romanoWolfP };
}
