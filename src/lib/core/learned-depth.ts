// Learned effective depth ("impact model v3"): how deep a token is for Jupiter's best route, learned from Jupiter quotes.
// Pure and deterministic.
//
// Jupiter routes through venues CoinGecko does not list (proprietary AMMs and order books), and CoinGecko's secondary pools
// are often stale, so neither the deepest pool's reserve nor the sum of reserves is the depth Jupiter sees. Here the
// deepest CoinGecko venue's calibrated family curve (impact.ts: u = a (S / D)^b, impact = u / (1 + u)) is evaluated on an
// EFFECTIVE depth
//
//   ln(D_eff / R_deep) = c + sum_j w_j z_j + beta(z) (ln(S / R_deep) - L0),   beta(z) = clamp(beta0 + sum_j v_j z_j, lo, hi)
//   z_j = clamp((x_j - mean_j) / sd_j, -zMax, zMax)
//
// where R_deep is the deepest venue's reserve, x are features of the token's CoinGecko pool list (reserves, volume, trades,
// traders, age, FDV, volatility, CoinGecko listing; see depthFeatures). beta(z) < 1 lets the effective depth grow with size
// at a rate that depends on the token (u is proportional to S^(b (1 - beta)): impact stays increasing in S); it is how a
// liquid token's flatter impact curve (Jupiter splitting a larger order over more venues) is carried. Coefficients are fitted on train tokens by
// scripts/jupiter-depth-benchmark.ts (Huber loss on log(impact + eps), ridge on standardized features) and the 90% band is
// split conformal on calibration tokens (learned-depth-calibration.ts).
import { familyParams, withTurnover, type ImpactCalibration, type PowerLaw } from "./impact";
import { USDC_MINT_ADDR, USDT_MINT_ADDR, tokenVenues, type TokenPoolInput, type TokenVenue } from "./token-impact";

/** Features of a token's CoinGecko pool list (all finite after imputation). */
export const DEPTH_FEATURES = [
  "logReserveDeep",
  "logReserveRatio",
  "logVenues",
  "logTurnover",
  "recent1h",
  "logTx24",
  "logTraders24",
  "logAvgTrade",
  "logFdvRatio",
  "logAgeDays",
  "absChg24",
  "absChg1h",
  "listed",
  "famClmm",
  "famDlmm",
  "famDamm",
  "famBonding",
  "stableQuote",
  "clmmXDepth",
  "dlmmXDepth",
  "pegUsd",
  "pegSol",
  "sell",
] as const;
export type DepthFeature = (typeof DEPTH_FEATURES)[number];

/** Venue rules for the features (the token-wide calibration's rules; every venue, no relative cutoff). */
export interface DepthVenueRules {
  minReserveUsd: number;
  majorHopPct: number;
  otherHopPct: number;
  otherQuote: "all" | "base-only" | "none";
}

export interface TokenDepthFeatures {
  /** Deepest venue (its family curve carries the effective depth). */
  deepest: TokenVenue;
  venues: number;
  totalReserveUsd: number;
  /** Raw feature values; null = missing (imputed at prediction). "sell" is set per trade. */
  raw: Record<Exclude<DepthFeature, "sell">, number | null>;
}

const ln = Math.log;
const LN_1M = Math.log(1_000_000);
/** pegUsd: |price - $1| <= 3% (stablecoins). pegSol: price 0.98-1.5 SOL (liquid-staking tokens, about 1.0-1.4 SOL; SOL itself is 1). */
export const PEG_USD_TOL = 0.03;
export const PEG_SOL_RANGE: [number, number] = [0.98, 1.5];
const finite = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x);

/**
 * Features of the token from its CoinGecko pool list. null when the token has no venue (no pool with >= the minimum reserve
 * that the depth check passes). nowSec: when the list was fetched (for the age).
 */
export function depthFeatures(pools: TokenPoolInput[], tokenMint: string, inputMint: string, cal: ImpactCalibration, rules: DepthVenueRules, nowSec: number): TokenDepthFeatures | null {
  const { venues } = tokenVenues(pools, tokenMint, inputMint, cal, { ...rules, minShareOfDeepest: 0 });
  if (!venues.length) return null;
  const deepest = venues[0];
  const byAddr = new Map(pools.map((p) => [p.address, p]));
  const vp = venues.map((v) => byAddr.get(v.address)!).filter(Boolean);
  const R = deepest.reserveUsd;
  const Rsum = venues.reduce((a, v) => a + v.reserveUsd, 0);
  const sum = (f: (p: TokenPoolInput) => number | null | undefined) => {
    const xs = vp.map(f).filter(finite);
    return xs.length ? xs.reduce((a, b) => a + b, 0) : null;
  };
  const v24 = sum((p) => p.volume24hUsd) ?? 0;
  const v1h = sum((p) => p.activity?.volume1hUsd);
  const tx = sum((p) => (finite(p.activity?.buys24) || finite(p.activity?.sells24) ? (p.activity?.buys24 ?? 0) + (p.activity?.sells24 ?? 0) : null));
  const traders = sum((p) => (finite(p.activity?.buyers24) || finite(p.activity?.sellers24) ? (p.activity?.buyers24 ?? 0) + (p.activity?.sellers24 ?? 0) : null));
  // Token-level fields come from the deepest venue where the token is the base (FDV and price change are the base token's).
  const asBase = vp.filter((p) => p.baseMint === tokenMint);
  const ref = asBase[0];
  const fdv = asBase.map((p) => p.fdvUsd).find((x) => finite(x) && x > 0) ?? null;
  const created = vp.map((p) => p.activity?.createdAt).filter((x): x is number => finite(x) && x > 0);
  const listed = vp.some((p) => (p.baseMint === tokenMint ? p.activity?.baseListed : p.activity?.quoteListed));
  const anyActivity = vp.some((p) => p.activity !== undefined);
  // The token's price (deepest venue that reports one): pegged assets (stablecoins near $1, liquid-staking tokens at 1-1.5 SOL)
  // have deep venues CoinGecko does not list (stable swaps, stake pools).
  const priceOf = (p: TokenPoolInput, native: boolean) =>
    p.baseMint === tokenMint ? (native ? p.activity?.basePriceNative : p.activity?.basePriceUsd) : native ? p.activity?.quotePriceNative : p.activity?.quotePriceUsd;
  const priceUsd = vp.map((p) => priceOf(p, false)).find((x) => finite(x) && x > 0) ?? null;
  const priceSol = vp.map((p) => priceOf(p, true)).find((x) => finite(x) && x > 0) ?? null;
  const fam = deepest.family;
  return {
    deepest,
    venues: venues.length,
    totalReserveUsd: Rsum,
    raw: {
      logReserveDeep: ln(R),
      logReserveRatio: ln(Rsum / R),
      logVenues: ln(venues.length),
      logTurnover: ln((v24 + 1) / R),
      recent1h: v1h !== null ? ln((24 * v1h + 1) / (v24 + 1)) : null,
      logTx24: tx !== null ? ln(1 + tx) : null,
      logTraders24: traders !== null ? ln(1 + traders) : null,
      logAvgTrade: tx !== null ? ln((v24 + 1) / (tx + 1)) : null,
      logFdvRatio: fdv !== null ? ln(fdv / R) : null,
      logAgeDays: created.length ? ln(1 + Math.max(0, nowSec - Math.min(...created)) / 86_400) : null,
      absChg24: ref && finite(ref.chg24Pct) ? ln(1 + Math.abs(ref.chg24Pct)) : null,
      absChg1h: ref && finite(ref.activity?.chg1hPct) ? ln(1 + Math.abs(ref.activity!.chg1hPct!)) : null,
      listed: anyActivity ? (listed ? 1 : 0) : null,
      famClmm: fam === "clmm" ? 1 : 0,
      famDlmm: fam === "dlmm" ? 1 : 0,
      famDamm: fam === "damm" ? 1 : 0,
      famBonding: fam === "bonding" ? 1 : 0,
      stableQuote: deepest.otherMint === USDC_MINT_ADDR || deepest.otherMint === USDT_MINT_ADDR ? 1 : 0,
      // Family x depth: a deep concentrated / DLMM venue is deeper (or shallower) for Jupiter than its family curve says
      // (the curves were fitted mostly on small pools). Centered at a $1M reserve.
      clmmXDepth: fam === "clmm" ? ln(R) - LN_1M : 0,
      dlmmXDepth: fam === "dlmm" ? ln(R) - LN_1M : 0,
      pegUsd: priceUsd !== null ? (Math.abs(priceUsd - 1) <= PEG_USD_TOL ? 1 : 0) : null,
      pegSol: priceSol !== null ? (priceSol >= PEG_SOL_RANGE[0] && priceSol <= PEG_SOL_RANGE[1] ? 1 : 0) : null,
    },
  };
}

/** Linear model of ln(D_eff / R_deep) (see the file header). */
export interface DepthModel {
  features: DepthFeature[];
  mean: number[];
  sd: number[];
  coef: number[];
  intercept: number;
  /** beta0: coefficient of ln(S / R_deep) - sizeCenter at z = 0. */
  sizeSlope: number;
  /** v: how the size slope moves with each standardized feature (empty or zeros: one slope for all tokens). */
  slopeCoef?: number[];
  /** L0, the center of ln(S / R_deep). */
  sizeCenter?: number;
  /** beta(z) is clamped to this range (upper end < 1 keeps impact increasing in size). */
  slopeRange?: [number, number];
  /** Standardized features are clamped to [-zMax, zMax]. */
  zMax: number;
  /** "family": the deepest venue's calibrated family curve (by side, turnover term included); "cp": constant product. */
  curve: "family" | "cp";
  /** Values for missing features (train medians). */
  impute: Partial<Record<DepthFeature, number>>;
  /**
   * Impact floor phi, %: Jupiter's best route has a small impact even where the depth term is negligible (its route for $1 and
   * for $100 can differ in venue and fee). Total impact = I + (1 - I) phi S / (S + floorHalfUsd); absent: no floor.
   */
  floorPct?: number;
  floorHalfUsd?: number;
}

export interface LearnedDepthCalibration {
  version: string;
  fittedOn: string;
  model: DepthModel;
  rules: DepthVenueRules;
  /** ln(D_eff / R_deep) is clamped to this range. */
  logRatioRange: [number, number];
  epsPct: number;
  bandLevel: number;
  /** Split-conformal quantiles of log((jup + eps) / (pred + eps)) on calibration tokens; by size bucket when it had >= 30 points. */
  band: { impact: [number, number]; n: number; bySize?: Record<string, { impact: [number, number]; n: number }> };
  /**
   * Where the card uses the learned depth: tokens whose venues hold at least this much in total (liquid tokens). Chosen AFTER
   * the first held-out evaluation (docs/METHODOLOGY.md): on long-tail tokens the single-pool / token-wide models were better.
   */
  gate?: { minTotalReserveUsd: number };
  trainTokens: number;
  calTokens: number;
  /** Model selection (grouped CV on train tokens). */
  selection?: Record<string, unknown>;
}

/** Whether the card uses the learned depth for this token (the calibration's gate; no gate: always). */
export function learnedDepthApplies(f: Pick<TokenDepthFeatures, "totalReserveUsd">, ldc: Pick<LearnedDepthCalibration, "gate">): boolean {
  return !ldc.gate || f.totalReserveUsd >= ldc.gate.minTotalReserveUsd;
}

/** Standardized feature vector for a side (missing values imputed, clamped). */
export function featureVector(f: TokenDepthFeatures, side: "buy" | "sell", m: DepthModel): number[] {
  return m.features.map((name, j) => {
    const raw = name === "sell" ? (side === "sell" ? 1 : 0) : f.raw[name];
    const x = finite(raw) ? raw : (m.impute[name] ?? m.mean[j]);
    const z = m.sd[j] > 0 ? (x - m.mean[j]) / m.sd[j] : 0;
    return Math.max(-m.zMax, Math.min(m.zMax, z));
  });
}

/** The size slope beta(z) of a standardized feature vector (clamped). */
export function sizeSlopeOf(z: number[], m: DepthModel): number {
  let beta = m.sizeSlope;
  if (m.slopeCoef) for (let j = 0; j < z.length; j++) beta += (m.slopeCoef[j] ?? 0) * z[j];
  const [lo, hi] = m.slopeRange ?? [-1, 0.9];
  return Math.max(lo, Math.min(hi, beta));
}

/** ln(D_eff / R_deep) at size S from a standardized feature vector. */
export function logDepthRatio(z: number[], sizeUsd: number, reserveUsd: number, m: DepthModel, range: [number, number] = [-6, 8]): number {
  let y = m.intercept + sizeSlopeOf(z, m) * (ln(Math.max(sizeUsd, 1e-9) / reserveUsd) - (m.sizeCenter ?? 0));
  for (let j = 0; j < z.length; j++) y += m.coef[j] * z[j];
  return Math.max(range[0], Math.min(range[1], y));
}

/**
 * The curve (a, b) the effective depth is plugged into. "family": the deepest venue's calibrated family curve for the side,
 * turnover term included (impact.ts), so a zero correction (D_eff = R_deep) is exactly the single-pool model on that venue;
 * "cp": constant product (a = 2, b = 1).
 */
export function depthCurve(venue: Pick<TokenVenue, "family" | "reserveUsd" | "volume24hUsd">, side: "buy" | "sell", m: Pick<DepthModel, "curve">, cal: ImpactCalibration): PowerLaw {
  if (m.curve === "cp") return { a: 2, b: 1 };
  const p = familyParams(cal, venue.family).p;
  return withTurnover(side === "sell" ? p.sell : p.buy, p.turnover, venue.volume24hUsd, venue.reserveUsd);
}

/** Impact (fraction) of size S on depth D with curve (a, b). */
export function curveImpact(sizeUsd: number, depthUsd: number, c: PowerLaw): number {
  if (!(sizeUsd > 0)) return 0;
  const u = c.a * (sizeUsd / depthUsd) ** c.b;
  return Number.isFinite(u) ? u / (1 + u) : 1;
}

export interface LearnedDepthCost {
  sizeUsd: number;
  side: "buy" | "sell";
  impactPct: number;
  impactBandPct: [number, number];
  bandLevel: number;
  /** Effective depth at this size, USD, and as a multiple of the deepest venue's reserve. */
  depthUsd: number;
  depthMultiple: number;
  deepestReserveUsd: number;
  deepestDex: string;
  venues: number;
  calibration: string;
}

/** Impact fraction with the model's floor added (monotone in S, <= 1). */
export function withFloor(impact: number, sizeUsd: number, m: Pick<DepthModel, "floorPct" | "floorHalfUsd">): number {
  if (!m.floorPct || !(sizeUsd > 0)) return impact;
  const fl = (m.floorPct / 100) * (sizeUsd / (sizeUsd + (m.floorHalfUsd ?? 100)));
  return impact + (1 - impact) * fl;
}

/** Effective depth (USD) at size S. */
export function effectiveDepthUsd(sizeUsd: number, f: TokenDepthFeatures, ldc: LearnedDepthCalibration, side: "buy" | "sell" = "buy"): number {
  const z = featureVector(f, side, ldc.model);
  const R = f.deepest.reserveUsd;
  return R * Math.exp(logDepthRatio(z, Math.max(sizeUsd, 1), R, ldc.model, ldc.logRatioRange));
}

/** Impact, %, of size S (vs a $0 trade). Non-decreasing in S (the size slope is clamped below 1). */
export function learnedImpactPct(sizeUsd: number, f: TokenDepthFeatures, ldc: LearnedDepthCalibration, cal: ImpactCalibration, side: "buy" | "sell" = "buy"): number {
  if (!(sizeUsd > 0)) return 0;
  const D = effectiveDepthUsd(sizeUsd, f, ldc, side);
  return withFloor(curveImpact(sizeUsd, D, depthCurve(f.deepest, side, ldc.model, cal)), sizeUsd, ldc.model) * 100;
}

/** Size bucket of the band ($100, $1k, $10k, $100k: nearest power of ten, clamped). */
export function depthSizeBucket(sizeUsd: number): string {
  const e = Math.max(2, Math.min(5, Math.round(Math.log10(Math.max(sizeUsd, 1)))));
  return ["$100", "$1k", "$10k", "$100k"][e - 2];
}

export function learnedDepthCost(sizeUsd: number, f: TokenDepthFeatures, ldc: LearnedDepthCalibration, cal: ImpactCalibration, side: "buy" | "sell" = "buy"): LearnedDepthCost {
  const S = Math.max(0, sizeUsd);
  const R = f.deepest.reserveUsd;
  const D = effectiveDepthUsd(S, f, ldc, side);
  const imp = learnedImpactPct(S, f, ldc, cal, side);
  const q = ldc.band.bySize?.[depthSizeBucket(S)]?.impact ?? ldc.band.impact;
  const eps = ldc.epsPct;
  const lo = Math.max(0, (imp + eps) * Math.exp(q[0]) - eps);
  const hi = Math.min(100, (imp + eps) * Math.exp(q[1]) - eps);
  return {
    sizeUsd: S,
    side,
    impactPct: imp,
    impactBandPct: S > 0 ? [Math.min(lo, imp), Math.max(hi, imp)] : [0, 0],
    bandLevel: ldc.bandLevel,
    depthUsd: D,
    depthMultiple: D / R,
    deepestReserveUsd: R,
    deepestDex: f.deepest.dex,
    venues: f.venues,
    calibration: ldc.version,
  };
}

/** Largest size (USD) whose learned-depth buy impact is <= maxImpactPct (bisection in log size; impact is monotone). */
export function learnedDepthMaxSize(maxImpactPct: number, f: TokenDepthFeatures, ldc: LearnedDepthCalibration, cal: ImpactCalibration): number {
  if (!(maxImpactPct > 0)) return 0;
  if (maxImpactPct >= 100) return Number.POSITIVE_INFINITY;
  const imp = (s: number) => learnedImpactPct(s, f, ldc, cal, "buy");
  let lo = Math.log(1e-2);
  let hi = Math.log(1e12);
  if (imp(Math.exp(hi)) <= maxImpactPct) return Math.exp(hi);
  if (imp(Math.exp(lo)) > maxImpactPct) return 0;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (imp(Math.exp(mid)) <= maxImpactPct) lo = mid;
    else hi = mid;
  }
  return Math.exp(lo);
}

// ------------------------------------------------------------------------------------------------------------ fitting

/** One label: Jupiter's best-route impact at sizeUsd, measured against a reference quote of refUsd on the same route. */
export interface DepthObs {
  /** Standardization happens inside the fit: raw (imputed) feature values in DEPTH_FEATURES order of the model. */
  x: number[];
  sizeUsd: number;
  refUsd: number;
  reserveUsd: number;
  curve: PowerLaw;
  /** Measured impact, %. */
  measPct: number;
  weight: number;
}

/** Predicted measured impact, % (relative to the reference size, like the measurement). */
export function relImpactPct(iS: number, iRef: number): number {
  return (1 - (1 - iS) / (1 - iRef)) * 100;
}

export interface FitDepthOptions {
  features: DepthFeature[];
  lambda: number;
  /** "none": no size term; "global": one slope; "features": a slope that moves with the features (v, ridge-penalized). */
  sizeSlope: "none" | "global" | "features";
  curve: "family" | "cp";
  epsPct?: number;
  huberDelta?: number;
  iters?: number;
  zMax?: number;
  slopeRange?: [number, number];
  logRatioRange?: [number, number];
  /** Fit the impact floor (DepthModel.floorPct). */
  floor?: boolean;
  floorHalfUsd?: number;
}

export type FittedDepthModel = Omit<DepthModel, "impute" | "curve"> & { loss: number };

/**
 * Fits the depth model: minimizes the weighted Huber loss of log((meas + eps) / (pred + eps)) plus lambda (|w|^2 + |v|^2)
 * (standardized features; intercept and global slope not penalized) by Adam with analytic gradients. Deterministic (zero
 * start). Each observation's x must be the raw feature values in opts.features order (missing values already imputed).
 */
export function fitDepthModel(obs: DepthObs[], opts: FitDepthOptions): FittedDepthModel {
  const p = opts.features.length;
  const eps = opts.epsPct ?? 0.02;
  const delta = opts.huberDelta ?? 1;
  const iters = opts.iters ?? 1500;
  const zMax = opts.zMax ?? 4;
  const [bLo, bHi] = opts.slopeRange ?? [-1, 0.9];
  const range = opts.logRatioRange ?? [-6, 8];
  const W = obs.reduce((a, o) => a + o.weight, 0) || 1;
  const mean = Array.from({ length: p }, (_, j) => obs.reduce((a, o) => a + o.weight * o.x[j], 0) / W);
  const sd = Array.from({ length: p }, (_, j) => Math.sqrt(obs.reduce((a, o) => a + o.weight * (o.x[j] - mean[j]) ** 2, 0) / W));
  const Z = obs.map((o) => o.x.map((v, j) => (sd[j] > 0 ? Math.max(-zMax, Math.min(zMax, (v - mean[j]) / sd[j])) : 0)));
  const L0 = obs.reduce((a, o) => a + o.weight * ln(o.sizeUsd / o.reserveUsd), 0) / W;
  const lS = obs.map((o) => ln(o.sizeUsd / o.reserveUsd) - L0);
  const lR = obs.map((o) => ln(Math.max(o.refUsd, 1e-9) / o.reserveUsd) - L0);
  const yM = obs.map((o) => ln(Math.max(0, o.measPct) + eps));
  // theta = [intercept, beta0, w_1..w_p, v_1..v_p, ln(phi)]
  const P = 3 + 2 * p;
  const half = opts.floorHalfUsd ?? 100;
  const flS = obs.map((o) => o.sizeUsd / (o.sizeUsd + half));
  const flR = obs.map((o) => (o.refUsd > 0 ? o.refUsd / (o.refUsd + half) : 0));
  const th = new Array(P).fill(0);
  th[P - 1] = Math.log(5e-5);
  const m1 = new Array(P).fill(0);
  const m2 = new Array(P).fill(0);
  const g = new Array(P).fill(0);
  const lr = 0.03;
  const useSlope = opts.sizeSlope !== "none";
  const useV = opts.sizeSlope === "features";
  let loss = 0;
  const clampY = (y: number) => Math.max(range[0], Math.min(range[1], y));
  for (let it = 0; it <= iters; it++) {
    g.fill(0);
    loss = 0;
    for (let i = 0; i < obs.length; i++) {
      const o = obs[i];
      const z = Z[i];
      let base = th[0];
      let betaRaw = th[1];
      for (let j = 0; j < p; j++) {
        base += th[2 + j] * z[j];
        betaRaw += th[2 + p + j] * z[j];
      }
      const beta = Math.max(bLo, Math.min(bHi, betaRaw));
      const betaFree = beta === betaRaw ? 1 : 0;
      const ysRaw = base + beta * lS[i];
      const yrRaw = base + beta * lR[i];
      const ys = clampY(ysRaw);
      const yr = clampY(yrRaw);
      const { a, b } = o.curve;
      const uS = a * Math.exp(b * (lS[i] + L0 - ys));
      const uR = o.refUsd > 0 ? a * Math.exp(b * (lR[i] + L0 - yr)) : 0;
      const i0S = uS / (1 + uS);
      const i0R = uR / (1 + uR);
      // Floor: I = I0 + (1 - I0) phi fl(S)
      const phi = opts.floor ? Math.exp(th[P - 1]) : 0;
      const fS = phi * flS[i];
      const fR = phi * flR[i];
      const iS = i0S + (1 - i0S) * fS;
      const iR = i0R + (1 - i0R) * fR;
      const m = relImpactPct(iS, iR);
      // d I / d y = (1 - fl) (-b u / (1 + u)^2) (0 where y is clamped)
      const dS = ys === ysRaw ? ((1 - fS) * (-b * uS)) / (1 + uS) ** 2 : 0;
      const dR = yr === yrRaw ? ((1 - fR) * (-b * uR)) / (1 + uR) ** 2 : 0;
      const gS = 100 / (1 - iR);
      const gR = -100 * ((1 - iS) / (1 - iR) ** 2);
      const dmdS = gS * dS;
      const dmdR = gR * dR;
      // d m / d ln(phi)
      const dmdPhi = gS * (1 - i0S) * fS + gR * (1 - i0R) * fR;
      const mc = Math.max(m, 0);
      const r = yM[i] - ln(mc + eps);
      const w = o.weight / W;
      loss += w * (Math.abs(r) <= delta ? 0.5 * r * r : delta * (Math.abs(r) - 0.5 * delta));
      const psi = Math.max(-delta, Math.min(delta, r));
      const k = m > 0 ? -(w * psi) / (mc + eps) : 0;
      const dBase = k * (dmdS + dmdR);
      const dBeta = k * (dmdS * lS[i] + dmdR * lR[i]) * betaFree;
      g[0] += dBase;
      if (useSlope) g[1] += dBeta;
      if (opts.floor) g[P - 1] += k * dmdPhi;
      for (let j = 0; j < p; j++) {
        g[2 + j] += dBase * z[j];
        if (useV) g[2 + p + j] += dBeta * z[j];
      }
    }
    for (let j = 0; j < p; j++) {
      loss += opts.lambda * (th[2 + j] ** 2 + th[2 + p + j] ** 2);
      g[2 + j] += 2 * opts.lambda * th[2 + j];
      g[2 + p + j] += 2 * opts.lambda * th[2 + p + j];
    }
    if (it === iters) break;
    const t = it + 1;
    for (let q = 0; q < P; q++) {
      m1[q] = 0.9 * m1[q] + 0.1 * g[q];
      m2[q] = 0.999 * m2[q] + 0.001 * g[q] * g[q];
      th[q] -= (lr * (m1[q] / (1 - 0.9 ** t))) / (Math.sqrt(m2[q] / (1 - 0.999 ** t)) + 1e-8);
    }
    if (!useSlope) th[1] = 0;
    if (!useV) for (let j = 0; j < p; j++) th[2 + p + j] = 0;
    th[P - 1] = Math.max(Math.log(1e-7), Math.min(Math.log(0.01), th[P - 1]));
  }
  return {
    features: opts.features,
    mean,
    sd,
    coef: th.slice(2, 2 + p),
    intercept: th[0],
    sizeSlope: th[1],
    slopeCoef: th.slice(2 + p, 2 + 2 * p),
    ...(opts.floor ? { floorPct: Math.exp(th[P - 1]) * 100, floorHalfUsd: half } : {}),
    sizeCenter: L0,
    slopeRange: [bLo, bHi],
    zMax,
    loss,
  };
}
