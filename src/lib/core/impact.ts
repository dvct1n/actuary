// Calibrated swap-cost model, fitted to live Jupiter quotes (scripts/jupiter-benchmark.ts). Pure and deterministic.
//
// Constant product on the full TVL (cost.ts swapCost) mis-states depth for concentrated-liquidity pools and uses one fee
// for every DEX. This model keeps the same inputs (trade size, pool TVL, DEX id) and replaces the curve with a per-DEX-family
// power law fitted on the train split of the benchmark:
//
//   s       = sizeUsd / reserveUsd                    (trade size as a fraction of pool TVL)
//   u       = a * s^b                                 (a, b per family and side; constant product is about a = 2, b = 1)
//   impact  = u / (1 + u)                             (saturates at 100% like x*y=k)
//   all-in  = 1 - (1 - fee) * (1 - impact)            (fee: per-DEX default from the benchmark's $1 round trips)
//
// The 90% bands come from out-of-fold (by pool) residual quantiles in log(x + eps) space on the train split.

export type DexFamily = "cpmm" | "damm" | "clmm" | "dlmm" | "bonding" | "other";
export const DEX_FAMILIES: readonly DexFamily[] = ["cpmm", "damm", "clmm", "dlmm", "bonding", "other"];

/** DEX family from a CoinGecko dex id (raydium, orca, ...) or a Jupiter route label (Raydium CP, Whirlpool, ...). */
export function dexFamily(dex: string): DexFamily {
  const d = dex.toLowerCase().trim();
  if (d === "pump.fun" || d === "pump-fun" || d.includes("launchlab") || d === "dynamic bonding curve" || d === "meteora-dbc" || d === "letsbonk-fun" || d === "moonshot" || d === "moonit")
    return "bonding";
  if (d.includes("clmm") || d === "whirlpool" || d === "orca" || d.includes("pancakeswap") || d === "byreal") return "clmm";
  if (d.includes("dlmm") || d === "meteora dlmm") return "dlmm";
  if (d.includes("damm") || d === "meteora") return "damm";
  if (d === "raydium" || d === "raydium cp" || d === "pump.fun amm" || d === "pumpswap" || d === "raydium-cpmm") return "cpmm";
  return "other";
}

/** CoinGecko DEX id -> Jupiter DEX labels for Jupiter's `dexes=` filter (quotes restricted to that DEX). */
export const JUPITER_DEX_LABELS: Readonly<Record<string, string>> = {
  raydium: "Raydium,Raydium CP",
  "raydium-clmm": "Raydium CLMM",
  orca: "Whirlpool",
  meteora: "Meteora DLMM,Meteora",
  "meteora-damm-v2": "Meteora DAMM v2",
  pumpswap: "Pump.fun Amm",
  "pump-fun": "Pump.fun",
};

/**
 * CoinGecko's "meteora" id is Meteora DLMM (the benchmark's Jupiter route labels confirm it), while the Jupiter label
 * "Meteora" is the older DAMM v1. Use this for CoinGecko ids; dexFamily() for Jupiter labels.
 */
export function dexFamilyFromCoinGecko(cgDex: string): DexFamily {
  return cgDex.toLowerCase().trim() === "meteora" ? "dlmm" : dexFamily(cgDex);
}

/** 32-bit FNV-1a of a string followed by the murmur3 finalizer (good low-bit mixing for mod 100). */
export function hash32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Deterministic ~70/30 train/test split by pool address. Never tune on test. */
export function isTrainPool(address: string): boolean {
  return hash32(address) % 100 < 70;
}

/** One benchmark observation (all costs in %). */
export interface BenchPoint {
  pool: string;
  /** CoinGecko dex id. */
  dex: string;
  /** Jupiter route label of the pool (from the $1 direct quote). */
  label: string;
  family: DexFamily;
  reserveUsd: number;
  sizeUsd: number;
  side: "buy" | "sell";
  /** direct = restricted to the pool itself; best = Jupiter's default route. */
  route: "direct" | "best";
  /** 1 - output value at the pool's fee-free mid / input value, %. */
  allInPct: number;
  /** Loss beyond the $1 quote on the same route, %. */
  impactPct: number;
  /** One-way fee estimated from the pool's $1 round trip, %. */
  feeEstPct: number;
  /** Jupiter's own priceImpactPct field, %. */
  jupImpactPct: number;
  hops: number;
}

export interface PowerLaw {
  a: number;
  b: number;
}

export interface FamilyParams {
  /**
   * "power": a, b fitted. "cp": constant product on reserve/2 (a = 2(1 - fee), b = 1), chosen when it had the lower
   * out-of-fold error on the train split (true x*y=k pools, where a fitted curve only adds noise).
   */
  curve?: "power" | "cp";
  /** Out-of-fold median |log ratio| of the impact, power law vs constant product (train split; the basis of `curve`). */
  oofMedAbsLog?: { power: number; cp: number };
  buy: PowerLaw;
  sell: PowerLaw;
  /** Default fee for the family, % (median of the train pools' $1 round-trip fee estimates). */
  feePct: number;
  /**
   * 5% and 95% quantiles of out-of-fold log((meas + eps) / (pred + eps)), impact and all-in; byShare overrides them per
   * trade-size bucket (size / TVL) when the bucket had enough out-of-fold residuals.
   */
  band: { impact: [number, number]; allIn: [number, number]; byShare?: Partial<Record<ShareKey, { impact: [number, number]; allIn: [number, number]; n: number }>> };
  nPools: number;
  nPoints: number;
}

export interface ImpactCalibration {
  version: string;
  fittedOn: string;
  /** Smoothing for log ratios, in percentage points. */
  epsPct: number;
  bandLevel: number;
  trainPools: number;
  /** Families with enough train pools; others use `global`. */
  families: Partial<Record<DexFamily, FamilyParams>>;
  global: FamilyParams;
  /** Per CoinGecko dex id default fee, % (median of train pools' fee estimates). */
  feeByDex: Record<string, number>;
}

export interface CalibratedCost {
  sizeUsd: number;
  family: DexFamily;
  /** Whether the family had its own fit (else the global one). */
  familyFit: boolean;
  feePct: number;
  impactPct: number;
  slippagePct: number;
  impactBandPct: [number, number];
  slippageBandPct: [number, number];
  bandLevel: number;
}

/** Trade size as a share of TVL: < 0.1%, 0.1-1%, >= 1%. */
export type ShareKey = "lt0.1pct" | "0.1to1pct" | "ge1pct";
export function shareKey(s: number): ShareKey {
  return s < 0.001 ? "lt0.1pct" : s < 0.01 ? "0.1to1pct" : "ge1pct";
}
const MIN_BAND_POINTS = 25;

const DEFAULT_EPS = 0.02;
const HUBER_DELTA = 0.5;
/**
 * Pools whose $1 round trip implies a one-way fee above this (%), e.g. Token-2022 transfer fees or fee-scheduler traps,
 * are left out of the depth and fee fits (they stay in the evaluation). The live Jupiter quote catches them; the model cannot.
 */
export const PATHOLOGICAL_FEE_PCT = 10;

/** impact (fraction) = u/(1+u), u = a s^b. */
export function powerLawImpact(s: number, p: PowerLaw): number {
  if (!(s > 0)) return 0;
  if (!Number.isFinite(s)) return 1;
  const u = p.a * s ** p.b;
  return Number.isFinite(u) ? u / (1 + u) : 1;
}

function bandAround(predPct: number, q: [number, number], eps: number): [number, number] {
  const lo = Math.max(0, (predPct + eps) * Math.exp(q[0]) - eps);
  const hi = Math.min(100, (predPct + eps) * Math.exp(q[1]) - eps);
  return [Math.min(lo, predPct), Math.max(hi, predPct)];
}

export function familyParams(cal: ImpactCalibration, family: DexFamily): { p: FamilyParams; familyFit: boolean } {
  const p = cal.families[family];
  return p ? { p, familyFit: true } : { p: cal.global, familyFit: false };
}

/** Default fee, %, for a CoinGecko dex id under a calibration. */
export function calibratedFeePct(cal: ImpactCalibration, cgDex: string): number {
  const f = cal.feeByDex[cgDex];
  return f !== undefined ? f : familyParams(cal, dexFamilyFromCoinGecko(cgDex)).p.feePct;
}

/**
 * Calibrated cost of a swap of sizeUsd into a pool with TVL reserveUsd on CoinGecko dex `cgDex`.
 * feePct overrides the per-DEX default (pass a real fee when known).
 */
export function calibratedCost(
  sizeUsd: number,
  reserveUsd: number,
  cgDex: string,
  cal: ImpactCalibration,
  opts: { side?: "buy" | "sell"; feePct?: number; family?: DexFamily } = {},
): CalibratedCost {
  const family = opts.family ?? dexFamilyFromCoinGecko(cgDex);
  const { p, familyFit } = familyParams(cal, family);
  const feePct = opts.feePct ?? calibratedFeePct(cal, cgDex);
  const X = Math.max(0, sizeUsd);
  const s = reserveUsd > 0 ? X / reserveUsd : X > 0 ? Infinity : 0;
  const imp = powerLawImpact(s, opts.side === "sell" ? p.sell : p.buy) * 100;
  const all = X > 0 ? (1 - (1 - feePct / 100) * (1 - imp / 100)) * 100 : 0;
  const band = p.band.byShare?.[shareKey(s)] ?? p.band;
  return {
    sizeUsd: X,
    family,
    familyFit,
    feePct,
    impactPct: imp,
    slippagePct: all,
    impactBandPct: X > 0 ? bandAround(imp, band.impact, cal.epsPct) : [0, 0],
    slippageBandPct: X > 0 ? bandAround(all, band.allIn, cal.epsPct) : [0, 0],
    bandLevel: cal.bandLevel,
  };
}

/** Largest size (USD) with calibrated buy impact <= maxImpactPct: s = (u/a)^(1/b), u = m/(1-m). */
export function calibratedMaxSizeForImpact(reserveUsd: number, maxImpactPct: number, cgDex: string, cal: ImpactCalibration): number {
  const m = maxImpactPct / 100;
  if (!(m > 0) || !(reserveUsd > 0)) return 0;
  if (m >= 1) return Number.POSITIVE_INFINITY;
  const { buy } = familyParams(cal, dexFamilyFromCoinGecko(cgDex)).p;
  return reserveUsd * (m / (1 - m) / buy.a) ** (1 / buy.b);
}

/**
 * Scale the calibrated curve through one executable anchor point (e.g. a Jupiter quote: size S0 had impact I0) and
 * return the size where impact reaches maxImpactPct, keeping the family's exponent b: S = S0 * (u_m / u_0)^(1/b).
 * Returns NaN when the anchor has no measurable impact (I0 <= 0).
 */
export function maxSizeFromAnchor(anchorSizeUsd: number, anchorImpactPct: number, maxImpactPct: number, b: number): number {
  const i0 = anchorImpactPct / 100;
  const m = maxImpactPct / 100;
  if (!(anchorSizeUsd > 0) || !(i0 > 0) || !(i0 < 1) || !(m > 0) || !(b > 0)) return NaN;
  if (m >= 1) return Number.POSITIVE_INFINITY;
  return anchorSizeUsd * ((m / (1 - m)) / (i0 / (1 - i0))) ** (1 / b);
}

// ---------------------------------------------------------------- statistics helpers

export function quantile(xs: number[], q: number): number {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const pos = (v.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

const median = (xs: number[]) => quantile(xs, 0.5);

function ranks(xs: number[]): number[] {
  const idx = xs.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
  const r = new Array<number>(xs.length);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
}

/** Spearman rank correlation (average ranks for ties). NaN for fewer than 3 points or no variance. */
export function spearman(xs: number[], ys: number[]): number {
  if (xs.length !== ys.length || xs.length < 3) return NaN;
  const rx = ranks(xs);
  const ry = ranks(ys);
  const n = xs.length;
  const mx = rx.reduce((a, b) => a + b, 0) / n;
  const my = ry.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (rx[i] - mx) * (ry[i] - my);
    sxx += (rx[i] - mx) ** 2;
    syy += (ry[i] - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}

// ---------------------------------------------------------------- fitting

const logr = (pred: number, meas: number, eps: number) => Math.log(Math.max(0, meas) + eps) - Math.log(Math.max(0, pred) + eps);

/**
 * Robust (pseudo-Huber, delta = 0.5) fit in log(impact% + eps) over (a, b): grid over b (0.3..1.8, step 0.02, then refined to
 * 0.005 around the best), golden-section over log a. Points: [s, measured impact %] (negative measurements count as 0).
 */
export function fitPowerLaw(pts: Array<[number, number]>, eps = DEFAULT_EPS): PowerLaw {
  const P = pts.filter(([s, m]) => s > 0 && Number.isFinite(s) && Number.isFinite(m));
  if (!P.length) return { a: 2, b: 1 };
  const lnS = P.map(([s]) => Math.log(s));
  const target = P.map(([, m]) => Math.log(Math.max(0, m) + eps));
  const sb = new Float64Array(P.length);
  const lossA = (a: number) => {
    let L = 0;
    for (let i = 0; i < P.length; i++) {
      const u = a * sb[i];
      const r = (target[i] - Math.log((100 * u) / (1 + u) + eps)) / HUBER_DELTA;
      L += Math.sqrt(1 + r * r) - 1;
    }
    return L;
  };
  const fitB = (b: number) => {
    for (let i = 0; i < P.length; i++) sb[i] = Math.exp(b * lnS[i]);
    let lo = Math.log(1e-4);
    let hi = Math.log(1e5);
    const g = (Math.sqrt(5) - 1) / 2;
    for (let k = 0; k < 50; k++) {
      const m1 = hi - g * (hi - lo);
      const m2 = lo + g * (hi - lo);
      if (lossA(Math.exp(m1)) < lossA(Math.exp(m2))) hi = m2;
      else lo = m1;
    }
    const a = Math.exp((lo + hi) / 2);
    return { a, b, L: lossA(a) };
  };
  let best = { a: 2, b: 1, L: Infinity };
  for (let b = 0.3; b <= 1.8001; b += 0.02) {
    const r = fitB(b);
    if (r.L < best.L) best = r;
  }
  const b0 = best.b;
  for (let b = b0 - 0.02; b <= b0 + 0.02001; b += 0.005) {
    const r = fitB(b);
    if (r.L < best.L) best = r;
  }
  return { a: Number(best.a.toPrecision(6)), b: Number(best.b.toFixed(3)) };
}

export interface FitOptions {
  fittedOn: string;
  trainPools: number;
  eps?: number;
  /** Minimum train pools for a family-specific fit (default 5). */
  minPools?: number;
  /** Folds for the out-of-fold band residuals (default 5). */
  folds?: number;
  /**
   * Fee of the global (fallback) fit, used for DEXes without a benchmark fee (default: the median of all train pools).
   * The benchmark passes DEFAULT_FEE_PCT: a median dominated by low-fee CLMM pools is not a safe default for an unknown DEX.
   */
  globalFeePct?: number;
}

function poolFold(pool: string, k: number): number {
  return hash32(`fold:${pool}`) % k;
}

function fitFamily(points: BenchPoint[], eps: number, curve: "power" | "cp" = "power"): Omit<FamilyParams, "band"> {
  const direct = points.filter((p) => p.route === "direct");
  const fees = new Map<string, number>();
  for (const p of direct) if (Number.isFinite(p.feeEstPct)) fees.set(p.pool, p.feeEstPct);
  const feePct = Number(median([...fees.values()]).toFixed(4));
  const base = { curve, feePct, nPools: new Set(direct.map((p) => p.pool)).size, nPoints: direct.length };
  if (curve === "cp") {
    const cp = { a: Number((2 * (1 - feePct / 100)).toFixed(6)), b: 1 };
    return { ...base, buy: cp, sell: cp };
  }
  const sv = (side: "buy" | "sell") => direct.filter((p) => p.side === side).map((p) => [p.sizeUsd / p.reserveUsd, p.impactPct] as [number, number]);
  const both = direct.map((p) => [p.sizeUsd / p.reserveUsd, p.impactPct] as [number, number]);
  const buyPts = sv("buy");
  const sellPts = sv("sell");
  const shared = fitPowerLaw(both, eps);
  const buy = buyPts.length >= 15 ? fitPowerLaw(buyPts, eps) : shared;
  const sell = sellPts.length >= 15 ? fitPowerLaw(sellPts, eps) : shared;
  return { ...base, buy, sell };
}

function predictPoint(p: BenchPoint, fp: Omit<FamilyParams, "band">, feePct: number) {
  const imp = powerLawImpact(p.sizeUsd / p.reserveUsd, p.side === "sell" ? fp.sell : fp.buy) * 100;
  return { imp, all: (1 - (1 - feePct / 100) * (1 - imp / 100)) * 100 };
}

/** Fit the calibrated model on (train) benchmark points. Bands from out-of-fold residuals by pool. */
export function fitImpactModel(points: BenchPoint[], o: FitOptions): ImpactCalibration {
  const eps = o.eps ?? DEFAULT_EPS;
  const minPools = o.minPools ?? 5;
  const K = o.folds ?? 5;
  const direct = points.filter(
    (p) => p.route === "direct" && Number.isFinite(p.impactPct) && Number.isFinite(p.allInPct) && p.reserveUsd > 0 && p.feeEstPct <= PATHOLOGICAL_FEE_PCT,
  );
  // Per CoinGecko dex fee: median of per-pool fee estimates.
  const feeByDex: Record<string, number> = {};
  const byDex = new Map<string, Map<string, number>>();
  for (const p of direct) {
    if (!byDex.has(p.dex)) byDex.set(p.dex, new Map());
    byDex.get(p.dex)!.set(p.pool, p.feeEstPct);
  }
  for (const [d, m] of [...byDex.entries()].sort()) if (m.size >= 3) feeByDex[d] = Number(median([...m.values()]).toFixed(4));
  const feeFor = (p: BenchPoint, fallback: number) => feeByDex[p.dex] ?? fallback;

  const bandFor = (subset: BenchPoint[], fitSubset: (train: BenchPoint[]) => Omit<FamilyParams, "band">): FamilyParams["band"] => {
    const res: Array<{ k: ShareKey; i: number; a: number }> = [];
    for (let k = 0; k < K; k++) {
      const tr = subset.filter((p) => poolFold(p.pool, K) !== k);
      const te = subset.filter((p) => poolFold(p.pool, K) === k);
      if (!te.length || new Set(tr.map((p) => p.pool)).size < 3) continue;
      const fp = fitSubset(tr);
      for (const p of te) {
        // The pool's own fee estimate is not known at prediction time: use the dex / family default.
        const pr = predictPoint(p, fp, feeFor(p, fp.feePct));
        res.push({ k: shareKey(p.sizeUsd / p.reserveUsd), i: logr(pr.imp, p.impactPct, eps), a: logr(pr.all, p.allInPct, eps) });
      }
    }
    const r4 = (x: number) => Number(x.toFixed(4));
    const q = (rs: typeof res) => ({
      impact: [r4(quantile(rs.map((r) => r.i), 0.05)), r4(quantile(rs.map((r) => r.i), 0.95))] as [number, number],
      allIn: [r4(quantile(rs.map((r) => r.a), 0.05)), r4(quantile(rs.map((r) => r.a), 0.95))] as [number, number],
    });
    const byShare: NonNullable<FamilyParams["band"]["byShare"]> = {};
    for (const key of ["lt0.1pct", "0.1to1pct", "ge1pct"] as ShareKey[]) {
      const rs = res.filter((r) => r.k === key);
      if (rs.length >= MIN_BAND_POINTS) byShare[key] = { ...q(rs), n: rs.length };
    }
    return { ...q(res), byShare };
  };

  // Out-of-fold median |log ratio| of the impact for one curve kind (folds by pool, within the train split).
  const oof = (subset: BenchPoint[], curve: "power" | "cp") => {
    const r: number[] = [];
    for (let k = 0; k < K; k++) {
      const tr = subset.filter((p) => poolFold(p.pool, K) !== k);
      const te = subset.filter((p) => poolFold(p.pool, K) === k);
      if (!te.length || new Set(tr.map((p) => p.pool)).size < 3) continue;
      const fp = fitFamily(tr, eps, curve);
      for (const p of te) r.push(Math.abs(logr(predictPoint(p, fp, fp.feePct).imp, p.impactPct, eps)));
    }
    return Number(median(r).toFixed(4));
  };
  const fitWithChoice = (sub: BenchPoint[]): FamilyParams => {
    const scores = { power: oof(sub, "power"), cp: oof(sub, "cp") };
    const curve: "power" | "cp" = scores.cp <= scores.power ? "cp" : "power";
    return { ...fitFamily(sub, eps, curve), oofMedAbsLog: scores, band: bandFor(sub, (tr) => fitFamily(tr, eps, curve)) };
  };
  const families: Partial<Record<DexFamily, FamilyParams>> = {};
  for (const fam of DEX_FAMILIES) {
    const sub = direct.filter((p) => p.family === fam);
    if (new Set(sub.map((p) => p.pool)).size < minPools) continue;
    families[fam] = fitWithChoice(sub);
  }
  const g = fitWithChoice(direct);
  const global: FamilyParams = o.globalFeePct !== undefined ? { ...g, feePct: o.globalFeePct } : g;
  return { version: `jupiter-${o.fittedOn}`, fittedOn: o.fittedOn, epsPct: eps, bandLevel: 0.9, trainPools: o.trainPools, families, global, feeByDex };
}

// ---------------------------------------------------------------- evaluation

export interface ErrStats {
  medAbsErrPp: number;
  biasPp: number;
  medAbsLogRatio: number;
  within2x: number;
  spearman: number;
}

export interface EvalRow {
  group: string;
  n: number;
  pools: number;
  old: ErrStats;
  new: ErrStats;
  bandCoverage?: number;
}

export function errStats(pred: number[], meas: number[], eps = DEFAULT_EPS): ErrStats {
  const d = pred.map((p, i) => p - meas[i]);
  const lr = pred.map((p, i) => Math.abs(logr(p, meas[i], eps)));
  return {
    medAbsErrPp: median(d.map(Math.abs)),
    biasPp: median(d),
    medAbsLogRatio: median(lr),
    within2x: lr.length ? lr.filter((x) => x <= Math.log(2)).length / lr.length : NaN,
    spearman: spearman(pred, meas),
  };
}

export interface ImpactEvaluation {
  impact: EvalRow[];
  allIn: EvalRow[];
  allInVsBest: EvalRow[];
  jupiterImpactField: { direct: ErrStats & { n: number }; best: ErrStats & { n: number } };
}

/** Size bucket label for a trade (USD). */
export function sizeBucket(sizeUsd: number): string {
  return sizeUsd < 50 ? "$10" : sizeUsd < 500 ? "$100" : sizeUsd < 5_000 ? "$1k" : sizeUsd < 50_000 ? "$10k" : "$100k";
}
/** Trade size as a share of TVL, bucketed. */
export function shareBucket(s: number): string {
  return s < 0.001 ? "size<0.1% TVL" : s < 0.01 ? "size 0.1-1% TVL" : "size>=1% TVL";
}

/**
 * Old (constant product, fee oldFeePct) vs calibrated, on benchmark points. `oldCost` is injected so this file does not
 * depend on cost.ts (callers pass swapCost).
 */
export function evaluateImpactModel(
  points: BenchPoint[],
  cal: ImpactCalibration,
  oldCost: (sizeUsd: number, reserveUsd: number) => { priceImpactPct: number; slippagePct: number },
): ImpactEvaluation {
  const eps = cal.epsPct;
  const rows = (pts: BenchPoint[], measure: "impact" | "allIn"): EvalRow[] => {
    const groups = new Map<string, BenchPoint[]>();
    const add = (g: string, p: BenchPoint) => {
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(p);
    };
    for (const p of pts) {
      add("all", p);
      add(`family:${p.family}`, p);
      add(`size:${sizeBucket(p.sizeUsd)}`, p);
      add(`side:${p.side}`, p);
      add(`share:${shareBucket(p.sizeUsd / p.reserveUsd)}`, p);
    }
    const out: EvalRow[] = [];
    for (const [g, gp] of groups) {
      const meas = gp.map((p) => (measure === "impact" ? p.impactPct : p.allInPct));
      const o = gp.map((p) => oldCost(p.sizeUsd, p.reserveUsd));
      const n = gp.map((p) => calibratedCost(p.sizeUsd, p.reserveUsd, p.dex, cal, { side: p.side, family: p.family }));
      const oldPred = o.map((c) => (measure === "impact" ? c.priceImpactPct : c.slippagePct));
      const newPred = n.map((c) => (measure === "impact" ? c.impactPct : c.slippagePct));
      const inBand = n.filter((c, i) => {
        const [lo, hi] = measure === "impact" ? c.impactBandPct : c.slippageBandPct;
        // Same convention as the residuals: a (noise) negative measurement counts as 0.
        const m = Math.max(0, meas[i]);
        return m >= lo - 1e-9 && m <= hi + 1e-9;
      }).length;
      out.push({ group: g, n: gp.length, pools: new Set(gp.map((p) => p.pool)).size, old: errStats(oldPred, meas, eps), new: errStats(newPred, meas, eps), bandCoverage: inBand / gp.length });
    }
    const order = (g: string) => (g === "all" ? "0" : g);
    return out.sort((a, b) => order(a.group).localeCompare(order(b.group)));
  };
  const direct = points.filter((p) => p.route === "direct");
  const best = points.filter((p) => p.route === "best");
  const jf = (pts: BenchPoint[]) => {
    const ok = pts.filter((p) => Number.isFinite(p.jupImpactPct));
    return { n: ok.length, ...errStats(ok.map((p) => p.jupImpactPct), ok.map((p) => p.impactPct), eps) };
  };
  return { impact: rows(direct, "impact"), allIn: rows(direct, "allIn"), allInVsBest: rows(best, "allIn"), jupiterImpactField: { direct: jf(direct), best: jf(best) } };
}
