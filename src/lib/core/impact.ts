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
  if (d === "pump.fun" || d === "pump-fun" || d === "boop-fun" || d === "boop.fun" || d.includes("launchlab") || d === "dynamic bonding curve" || d === "meteora-dbc" || d === "letsbonk-fun" || d === "moonshot" || d === "moonit")
    return "bonding";
  if (d.includes("clmm") || d === "whirlpool" || d === "orca" || d.includes("pancakeswap") || d === "byreal") return "clmm";
  if (d.includes("dlmm") || d === "meteora dlmm") return "dlmm";
  if (d.includes("damm") || d === "meteora") return "damm";
  if (d === "raydium" || d === "raydium cp" || d === "pump.fun amm" || d === "pumpswap" || d === "raydium-cpmm" || d === "fluxbeam") return "cpmm";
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
  "meteora-dlmm-pro": "Meteora DLMM Pro",
  "pancakeswap-v3-solana": "PancakeSwap",
  byreal: "Byreal",
  fluxbeam: "FluxBeam",
  "saros-dlmm": "Saros DLMM",
  "raydium-launchlab": "Raydium Launchlab",
  "meteora-dbc": "Dynamic Bonding Curve",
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
  /** CoinGecko 24h volume of the pool at sampling (turnover term). */
  volume24hUsd?: number;
  /** Token price (USD) CoinGecko reported for the pool at sampling (pump.fun curve model). */
  tokenPriceUsd?: number;
  /** Benchmark run (1, 2, ...). */
  run?: number;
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
  oofMedAbsLog?: { power: number; cp: number; turnover?: number };
  /**
   * Turnover term (power curves only, kept when it lowered the out-of-fold error): u = a * s^b * exp(c) * T^gamma, with
   * T = 24h volume / TVL clamped to [0.01, 100]. Concentrated pools that trade more per dollar of TVL are deeper per dollar.
   */
  turnover?: { gamma: number; c: number; tMin?: number; tMax?: number };
  buy: PowerLaw;
  sell: PowerLaw;
  /** Default fee for the family, % (median of the train pools' $1 round-trip fee estimates). */
  feePct: number;
  /**
   * 5% and 95% quantiles of out-of-fold log((meas + eps) / (pred + eps)), impact and all-in; byShare overrides them per
   * trade-size bucket (size / TVL) when the bucket had enough out-of-fold residuals.
   */
  band: {
    impact: [number, number];
    allIn: [number, number];
    byShare?: Partial<Record<ShareKey, { impact: [number, number]; allIn: [number, number]; allInMeasuredFee?: [number, number]; n: number; pooled?: "family" | "global" }>>;
    /** Calibration residuals behind the family-level quantiles (split conformal). */
    n?: number;
    /** All-in band when the fee is measured on the pool (split conformal on residuals with each pool's own fee). */
    allInMeasuredFee?: [number, number];
  };
  /**
   * Band of the pool-anchored prediction (impact only; the curve is scaled through one quote on the pool, see
   * anchoredImpactPct), log-ratio quantiles by split conformal on calibration pools. Absent: no anchored band was fitted.
   */
  anchoredBand?: { impact: [number, number]; n: number };
  /** Spread of the train pools' measured taker fees, % (p10, p90): the fee part of the all-in band when the fee is a default. */
  feeRangePct?: [number, number];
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
  /** How the bands were set: "oof" (out-of-fold residuals, first calibration) or "split-conformal" (calibration pools). */
  bandMethod?: "oof" | "split-conformal";
  /** pump.fun bonding curve (exact virtual-reserve constant product, see pumpCurveImpact). */
  pumpCurve?: PumpCurveParams;
}

/**
 * pump.fun bonding curve: x * y = k on VIRTUAL reserves. The token side's virtual reserve is the real (unsold) token reserve
 * plus a fixed virtual offset (protocol constants: 1,073,000,000 virtual tokens at launch minus 793,100,000 sold on the
 * curve = 279,900,000), and the SOL side is price * virtual tokens. CoinGecko's reserve_in_usd for a pump.fun curve is
 * (approximately) the real token reserve valued at the price, so:
 *   virtual quote depth (USD) = reserveUsd + extraVirtualTokens * tokenPriceUsd
 *   buy impact               = X' / (depth + X'),  X' = X (1 - fee)
 * A buy that would take more than the real token reserve cannot fill (the curve completes): impact 100%.
 */
export interface PumpCurveParams {
  extraVirtualTokens: number;
  feePct: number;
  /** Split-conformal log-ratio band of the curve's impact (calibration pools), when fitted. */
  band?: { impact: [number, number]; n: number };
  /** p10-p90 of the fit pools' measured one-way fees on the curve, % (the all-in band's fee part). */
  feeRangePct?: [number, number];
  /** Validation on the benchmark (all pump.fun pools quoted; nothing is fitted). */
  validated?: { pools: number; points: number; medAbsLogRatio: number; within2x: number };
}

export const PUMP_CURVE_DEFAULT: PumpCurveParams = { extraVirtualTokens: 279_900_000, feePct: 1.25 };

/**
 * Impact (%) on a pump.fun bonding curve; NaN without a token price. Buys that would take more than the real token reserve
 * return 100. Sells use the same virtual depth (x * y = k is symmetric at the mid); they were not validated (Jupiter's
 * lite-api quoted no sells on the curves).
 */
export function pumpCurveImpact(sizeUsd: number, reserveUsd: number, tokenPriceUsd: number, p: PumpCurveParams = PUMP_CURVE_DEFAULT, side: "buy" | "sell" = "buy"): number {
  if (!(sizeUsd > 0)) return 0;
  if (!(tokenPriceUsd > 0) || !(reserveUsd >= 0)) return NaN;
  const depth = reserveUsd + p.extraVirtualTokens * tokenPriceUsd;
  const xin = sizeUsd * (1 - p.feePct / 100);
  // Tokens out at mid value = xin * depth / (depth + xin); the real token reserve is worth reserveUsd at mid.
  if (side === "buy" && (xin * depth) / (depth + xin) > reserveUsd) return 100;
  return (xin / (depth + xin)) * 100;
}

/**
 * Impact (%) from a curve scaled through one quote on the pool (anchor: size S0 had impact I0), keeping the exponent b:
 * u = u0 (S / S0)^b, impact = u / (1 + u). Monotone in S, < 100%. NaN when the anchor carries no usable impact.
 */
export function anchoredImpactPct(sizeUsd: number, anchor: { sizeUsd: number; impactPct: number }, b: number): number {
  if (!(sizeUsd > 0)) return 0;
  const i0 = anchor.impactPct / 100;
  if (!(anchor.sizeUsd > 0) || !(i0 > 0) || !(i0 < 1) || !(b > 0)) return NaN;
  const u = (i0 / (1 - i0)) * (sizeUsd / anchor.sizeUsd) ** b;
  return Number.isFinite(u) ? (u / (1 + u)) * 100 : 100;
}

/** Anchors below this impact (%) are noise-level (quote rounding, a moving pool): the family curve is used instead. */
export const MIN_ANCHOR_IMPACT_PCT = 0.02;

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
  /** Which depth model produced the impact. */
  depthModel: "family-curve" | "pool-anchored" | "pump-curve";
  /** Whether the fee was measured on the pool (else the DEX / family default). */
  feeMeasured: boolean;
}

/**
 * Trade size as a share of TVL: < 0.1%, 0.1-1%, 1-10%, >= 10%. "ge1pct" (>= 1%) is the bucket of the first calibration
 * (jupiter-2026-12-07); a band stored under it serves both of the newer upper buckets.
 */
export type ShareKey = "lt0.1pct" | "0.1to1pct" | "1to10pct" | "ge10pct" | "ge1pct";
export const SHARE_KEYS: readonly ShareKey[] = ["lt0.1pct", "0.1to1pct", "1to10pct", "ge10pct"];
export function shareKey(s: number): ShareKey {
  return s < 0.001 ? "lt0.1pct" : s < 0.01 ? "0.1to1pct" : s < 0.1 ? "1to10pct" : "ge10pct";
}
type BandQ = { impact: [number, number]; allIn: [number, number]; allInMeasuredFee?: [number, number] };
/** The band for a trade-size bucket: the bucket's own, the legacy ">= 1%" one, else the family band. */
export function bandFor(band: FamilyParams["band"], key: ShareKey): BandQ {
  const legacy = key === "1to10pct" || key === "ge10pct" ? band.byShare?.ge1pct : undefined;
  return band.byShare?.[key] ?? legacy ?? band;
}
const MIN_BAND_POINTS = 25;

const DEFAULT_EPS = 0.02;
const HUBER_DELTA = 0.5;
/**
 * Pools whose $1 round trip implies a one-way fee above this (%), e.g. Token-2022 transfer fees or fee-scheduler traps,
 * are left out of the depth and fee fits (they stay in the evaluation). The live Jupiter quote catches them; the model cannot.
 */
export const PATHOLOGICAL_FEE_PCT = 10;

/** Turnover T = 24h volume / TVL, clamped to [0.01, 100]; NaN when unknown. */
export function turnoverOf(volume24hUsd: number | undefined, reserveUsd: number): number {
  if (!(reserveUsd > 0) || volume24hUsd === undefined || !Number.isFinite(volume24hUsd) || volume24hUsd < 0) return NaN;
  return Math.min(100, Math.max(0.01, volume24hUsd / reserveUsd));
}

/** The power law with the turnover term folded into a (unchanged without a term or a volume). */
export function withTurnover(pl: PowerLaw, t: FamilyParams["turnover"], volume24hUsd: number | undefined, reserveUsd: number): PowerLaw {
  let T = turnoverOf(volume24hUsd, reserveUsd);
  if (!t || !Number.isFinite(T)) return pl;
  // No extrapolation beyond the turnover range the term was fitted on (p5-p95 of the fit pools).
  T = Math.min(t.tMax ?? Infinity, Math.max(t.tMin ?? 0, T));
  return { a: pl.a * Math.exp(t.c) * T ** t.gamma, b: pl.b };
}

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
 * - feePct: a fee measured on the pool (e.g. a $1 round trip on Jupiter); the all-in band then only carries the impact
 *   uncertainty. Without it, the DEX / family default and a band that includes the spread of fees.
 * - anchor: one quote on the pool itself (size and impact beyond a $1 quote); the family curve is scaled through it.
 * - tokenPriceUsd: for pump.fun bonding curves (cgDex "pump-fun"), the exact virtual-reserve curve (buys).
 */
export function calibratedCost(
  sizeUsd: number,
  reserveUsd: number,
  cgDex: string,
  cal: ImpactCalibration,
  opts: {
    side?: "buy" | "sell";
    feePct?: number;
    family?: DexFamily;
    anchor?: { sizeUsd: number; impactPct: number };
    tokenPriceUsd?: number;
    /** 24h volume of the pool (USD): the family's turnover term, when it has one. */
    volume24hUsd?: number;
  } = {},
): CalibratedCost {
  const family = opts.family ?? dexFamilyFromCoinGecko(cgDex);
  const { p, familyFit } = familyParams(cal, family);
  const feeMeasured = opts.feePct !== undefined && Number.isFinite(opts.feePct);
  const X = Math.max(0, sizeUsd);
  const s = reserveUsd > 0 ? X / reserveUsd : X > 0 ? Infinity : 0;
  const curve = opts.side === "sell" ? p.sell : p.buy;
  let depthModel: CalibratedCost["depthModel"] = "family-curve";
  let imp = powerLawImpact(s, withTurnover(curve, p.turnover, opts.volume24hUsd, reserveUsd)) * 100;
  const band = bandFor(p.band, shareKey(s));
  let impactBand: [number, number] | null = null;
  const pump = cal.pumpCurve && cgDex === "pump-fun" && opts.tokenPriceUsd! > 0 && !opts.anchor;
  if (pump) {
    imp = pumpCurveImpact(X, reserveUsd, opts.tokenPriceUsd!, cal.pumpCurve, opts.side ?? "buy");
    depthModel = "pump-curve";
    if (cal.pumpCurve!.band && X > 0) impactBand = bandAround(imp, cal.pumpCurve!.band.impact, cal.epsPct);
  } else if (opts.anchor && opts.anchor.impactPct >= MIN_ANCHOR_IMPACT_PCT && p.anchoredBand) {
    const a = anchoredImpactPct(X, opts.anchor, curve.b);
    if (Number.isFinite(a)) {
      imp = a;
      depthModel = "pool-anchored";
      impactBand = X > 0 ? bandAround(imp, p.anchoredBand.impact, cal.epsPct) : [0, 0];
    }
  }
  const feePct = feeMeasured ? opts.feePct! : pump ? cal.pumpCurve!.feePct : calibratedFeePct(cal, cgDex);
  const all = X > 0 ? (1 - (1 - feePct / 100) * (1 - imp / 100)) * 100 : 0;
  const ib = X > 0 ? (impactBand ?? bandAround(imp, band.impact, cal.epsPct)) : ([0, 0] as [number, number]);
  // With a known fee (measured, or the pump.fun protocol fee) the all-in band is the impact band plus that fee; with a default
  // fee, or the fitted family curve whose band was calibrated on all-in residuals, the all-in band.
  const allInOf = (i: number) => (1 - (1 - feePct / 100) * (1 - i / 100)) * 100;
  let sb: [number, number];
  if (X <= 0) sb = [0, 0];
  else if (feeMeasured && depthModel === "family-curve" && band.allInMeasuredFee) sb = bandAround(all, band.allInMeasuredFee, cal.epsPct);
  else if (feeMeasured || pump || depthModel === "pool-anchored") {
    // Fee spread: none for a measured fee; else the family's measured spread (pump.fun: its protocol fee, measured 1.24-1.29%
    // with the tiny trade's own impact).
    const fb = feeMeasured ? [feePct, feePct] : pump ? (cal.pumpCurve!.feeRangePct ?? [feePct, feePct]) : (p.feeRangePct ?? [feePct, feePct]);
    sb = [Math.min(all, allInOf(ib[0]) - (feePct - Math.min(feePct, fb[0]))), Math.max(all, Math.min(100, allInOf(ib[1]) + Math.max(0, fb[1] - feePct)))];
    sb = [Math.max(0, sb[0]), sb[1]];
  } else sb = bandAround(all, band.allIn, cal.epsPct);
  return {
    sizeUsd: X,
    family,
    familyFit,
    feePct,
    impactPct: imp,
    slippagePct: all,
    impactBandPct: ib,
    slippageBandPct: sb,
    bandLevel: cal.bandLevel,
    depthModel,
    feeMeasured,
  };
}

/**
 * Round trip with the calibrated model: buy sizeUsd now, sell the tokens later at the same mid (the backtest's entry / exit
 * structure; not an immediate re-sell into the moved pool, see cost.roundTripCost). Sell size = sizeUsd * (1 - buy cost).
 */
export function calibratedRoundTripCost(
  sizeUsd: number,
  reserveUsd: number,
  cgDex: string,
  cal: ImpactCalibration,
  opts: { feePct?: number; family?: DexFamily; tokenPriceUsd?: number; volume24hUsd?: number } = {},
): { buy: CalibratedCost; sell: CalibratedCost; roundTripCostPct: number } {
  const buy = calibratedCost(sizeUsd, reserveUsd, cgDex, cal, { ...opts, side: "buy" });
  const sell = calibratedCost(sizeUsd * (1 - buy.slippagePct / 100), reserveUsd, cgDex, cal, { ...opts, side: "sell" });
  return { buy, sell, roundTripCostPct: sizeUsd > 0 ? (1 - (1 - buy.slippagePct / 100) * (1 - sell.slippagePct / 100)) * 100 : 0 };
}

/** Largest size (USD) with calibrated buy impact <= maxImpactPct: s = (u/a)^(1/b), u = m/(1-m). */
export function calibratedMaxSizeForImpact(reserveUsd: number, maxImpactPct: number, cgDex: string, cal: ImpactCalibration, volume24hUsd?: number): number {
  const m = maxImpactPct / 100;
  if (!(m > 0) || !(reserveUsd > 0)) return 0;
  if (m >= 1) return Number.POSITIVE_INFINITY;
  const { p } = familyParams(cal, dexFamilyFromCoinGecko(cgDex));
  const buy = withTurnover(p.buy, p.turnover, volume24hUsd, reserveUsd);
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
  /**
   * Calibration points (pools disjoint from `points`, never test pools): when given, the bands are split-conformal
   * quantiles of the fitted model's residuals on them, per family x trade-size bucket, pooled to the family and then to all
   * families when a cell has fewer than `minCell` residuals. Without them: out-of-fold residuals (the first calibration).
   */
  calPoints?: BenchPoint[];
  /** Minimum residuals per conformal cell (default 30). */
  minCell?: number;
  /** Minimum distinct pools per conformal cell (default 8). */
  minCellPools?: number;
  /** false: never fit the turnover term (default: fitted where it lowers the out-of-fold error). */
  turnover?: boolean;
  /** pump.fun bonding-curve constants (validated and given a conformal band here; nothing is fitted). */
  pumpCurve?: PumpCurveParams;
}

/**
 * Split-conformal two-sided interval for residuals r at level 1 - alpha (equal tails): the floor((n+1) alpha/2)-th and
 * ceil((n+1)(1 - alpha/2))-th order statistics (clamped to the sample when n is small).
 */
export function conformalQuantiles(r: number[], alpha = 0.1): [number, number] {
  const v = r.filter(Number.isFinite).sort((a, b) => a - b);
  const n = v.length;
  if (!n) return [NaN, NaN];
  const kLo = Math.max(1, Math.floor((n + 1) * (alpha / 2)));
  const kHi = Math.min(n, Math.ceil((n + 1) * (1 - alpha / 2)));
  return [v[kLo - 1], v[kHi - 1]];
}

/** Anchor for the pool-anchored model: the pool's buy quote closest to 1% of TVL (log distance) with a usable impact. */
export function pickAnchor<T extends { sizeUsd: number; reserveUsd: number; impactPct: number }>(buys: T[]): T | undefined {
  return buys
    .filter((p) => p.impactPct >= MIN_ANCHOR_IMPACT_PCT && p.impactPct < 99)
    .sort((x, y) => Math.abs(Math.log(x.sizeUsd / x.reserveUsd / 0.01)) - Math.abs(Math.log(y.sizeUsd / y.reserveUsd / 0.01)))[0];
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
  const imp = powerLawImpact(p.sizeUsd / p.reserveUsd, withTurnover(p.side === "sell" ? fp.sell : fp.buy, fp.turnover, p.volume24hUsd, p.reserveUsd)) * 100;
  return { imp, all: (1 - (1 - feePct / 100) * (1 - imp / 100)) * 100 };
}

/**
 * Turnover term for a fitted power curve: per pool, the median log offset of measured u = i/(1-i) from the curve (points
 * with impact in [0.02%, 90%]); then least squares of the offsets on log T (gamma clamped to [-1, 0.5]).
 */
export function fitTurnoverTerm(points: BenchPoint[], fp: Omit<FamilyParams, "band">): FamilyParams["turnover"] | undefined {
  const xs: number[] = [];
  const ys: number[] = [];
  const byPool = new Map<string, BenchPoint[]>();
  for (const p of points) if (p.route === "direct") byPool.set(p.pool, [...(byPool.get(p.pool) ?? []), p]);
  for (const pts of byPool.values()) {
    const T = turnoverOf(pts[0].volume24hUsd, pts[0].reserveUsd);
    if (!Number.isFinite(T)) continue;
    const off = pts
      .filter((p) => p.impactPct >= 0.02 && p.impactPct < 90)
      .map((p) => {
        const pl = p.side === "sell" ? fp.sell : fp.buy;
        const u = (p.impactPct / 100) / (1 - p.impactPct / 100);
        return Math.log(u) - Math.log(pl.a * (p.sizeUsd / p.reserveUsd) ** pl.b);
      });
    if (!off.length) continue;
    xs.push(Math.log(T));
    ys.push(median(off));
  }
  if (xs.length < 5) return undefined;
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < xs.length; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
  }
  if (!(sxx > 0)) return undefined;
  const gamma = Math.min(0.5, Math.max(-1, sxy / sxx));
  const T = xs.map(Math.exp);
  return { gamma: Number(gamma.toFixed(4)), c: Number((my - gamma * mx).toFixed(4)), tMin: Number(quantile(T, 0.05).toPrecision(4)), tMax: Number(quantile(T, 0.95).toPrecision(4)) };
}

/** Fit the calibrated model on (train) benchmark points. Bands from out-of-fold residuals by pool. */
export function fitImpactModel(points: BenchPoint[], o: FitOptions): ImpactCalibration {
  const eps = o.eps ?? DEFAULT_EPS;
  const minPools = o.minPools ?? 5;
  const K = o.folds ?? 5;
  // Buy-only pools (no sell route: bonding curves) have no mid, so no all-in cost and no fee estimate: impact only.
  const direct = points.filter((p) => p.route === "direct" && Number.isFinite(p.impactPct) && p.reserveUsd > 0 && !(p.feeEstPct > PATHOLOGICAL_FEE_PCT));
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
        res.push({ k: shareKey(p.sizeUsd / p.reserveUsd), i: logr(pr.imp, p.impactPct, eps), a: Number.isFinite(p.allInPct) ? logr(pr.all, p.allInPct, eps) : NaN });
      }
    }
    const r4 = (x: number) => Number(x.toFixed(4));
    const q = (rs: typeof res) => ({
      impact: [r4(quantile(rs.map((r) => r.i), 0.05)), r4(quantile(rs.map((r) => r.i), 0.95))] as [number, number],
      allIn: [r4(quantile(rs.map((r) => r.a), 0.05)), r4(quantile(rs.map((r) => r.a), 0.95))] as [number, number],
    });
    const byShare: NonNullable<FamilyParams["band"]["byShare"]> = {};
    for (const key of SHARE_KEYS) {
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
  // Out-of-fold error of the power curve with the turnover term (fitted inside each fold).
  const oofTurnover = (subset: BenchPoint[]) => {
    const r: number[] = [];
    for (let k = 0; k < K; k++) {
      const tr = subset.filter((p) => poolFold(p.pool, K) !== k);
      const te = subset.filter((p) => poolFold(p.pool, K) === k);
      if (!te.length || new Set(tr.map((p) => p.pool)).size < 3) continue;
      const fp = fitFamily(tr, eps, "power");
      const t = fitTurnoverTerm(tr, fp);
      for (const p of te) r.push(Math.abs(logr(predictPoint(p, { ...fp, turnover: t }, fp.feePct).imp, p.impactPct, eps)));
    }
    return Number(median(r).toFixed(4));
  };
  const fitWithChoice = (sub: BenchPoint[]): FamilyParams => {
    const scores: NonNullable<FamilyParams["oofMedAbsLog"]> = { power: oof(sub, "power"), cp: oof(sub, "cp") };
    const curve: "power" | "cp" = scores.cp <= scores.power ? "cp" : "power";
    const fp = fitFamily(sub, eps, curve);
    if (curve === "power" && o.turnover !== false) {
      scores.turnover = oofTurnover(sub);
      // Keep the term only when it lowers the out-of-fold error by at least 5%.
      const t = scores.turnover < 0.95 * scores.power ? fitTurnoverTerm(sub, fp) : undefined;
      if (t) fp.turnover = t;
    }
    return { ...fp, oofMedAbsLog: scores, band: bandFor(sub, (tr) => fitFamily(tr, eps, curve)) };
  };
  const families: Partial<Record<DexFamily, FamilyParams>> = {};
  for (const fam of DEX_FAMILIES) {
    const sub = direct.filter((p) => p.family === fam);
    if (new Set(sub.map((p) => p.pool)).size < minPools) continue;
    families[fam] = fitWithChoice(sub);
  }
  const g = fitWithChoice(direct);
  const global: FamilyParams = o.globalFeePct !== undefined ? { ...g, feePct: o.globalFeePct } : g;
  // Fee spread per family (train pools' measured fees, p10-p90): the fee part of an anchored prediction's all-in band.
  for (const [fam, fp] of Object.entries(families) as Array<[DexFamily, FamilyParams]>) {
    const fees = new Map<string, number>();
    for (const p of direct) if (p.family === fam && Number.isFinite(p.feeEstPct)) fees.set(p.pool, p.feeEstPct);
    const v = [...fees.values()];
    if (v.length >= 3) fp.feeRangePct = [Number(quantile(v, 0.1).toFixed(4)), Number(quantile(v, 0.9).toFixed(4))];
  }
  const cal: ImpactCalibration = {
    version: `jupiter-${o.fittedOn}`,
    fittedOn: o.fittedOn,
    epsPct: eps,
    bandLevel: 0.9,
    trainPools: o.trainPools,
    families,
    global,
    feeByDex,
    bandMethod: o.calPoints ? "split-conformal" : "oof",
    ...(o.pumpCurve ? { pumpCurve: { ...o.pumpCurve } } : {}),
  };
  if (cal.pumpCurve) {
    const fees = new Map<string, number>();
    for (const p of direct) if (p.dex === "pump-fun" && Number.isFinite(p.feeEstPct)) fees.set(p.pool, p.feeEstPct);
    const v = [...fees.values()];
    if (v.length >= 3) cal.pumpCurve.feeRangePct = [Number(quantile(v, 0.1).toFixed(4)), Number(quantile(v, 0.9).toFixed(4))];
  }
  if (o.calPoints) conformalize(cal, o.calPoints, o.minCell ?? 30, o.minCellPools ?? 8, [...points, ...o.calPoints]);
  return cal;
}

/**
 * Replace the bands of `cal` (in place) by split-conformal quantiles of its residuals on calibration points: per family x
 * trade-size bucket, pooled to the family and then to all families below `minCell` residuals. Also sets the anchored band
 * (the curve scaled through each calibration pool's anchor quote, predicting the pool's other buys) and the pump.fun band.
 */
export function conformalize(cal: ImpactCalibration, calPoints: BenchPoint[], minCell = 30, minPools = 8, pumpPoints?: BenchPoint[]): void {
  const eps = cal.epsPct;
  const ok = (p: BenchPoint) => p.route === "direct" && Number.isFinite(p.impactPct) && p.reserveUsd > 0 && !(p.feeEstPct > PATHOLOGICAL_FEE_PCT);
  const direct = calPoints.filter(ok);
  const usesPump = (p: BenchPoint) => !!cal.pumpCurve && p.dex === "pump-fun" && p.tokenPriceUsd! > 0;
  type R = { fam: DexFamily; pool: string; k: ShareKey; i: number; a: number; m: number };
  const res: R[] = [];
  for (const p of direct) {
    if (usesPump(p)) continue;
    const o = { side: p.side, family: p.family, tokenPriceUsd: p.tokenPriceUsd, volume24hUsd: p.volume24hUsd };
    const c = calibratedCost(p.sizeUsd, p.reserveUsd, p.dex, cal, o);
    const hasAll = Number.isFinite(p.allInPct);
    const cm = hasAll && Number.isFinite(p.feeEstPct) ? calibratedCost(p.sizeUsd, p.reserveUsd, p.dex, cal, { ...o, feePct: p.feeEstPct }) : null;
    const fam = cal.families[p.family] ? p.family : ("other" as DexFamily);
    res.push({
      fam,
      pool: p.pool,
      k: shareKey(p.sizeUsd / p.reserveUsd),
      i: logr(c.impactPct, p.impactPct, eps),
      a: hasAll ? logr(c.slippagePct, p.allInPct, eps) : NaN,
      m: cm ? logr(cm.slippagePct, p.allInPct, eps) : NaN,
    });
  }
  const r4 = (x: number) => Number(x.toFixed(4));
  const q = (rs: R[]) => {
    const i = conformalQuantiles(rs.map((r) => r.i));
    const a = conformalQuantiles(rs.map((r) => r.a));
    const m = conformalQuantiles(rs.map((r) => r.m));
    return { impact: [r4(i[0]), r4(i[1])] as [number, number], allIn: [r4(a[0]), r4(a[1])] as [number, number], allInMeasuredFee: [r4(m[0]), r4(m[1])] as [number, number] };
  };
  // A cell needs >= minCell residuals (all-in ones included) from >= minPools pools: points of one pool are not independent.
  const enough = (rs: R[]) => rs.length >= minCell && rs.filter((r) => Number.isFinite(r.a)).length >= minCell && new Set(rs.map((r) => r.pool)).size >= minPools;
  const globalQ = q(res);
  const globalByShare: NonNullable<FamilyParams["band"]["byShare"]> = {};
  for (const k of SHARE_KEYS) {
    const rs = res.filter((r) => r.k === k);
    globalByShare[k] = enough(rs) ? { ...q(rs), n: rs.length } : { ...globalQ, n: res.length, pooled: "global" };
  }
  cal.global.band = { ...globalQ, byShare: globalByShare, n: res.length };
  for (const [fam, fp] of Object.entries(cal.families) as Array<[DexFamily, FamilyParams]>) {
    const rf = res.filter((r) => r.fam === fam);
    const famQ = enough(rf) ? q(rf) : globalQ;
    const byShare: NonNullable<FamilyParams["band"]["byShare"]> = {};
    for (const k of SHARE_KEYS) {
      const rs = rf.filter((r) => r.k === k);
      byShare[k] = enough(rs) ? { ...q(rs), n: rs.length } : enough(rf) ? { ...famQ, n: rf.length, pooled: "family" } : { ...globalByShare[k]!, pooled: "global" };
    }
    fp.band = { ...famQ, byShare, n: rf.length };
  }
  // pump.fun curve: nothing is fitted, so every train pool (fit and calibration) is calibration data for its band.
  const pumpRes: number[] = [];
  for (const p of (pumpPoints ?? calPoints).filter(ok)) {
    if (!usesPump(p)) continue;
    const c = calibratedCost(p.sizeUsd, p.reserveUsd, p.dex, cal, { side: p.side, family: p.family, tokenPriceUsd: p.tokenPriceUsd });
    pumpRes.push(logr(c.impactPct, p.impactPct, eps));
  }
  // Anchored band: per calibration pool, anchor = its buy closest to 1% of TVL; residuals on its other buys.
  const anchRes = new Map<DexFamily, number[]>();
  const byPool = new Map<string, BenchPoint[]>();
  for (const p of direct) if (p.side === "buy" && !usesPump(p)) byPool.set(p.pool, [...(byPool.get(p.pool) ?? []), p]);
  for (const buys of byPool.values()) {
    const a = pickAnchor(buys);
    if (!a) continue;
    const fam = cal.families[a.family] ? a.family : ("other" as DexFamily);
    const { p: fp } = familyParams(cal, fam);
    for (const p of buys) {
      if (p === a) continue;
      const pred = anchoredImpactPct(p.sizeUsd, a, fp.buy.b);
      if (Number.isFinite(pred)) anchRes.set(fam, [...(anchRes.get(fam) ?? []), logr(pred, p.impactPct, eps)]);
    }
  }
  const allAnch = [...anchRes.values()].flat();
  const qa = (r: number[]) => {
    const x = conformalQuantiles(r);
    return [r4(x[0]), r4(x[1])] as [number, number];
  };
  if (allAnch.length >= minCell) {
    cal.global.anchoredBand = { impact: qa(allAnch), n: allAnch.length };
    for (const [fam, fp] of Object.entries(cal.families) as Array<[DexFamily, FamilyParams]>) {
      const r = anchRes.get(fam) ?? [];
      fp.anchoredBand = r.length >= minCell ? { impact: qa(r), n: r.length } : { ...cal.global.anchoredBand };
    }
  }
  if (cal.pumpCurve && pumpRes.length >= 10) cal.pumpCurve.band = { impact: qa(pumpRes), n: pumpRes.length };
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
  return sizeUsd < 50 ? "$10" : sizeUsd < 500 ? "$100" : sizeUsd < 5_000 ? "$1k" : sizeUsd < 50_000 ? "$10k" : sizeUsd < 500_000 ? "$100k" : "$1M";
}
/** Trade size as a share of TVL, bucketed. */
export function shareBucket(s: number): string {
  return s < 0.001 ? "size<0.1% TVL" : s < 0.01 ? "size 0.1-1% TVL" : s < 0.1 ? "size 1-10% TVL" : "size>=10% TVL";
}

/**
 * Old (constant product, fee oldFeePct) vs calibrated, on benchmark points. `oldCost` is injected so this file does not
 * depend on cost.ts (callers pass swapCost).
 */
export function evaluateImpactModel(
  points: BenchPoint[],
  cal: ImpactCalibration,
  oldCost: (sizeUsd: number, reserveUsd: number) => { priceImpactPct: number; slippagePct: number },
  /** Extra calibratedCost options per point (e.g. the pool's measured fee, an anchor quote). */
  variant: (p: BenchPoint) => { feePct?: number; anchor?: { sizeUsd: number; impactPct: number } } = () => ({}),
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
      add(`run:${p.run ?? 1}`, p);
      add(`dex:${p.dex}`, p);
      add(`family-share:${p.family}|${shareBucket(p.sizeUsd / p.reserveUsd)}`, p);
    }
    const out: EvalRow[] = [];
    for (const [g, gp0] of groups) {
      const gp = measure === "allIn" ? gp0.filter((p) => Number.isFinite(p.allInPct)) : gp0;
      if (!gp.length) continue;
      const meas = gp.map((p) => (measure === "impact" ? p.impactPct : p.allInPct));
      const o = gp.map((p) => oldCost(p.sizeUsd, p.reserveUsd));
      const n = gp.map((p) => calibratedCost(p.sizeUsd, p.reserveUsd, p.dex, cal, { side: p.side, family: p.family, tokenPriceUsd: p.tokenPriceUsd, volume24hUsd: p.volume24hUsd, ...variant(p) }));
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
