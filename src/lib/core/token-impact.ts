// Token-wide ("whole token") swap-cost model: Jupiter splits an order across every venue that trades the token, so the
// cost of a size S is not the cost on the deepest pool alone. Pure and deterministic.
//
// Each venue (a CoinGecko pool that trades the token) gets the calibrated single-pool model of its DEX family
// (impact.ts: u = a (x / (k R))^b, impact = u / (1 + u), turnover term included) and a fee f. Routing through the venue
// from the input asset may need a hop (the venue quotes USDC while the trade pays SOL): a flat hop cost h (see
// TOKEN_IMPACT_DEFAULTS). Putting x USD into venue i loses
//
//   loss_i(x) = x * (1 - g_i (1 - I_i(x))),    g_i = (1 - f_i)(1 - h_i)
//
// and the split minimizes sum_i loss_i(x_i) subject to sum_i x_i = S (water-filling on the marginal cost
// m_i(x) = 1 - g_i D(u),  D(u) = (1 + (1 - b) u) / (1 + u)^2: every venue used ends at the same marginal cost lambda,
// every venue not used starts above it). m_i is increasing in x for b <= 1, and for b > 1 up to u* = (1 + b) / (b - 1),
// where m_i already exceeds 100% (D(u*) < 0), so each lambda < 1 has a unique allocation and water-filling is the exact
// optimum while it can place S at lambda < 1. Beyond that (every venue b > 1 and past u0 = 1 / (b - 1), impact above ~90%)
// a venue's loss turns concave past u*: beyondCapacitySplit then enumerates the KKT candidates (at most one venue past u*)
// for the exact minimum. Either way the average cost of the optimum is non-decreasing in S (scaling the optimal split for
// a larger size down lowers every venue's average cost).
//
// k (depthMultiplier) scales every venue's reserve: Jupiter also routes through proprietary AMMs and order books that
// CoinGecko does not list (e.g. Hadron, BisonFi, Scorch, SolFi), so the observed pools understate the depth Jupiter sees.
// k is fitted on the TRAIN tokens of scripts/jupiter-token-benchmark.ts only (token-impact-calibration.ts).
//
// Impact is measured like the risk card measures Jupiter's: against the $1 cost, which is the cheapest venue's
// fee + hop (min_i 1 - g_i): impact = 1 - (1 - allIn(S)) / (1 - allIn($1)).
import { depthCheck } from "./depth-check";
import {
  calibratedFeePct,
  dexFamilyFromCoinGecko,
  familyParams,
  powerLawImpact,
  withTurnover,
  type DexFamily,
  type ImpactCalibration,
  type PowerLaw,
} from "./impact";

export const SOL_MINT_ADDR = "So11111111111111111111111111111111111111112";
export const USDC_MINT_ADDR = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT_MINT_ADDR = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const MAJORS: ReadonlySet<string> = new Set([SOL_MINT_ADDR, USDC_MINT_ADDR, USDT_MINT_ADDR]);

export const TOKEN_IMPACT_DEFAULTS = {
  /** Pools below this reserve (USD) are dust: dropped. */
  minReserveUsd: 1000,
  /**
   * Hop between majors (SOL <-> USDC / USDT) when a venue quotes a different major than the trade's input, %. A nominal flat
   * cost (an assumption: one 1 bp fee tier). Measured: Jupiter's SOL -> USDC quotes for $1 and $1k on 2026-12-07 came out
   * 0.02-0.04% BETTER than its Price API SOL price, i.e. the hop cost is below that noise; its impact is negligible up to
   * $100k (Jupiter quoted 0.003% impact for $10k SOL/USDC).
   */
  majorHopPct: 0.01,
  /**
   * Hop through a non-major quote token (e.g. a TOKEN/JUP pool for a SOL trade), %: one global default fee of the
   * calibration (an approximation, not measured: the second leg's own depth is ignored).
   */
  otherHopPct: 0.25,
  /** At most this many venues (deepest first). */
  maxVenues: 20,
  /**
   * Pools against a non-major token: "base-only" keeps them when the token is the pool's base (e.g. TOKEN/JUP) and drops pools
   * where the token is the quote of some other token (typically a launch token paired against it, whose own market is too thin
   * for a route back to SOL); "all" keeps both; "none" keeps only pools against SOL / USDC / USDT.
   */
  otherQuote: "base-only" as "all" | "base-only" | "none",
  /**
   * Venues below this share of the deepest venue's reserve are dropped (0 keeps all): CoinGecko's reserve and the default fee
   * of a small secondary pool are the least reliable inputs (out-of-range concentrated liquidity, dynamic fees).
   */
  minShareOfDeepest: 0,
} as const;

/** A pool that trades the token, as CoinGecko lists it. */
export interface TokenPoolInput {
  address: string;
  dex: string;
  reserveUsd: number;
  volume24hUsd?: number;
  baseMint: string;
  quoteMint: string;
  /** CoinGecko's fee tier of the pool, %, when it reports one. */
  feeTierPct?: number;
  /** Fully diluted value of the pool's BASE token (for the depth check; only used when the token is the base). */
  fdvUsd?: number | null;
  chg24Pct?: number | null;
  /** Activity fields for the learned-depth model (learned-depth.ts); all optional. */
  activity?: PoolActivity;
}

/** CoinGecko activity fields of one pool (token -> pools list), for the learned-depth features. */
export interface PoolActivity {
  volume1hUsd?: number | null;
  volume6hUsd?: number | null;
  buys24?: number | null;
  sells24?: number | null;
  buyers24?: number | null;
  sellers24?: number | null;
  /** Pool creation, unix seconds (0 / absent: unknown). */
  createdAt?: number | null;
  /** Market cap of the base token (CoinGecko often reports 0 or none). */
  mcapUsd?: number | null;
  chg1hPct?: number | null;
  chg6hPct?: number | null;
  /** Token prices in USD and in SOL ("native"), base and quote side. */
  basePriceUsd?: number | null;
  basePriceNative?: number | null;
  quotePriceUsd?: number | null;
  quotePriceNative?: number | null;
  /** The base / quote token has an id in CoinGecko's main (non-onchain) coin list. */
  baseListed?: boolean;
  quoteListed?: boolean;
}

export interface TokenVenue {
  address: string;
  dex: string;
  family: DexFamily;
  reserveUsd: number;
  volume24hUsd?: number;
  /** The pool's other side. */
  otherMint: string;
  feePct: number;
  /** Cost of reaching the venue from the trade's input asset, %. */
  hopPct: number;
  hop: "none" | "major" | "other";
}

export interface DroppedVenue {
  address: string;
  dex: string;
  reserveUsd: number;
  reason: string;
}

/**
 * The venues of a token for a trade paid in `inputMint`: pools that trade `tokenMint` on either side, deduplicated by address,
 * without dust (< minReserveUsd), without pools the CoinGecko depth check flags, at most maxVenues (deepest first).
 */
export function tokenVenues(
  pools: TokenPoolInput[],
  tokenMint: string,
  inputMint: string,
  cal: ImpactCalibration,
  opts: { minReserveUsd?: number; majorHopPct?: number; otherHopPct?: number; maxVenues?: number; otherQuote?: "all" | "base-only" | "none"; minShareOfDeepest?: number } = {},
): { venues: TokenVenue[]; dropped: DroppedVenue[] } {
  const minR = opts.minReserveUsd ?? TOKEN_IMPACT_DEFAULTS.minReserveUsd;
  const majorHop = opts.majorHopPct ?? TOKEN_IMPACT_DEFAULTS.majorHopPct;
  const otherHop = opts.otherHopPct ?? TOKEN_IMPACT_DEFAULTS.otherHopPct;
  const maxV = opts.maxVenues ?? TOKEN_IMPACT_DEFAULTS.maxVenues;
  const otherQuote = opts.otherQuote ?? TOKEN_IMPACT_DEFAULTS.otherQuote;
  const seen = new Set<string>();
  const venues: TokenVenue[] = [];
  const dropped: DroppedVenue[] = [];
  for (const p of pools) {
    if (!p.address || seen.has(p.address)) continue;
    seen.add(p.address);
    const isBase = p.baseMint === tokenMint;
    if (!isBase && p.quoteMint !== tokenMint) continue;
    const other = isBase ? p.quoteMint : p.baseMint;
    if (other === tokenMint) continue;
    const d = { address: p.address, dex: p.dex, reserveUsd: p.reserveUsd };
    if (!(p.reserveUsd >= minR)) {
      dropped.push({ ...d, reason: `reserve below $${minR}` });
      continue;
    }
    const dc = depthCheck({ reserveUsd: p.reserveUsd, volume24hUsd: p.volume24hUsd ?? 0, dex: p.dex, fdvUsd: isBase ? p.fdvUsd : null, chg24: p.chg24Pct });
    if (dc.suspect) {
      dropped.push({ ...d, reason: dc.reasons.join("; ") });
      continue;
    }
    const hop: TokenVenue["hop"] = other === inputMint ? "none" : MAJORS.has(other) && MAJORS.has(inputMint) ? "major" : "other";
    if (hop === "other" && (otherQuote === "none" || (otherQuote === "base-only" && !isBase))) {
      dropped.push({ ...d, reason: isBase ? "paired with a non-major token" : "the token is the quote of a non-major token" });
      continue;
    }
    const fee = p.feeTierPct !== undefined && Number.isFinite(p.feeTierPct) && p.feeTierPct >= 0 && p.feeTierPct < 10 ? p.feeTierPct : calibratedFeePct(cal, p.dex);
    venues.push({
      address: p.address,
      dex: p.dex,
      family: dexFamilyFromCoinGecko(p.dex),
      reserveUsd: p.reserveUsd,
      ...(p.volume24hUsd !== undefined ? { volume24hUsd: p.volume24hUsd } : {}),
      otherMint: other,
      feePct: fee,
      hopPct: hop === "none" ? 0 : hop === "major" ? majorHop : otherHop,
      hop,
    });
  }
  venues.sort((a, b) => b.reserveUsd - a.reserveUsd || (a.address < b.address ? -1 : 1));
  const minShare = opts.minShareOfDeepest ?? TOKEN_IMPACT_DEFAULTS.minShareOfDeepest;
  if (minShare > 0 && venues.length) {
    const cut = minShare * venues[0].reserveUsd;
    for (let i = venues.length - 1; i >= 1; i--)
      if (venues[i].reserveUsd < cut) {
        const [v] = venues.splice(i, 1);
        dropped.push({ address: v.address, dex: v.dex, reserveUsd: v.reserveUsd, reason: `below ${(minShare * 100).toFixed(0)}% of the deepest venue's reserve` });
      }
  }
  for (const v of venues.slice(maxV)) dropped.push({ address: v.address, dex: v.dex, reserveUsd: v.reserveUsd, reason: `beyond the ${maxV} deepest venues` });
  return { venues: venues.slice(0, maxV), dropped };
}

/** One venue for the split: reserve, calibrated curve (turnover folded in), fee and hop. */
export interface SplitVenue {
  id: string;
  reserveUsd: number;
  curve: PowerLaw;
  feePct: number;
  hopPct?: number;
}

export interface SplitResult {
  sizeUsd: number;
  /** Total loss / size, % (fees + hops + impact). */
  allInPct: number;
  /** Beyond the $1 cost (the cheapest venue's fee + hop), %. */
  impactPct: number;
  /** Cost of a $1 trade: the cheapest venue's fee + hop, %. */
  refCostPct: number;
  /** Per venue (same order as the input): USD routed and its own all-in cost, %. */
  alloc: Array<{ id: string; sizeUsd: number; allInPct: number }>;
}

const D = (u: number, b: number) => (1 + (1 - b) * u) / (1 + u) ** 2;

/** u in [0, uMax] with D(u, b) = target (D decreasing there); target in (0, 1]. */
function solveU(target: number, b: number): number {
  if (target >= 1) return 0;
  if (b === 1) return 1 / Math.sqrt(target) - 1; // closed form for constant product
  // Bisection in log u. Upper end: where D stops decreasing (b > 1), else a u with D below the target (b < 1).
  let hi = b > 1 ? (1 + b) / (b - 1) : 1;
  if (b < 1) while (D(hi, b) > target && hi < 1e300) hi *= 16;
  let lo = Math.log(1e-30);
  let lhi = Math.log(hi);
  for (let k = 0; k < 64; k++) {
    const mid = (lo + lhi) / 2;
    if (D(Math.exp(mid), b) > target) lo = mid;
    else lhi = mid;
  }
  return Math.exp((lo + lhi) / 2);
}

/**
 * u on the convex branch (D decreasing: u in [0, u*], u* = (1 + b) / (b - 1) for b > 1, else unbounded) with D(u, b) = T,
 * in closed form: D(u) = T is the quadratic T u^2 + (2T + b - 1) u + (T - 1) = 0 (discriminant (b - 1)^2 + 4 b T). u* when
 * T is at or below D(u*) = -(b - 1)^2 / (4 b); Infinity when T <= 0 and b <= 1 (the venue absorbs any size below 100%).
 */
function convexBranchU(T: number, b: number): number {
  if (T >= 1) return 0;
  if (b <= 1 && T <= 0) return Number.POSITIVE_INFINITY;
  const uStar = b > 1 ? (1 + b) / (b - 1) : Number.POSITIVE_INFINITY;
  const disc = (b - 1) ** 2 + 4 * b * T;
  if (disc <= 0) return uStar;
  if (T === 0) return 1 / (b - 1);
  const B = 2 * T + b - 1;
  const q = -(B + (B >= 0 ? 1 : -1) * Math.sqrt(disc)) / 2;
  const r1 = q / T;
  const r2 = (T - 1) / q;
  let u = uStar;
  if (r1 >= 0 && r1 < u) u = r1;
  if (r2 >= 0 && r2 < u) u = r2;
  return u;
}

/**
 * Cost-minimizing split when the order exceeds what the venues absorb at a marginal cost below 100% (every venue with
 * b > 1 past u0 = 1 / (b - 1), impact above ~90%). Each venue's loss is convex up to u* = (1 + b) / (b - 1) (marginal cost
 * increasing) and concave beyond it (marginal cost falling back toward 100%), so water-filling alone is not enough. Exact
 * by enumeration of the KKT candidates:
 *   - an optimum exists with at most one venue j beyond u* (two venues in their concave ranges: moving size between them
 *     is concave in the shift, so one of the ends is no worse);
 *   - given x_j, the rest is convex (venues capped at u*): water-filling at a common marginal cost lambda;
 * so the candidates are (a) every venue within u* (water-filling with lambda up to the largest marginal cost at u*),
 * (b) one venue takes the whole order, (c) venue j beyond u* at a stationary point (its marginal cost = lambda of the
 * rest; roots of the total size in u_j, found on a log grid and refined by bisection), (d) venue j takes the rest with
 * every other venue at u*. The smallest total loss wins (first in that order on ties). Deterministic.
 */
function beyondCapacitySplit(S: number, V: SplitVenue[], g: number[], depth: number[]): number[] {
  const n = V.length;
  const a = V.map((v) => v.curve.a);
  const b = V.map((v) => v.curve.b);
  const uStar = b.map((bi) => (bi > 1 ? (1 + bi) / (bi - 1) : Number.POSITIVE_INFINITY));
  const xOfU = (i: number, u: number) => depth[i] * (u / a[i]) ** (1 / b[i]);
  const uOfX = (i: number, x: number) => a[i] * (x / depth[i]) ** b[i];
  const xStar = uStar.map((u, i) => (Number.isFinite(u) ? xOfU(i, u) : Number.POSITIVE_INFINITY));
  const mStar = uStar.map((u, i) => (Number.isFinite(u) ? 1 - g[i] * D(u, b[i]) : 1));
  const lossOf = (i: number, x: number) => (x > 0 ? x * (1 - g[i] * (1 - powerLawImpact(x / depth[i], V[i].curve))) : 0);
  const totalLoss = (x: number[]) => x.reduce((acc, xi, i) => acc + lossOf(i, xi), 0);
  /** Venue i's size at marginal cost lambda within its convex range (capped at u*). */
  const alloc = (i: number, lam: number) => {
    const target = (1 - lam) / g[i];
    if (target >= 1) return 0;
    const u = convexBranchU(target, b[i]);
    return Number.isFinite(u) ? xOfU(i, u) : Number.POSITIVE_INFINITY;
  };
  /** Water-filling of R over the venues in idx, each within its convex range; null when R exceeds their capacity. */
  const waterFill = (idx: number[], R: number): number[] | null => {
    const x = new Array<number>(n).fill(0);
    if (!(R > 0) || !idx.length) return R > 0 ? null : x;
    const cap = idx.reduce((acc, i) => acc + xStar[i], 0);
    if (R > cap) return null;
    let lo = Math.min(...idx.map((i) => 1 - g[i]));
    let hi = Math.max(...idx.map((i) => mStar[i]));
    const tot = (lam: number) => idx.reduce((acc, i) => acc + alloc(i, lam), 0);
    for (let it = 0; it < 120 && hi - lo > 1e-16; it++) {
      const mid = (lo + hi) / 2;
      if (tot(mid) > R) hi = mid;
      else lo = mid;
    }
    for (const i of idx) x[i] = Math.min(alloc(i, hi), xStar[i]);
    const sum = idx.reduce((acc, i) => acc + x[i], 0);
    if (sum > 0) for (const i of idx) x[i] *= R / sum;
    return x;
  };
  const all = V.map((_, i) => i);
  const candidates: number[][] = [];
  // (a) every venue within its convex range.
  const wa = waterFill(all, S);
  if (wa) candidates.push(wa);
  for (let j = 0; j < n; j++) {
    // (b) venue j alone.
    const alone = new Array<number>(n).fill(0);
    alone[j] = S;
    candidates.push(alone);
    if (!Number.isFinite(uStar[j])) continue;
    const rest = all.filter((i) => i !== j);
    const restCap = rest.reduce((acc, i) => acc + xStar[i], 0);
    // (d) venue j takes what the others cannot hold within their convex ranges.
    if (S - restCap > xStar[j]) {
      const xd = rest.reduce((acc, i) => ((acc[i] = xStar[i]), acc), new Array<number>(n).fill(0));
      xd[j] = S - restCap;
      candidates.push(xd);
    }
    // (c) stationary points with venue j beyond u*: its marginal cost lambda(u_j) = 1 - g_j D(u_j) in (1, m*_j); the rest at
    // lambda; roots of F(u_j) = x_j + sum of the rest - S on a log grid of u_j in (u*_j, u(S)].
    const uMax = uOfX(j, S);
    if (!(uMax > uStar[j])) continue;
    const F = (lu: number) => {
      const u = Math.exp(lu);
      const lam = 1 - g[j] * D(u, b[j]);
      let sum = xOfU(j, u) - S;
      for (const i of rest) sum += alloc(i, lam);
      return sum;
    };
    const l0 = Math.log(uStar[j]) + 1e-12;
    const l1 = Math.log(uMax);
    const N = 128;
    let prevL = l0;
    let prevF = F(l0);
    for (let k = 1; k <= N; k++) {
      const l = l0 + ((l1 - l0) * k) / N;
      const f = F(l);
      if ((prevF < 0) !== (f < 0) || f === 0) {
        let lo = prevL;
        let hi = l;
        const loNeg = prevF < 0;
        for (let it = 0; it < 80 && hi - lo > 1e-15; it++) {
          const mid = (lo + hi) / 2;
          if ((F(mid) < 0) === loNeg) lo = mid;
          else hi = mid;
        }
        const u = Math.exp((lo + hi) / 2);
        const xj = Math.min(S, xOfU(j, u));
        const xr = waterFill(rest, S - xj);
        if (xr) {
          xr[j] = xj;
          candidates.push(xr);
        }
      }
      prevL = l;
      prevF = f;
    }
  }
  let best = candidates[0];
  let bestLoss = totalLoss(best);
  for (const c of candidates.slice(1)) {
    const l = totalLoss(c);
    if (l < bestLoss - 1e-12 * Math.max(1, Math.abs(bestLoss))) {
      best = c;
      bestLoss = l;
    }
  }
  return best;
}

/**
 * Cost-minimizing split of sizeUsd across venues (water-filling on the marginal cost, see the file header).
 * depthMultiplier k scales every reserve (unobserved venues). Deterministic; all-in and impact are non-decreasing in size and
 * <= 100%. One venue with no hop reproduces the single-pool model's impact.
 */
export function optimalSplit(sizeUsd: number, venues: SplitVenue[], opts: { depthMultiplier?: number } = {}): SplitResult {
  const k = opts.depthMultiplier ?? 1;
  const V = venues.filter((v) => v.reserveUsd > 0 && Number.isFinite(v.reserveUsd) && v.curve.a > 0 && v.curve.b > 0);
  const g = V.map((v) => (1 - v.feePct / 100) * (1 - (v.hopPct ?? 0) / 100));
  const zeroAlloc = venues.map((v) => ({ id: v.id, sizeUsd: 0, allInPct: 0 }));
  const S = Math.max(0, sizeUsd);
  if (!V.length) return { sizeUsd: S, allInPct: S > 0 ? 100 : 0, impactPct: S > 0 ? 100 : 0, refCostPct: 100, alloc: zeroAlloc };
  const gMax = Math.max(...g);
  const refCostPct = (1 - gMax) * 100;
  if (!(S > 0)) return { sizeUsd: 0, allInPct: refCostPct, impactPct: 0, refCostPct, alloc: zeroAlloc };
  const depth = V.map((v) => k * v.reserveUsd);
  // Size routed to venue i at marginal level lambda = 1 - t (t = 1 - lambda in (0, g_i)): D(u) = t / g_i.
  const sizeAt = (i: number, t: number) => {
    if (t >= g[i]) return 0;
    const u = solveU(t / g[i], V[i].curve.b);
    return depth[i] * (u / V[i].curve.a) ** (1 / V[i].curve.b);
  };
  const total = (t: number) => V.reduce((acc, _, i) => acc + sizeAt(i, t), 0);
  let x: number[];
  const tMin = 1e-15;
  if (total(tMin) < S) {
    // Beyond the size every venue absorbs at a marginal cost below 100% (impact above ~90% on all of them): the exact
    // minimizer over the non-convex region (see beyondCapacitySplit).
    x = beyondCapacitySplit(S, V, g, depth);
  } else {
    let lo = Math.log(tMin);
    let hi = Math.log(gMax);
    for (let it = 0; it < 100; it++) {
      const mid = (lo + hi) / 2;
      if (total(Math.exp(mid)) > S) lo = mid;
      else hi = mid;
      if (hi - lo < 1e-12) break;
    }
    x = V.map((_, i) => sizeAt(i, Math.exp((lo + hi) / 2)));
    // Rescale the tiny bisection residual so the parts add up to S exactly.
    const sum = x.reduce((a, b) => a + b, 0);
    if (sum > 0) x = x.map((xi) => (xi * S) / sum);
  }
  let loss = 0;
  const parts = new Map<string, { sizeUsd: number; allInPct: number }>();
  V.forEach((v, i) => {
    const imp = powerLawImpact(x[i] / depth[i], v.curve);
    const c = x[i] > 0 ? 1 - g[i] * (1 - imp) : 0;
    loss += x[i] * c;
    parts.set(v.id, { sizeUsd: x[i], allInPct: c * 100 });
  });
  const allIn = Math.min(1, Math.max(0, loss / S));
  const impact = Math.min(1, Math.max(0, 1 - (1 - allIn) / gMax));
  return {
    sizeUsd: S,
    allInPct: allIn * 100,
    impactPct: impact * 100,
    refCostPct,
    alloc: venues.map((v) => ({ id: v.id, sizeUsd: parts.get(v.id)?.sizeUsd ?? 0, allInPct: parts.get(v.id)?.allInPct ?? 0 })),
  };
}

/**
 * Split venues for a side: each venue's calibrated family curve (turnover term folded in), fee and hop. secondaryWeight w
 * scales the reserve of every venue but the deepest (venues come deepest first from tokenVenues): CoinGecko's reserve of a
 * secondary pool is a less reliable measure of the depth Jupiter finds there (stale or out-of-range liquidity).
 */
export function splitVenues(venues: TokenVenue[], cal: ImpactCalibration, side: "buy" | "sell", secondaryWeight = 1): SplitVenue[] {
  const deepest = venues.reduce((m, v, i) => (v.reserveUsd > venues[m].reserveUsd ? i : m), 0);
  return venues.map((v, i) => {
    const { p } = familyParams(cal, v.family);
    return {
      id: v.address,
      reserveUsd: i === deepest ? v.reserveUsd : secondaryWeight * v.reserveUsd,
      curve: withTurnover(side === "sell" ? p.sell : p.buy, p.turnover, v.volume24hUsd, v.reserveUsd),
      feePct: v.feePct,
      hopPct: v.hopPct,
    };
  });
}

/** Calibration of the token-wide model (generated by scripts/jupiter-token-benchmark.ts). */
export interface TokenImpactCalibration {
  version: string;
  fittedOn: string;
  /** Unobserved extra depth: every observed reserve is multiplied by this (fitted on train tokens). */
  depthMultiplier: number;
  /** Weight of the secondary venues' reserves (splitVenues), fitted on train tokens. Absent: 1. */
  secondaryWeight?: number;
  majorHopPct: number;
  otherHopPct: number;
  minReserveUsd: number;
  /** Venue rule for pools against non-major tokens (tokenVenues), chosen on the train tokens. */
  otherQuote: "all" | "base-only" | "none";
  /** Relative venue cutoff (tokenVenues minShareOfDeepest), chosen on the train tokens. */
  minShareOfDeepest?: number;
  /**
   * Which impact the model reports, chosen on the train tokens: "vs-ref" (the fee-aware split, beyond the cheapest venue's
   * fee + hop, the way Jupiter's impact is measured) or "depth-only" (the split by depth alone, every fee and hop set to 0: fee
   * differences between venues, which rest on per-DEX default fees, then neither steer the split nor count as impact; the
   * all-in cost still comes from the fee-aware split). Absent: "vs-ref".
   */
  impactMeasure?: "vs-ref" | "depth-only";
  epsPct: number;
  bandLevel: number;
  /** Split-conformal log((jup + eps) / (pred + eps)) quantiles on the calibration tokens, by venue-count group when it had enough points. */
  band: { impact: [number, number]; n: number; byGroup?: Partial<Record<"single" | "multi", { impact: [number, number]; n: number }>> };
  trainTokens: number;
  calTokens: number;
}

export interface TokenCost {
  sizeUsd: number;
  side: "buy" | "sell";
  venues: number;
  impactPct: number;
  impactBandPct: [number, number];
  allInPct: number;
  refCostPct: number;
  bandLevel: number;
  depthMultiplier: number;
  /** Venues that got at least 1% of the order, largest share first. */
  split: Array<{ address: string; dex: string; sharePct: number }>;
  calibration: string;
}

function bandAround(predPct: number, q: [number, number], eps: number): [number, number] {
  const lo = Math.max(0, (predPct + eps) * Math.exp(q[0]) - eps);
  const hi = Math.min(100, (predPct + eps) * Math.exp(q[1]) - eps);
  return [Math.min(lo, predPct), Math.max(hi, predPct)];
}

/** The impact the calibration reports (see TokenImpactCalibration.impactMeasure), %. Monotone in size either way. */
export function splitImpactPct(sizeUsd: number, sv: SplitVenue[], tcal: Pick<TokenImpactCalibration, "impactMeasure" | "depthMultiplier">): number {
  const v = tcal.impactMeasure === "depth-only" ? sv.map((x) => ({ ...x, feePct: 0, hopPct: 0 })) : sv;
  return optimalSplit(sizeUsd, v, { depthMultiplier: tcal.depthMultiplier }).impactPct;
}

/** Token-wide cost of a size with its band. null without a venue. */
export function tokenWideCost(sizeUsd: number, venues: TokenVenue[], cal: ImpactCalibration, tcal: TokenImpactCalibration, side: "buy" | "sell" = "buy"): TokenCost | null {
  if (!venues.length) return null;
  const sv = splitVenues(venues, cal, side, tcal.secondaryWeight ?? 1);
  const r = optimalSplit(sizeUsd, sv, { depthMultiplier: tcal.depthMultiplier });
  const imp = tcal.impactMeasure === "depth-only" ? splitImpactPct(sizeUsd, sv, tcal) : r.impactPct;
  const q = (venues.length > 1 ? tcal.band.byGroup?.multi : tcal.band.byGroup?.single)?.impact ?? tcal.band.impact;
  const byId = new Map(venues.map((v) => [v.address, v]));
  return {
    sizeUsd: r.sizeUsd,
    side,
    venues: venues.length,
    impactPct: imp,
    impactBandPct: r.sizeUsd > 0 ? bandAround(imp, q, tcal.epsPct) : [0, 0],
    allInPct: r.allInPct,
    refCostPct: r.refCostPct,
    bandLevel: tcal.bandLevel,
    depthMultiplier: tcal.depthMultiplier,
    split: r.alloc
      .filter((a) => r.sizeUsd > 0 && a.sizeUsd / r.sizeUsd >= 0.01)
      .sort((a, b) => b.sizeUsd - a.sizeUsd)
      .map((a) => ({ address: a.id, dex: byId.get(a.id)?.dex ?? "", sharePct: (a.sizeUsd / r.sizeUsd) * 100 })),
    calibration: tcal.version,
  };
}

/** Largest size (USD) whose token-wide buy impact is <= maxImpactPct (bisection in log size; the impact is monotone in size). */
export function tokenWideMaxSize(maxImpactPct: number, venues: TokenVenue[], cal: ImpactCalibration, tcal: TokenImpactCalibration): number {
  if (!venues.length || !(maxImpactPct > 0)) return 0;
  if (maxImpactPct >= 100) return Number.POSITIVE_INFINITY;
  const sv = splitVenues(venues, cal, "buy", tcal.secondaryWeight ?? 1);
  const imp = (s: number) => splitImpactPct(s, sv, tcal);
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
