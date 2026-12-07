// Trading / LP cost model. Constant-product (x*y=k) AMM with reserves split 50/50 by USD value.

/**
 * Default fee, percent, when the pool has no fee tier (PoolRecord.feeTierPct, the raw CoinGecko attribute):
 * the Raydium AMM v4 standard pool fee. Used by the risk card and the backtester; see docs/METHODOLOGY.md.
 */
export const DEFAULT_FEE_PCT = 0.25;

export const CLMM_CAVEAT =
  "Impact is computed as if the full reported reserve sat on a constant-product (x*y=k) curve. " +
  "Concentrated-liquidity pools (Orca Whirlpools, Raydium CLMM, Meteora DLMM) hold liquidity in price ranges: " +
  "small trades usually see LESS impact than this estimate, while large trades that exhaust the active range can see MUCH MORE. " +
  "Treat the number as an order-of-magnitude estimate for CLMM/DLMM pools.";

export interface TradeCost {
  /** Trade size in USD (value at the pre-trade mid price). */
  sizeUsd: number;
  /** Curve-only loss vs. mid price, as % of the (post-fee) amount traded: X'/(x+X'). */
  priceImpactPct: number;
  /** Pool fee charged on input, %. */
  feePct: number;
  /** All-in execution shortfall vs. mid: 1 - (1-f)*x/(x+X(1-f)), in %. Includes fee and impact. */
  slippagePct: number;
  /** USD value (at the pre-trade mid) received. */
  receivedUsd: number;
  /** % move of the pool's marginal price caused by the trade: ((x+X')/x)^2 - 1 (buy direction). */
  marginalPriceMovePct: number;
}

/**
 * Cost of swapping sizeUsd (valued at mid) into a constant-product pool with total TVL reserveUsd.
 * Each side holds x = reserveUsd/2 USD. Input after fee X' = X*(1-f).
 * Output value at mid = X' * x / (x + X')  (exact for x*y=k, in either direction by symmetry).
 *
 *   priceImpact = X'/(x+X')
 *   slippage    = 1 - (1-f) * x / (x+X')
 *
 * The same formula holds for buys and sells because both sides are worth x USD at mid.
 */
export function swapCost(sizeUsd: number, reserveUsd: number, feePct: number = DEFAULT_FEE_PCT): TradeCost {
  const f = feePct / 100;
  const X = Math.max(0, sizeUsd);
  const x = Math.max(0, reserveUsd) / 2;
  if (X === 0) return { sizeUsd: 0, priceImpactPct: 0, feePct, slippagePct: 0, receivedUsd: 0, marginalPriceMovePct: 0 };
  if (x <= 0) return { sizeUsd: X, priceImpactPct: 100, feePct, slippagePct: 100, receivedUsd: 0, marginalPriceMovePct: Infinity };
  const Xin = X * (1 - f);
  const received = (Xin * x) / (x + Xin);
  return {
    sizeUsd: X,
    priceImpactPct: (Xin / (x + Xin)) * 100,
    feePct,
    slippagePct: (1 - received / X) * 100,
    receivedUsd: received,
    marginalPriceMovePct: (((x + Xin) / x) ** 2 - 1) * 100,
  };
}

/**
 * Round trip as a trader pays it: buy sizeUsd of the token now, sell the tokens later at the same mid (the pool back at its
 * pre-trade price; the backtest's entry / exit structure). On x*y=k both legs pay fee + impact:
 *   cost = 1 - (1 - buy slippage)(1 - sell slippage of the tokens' mid value).
 * Validated against Jupiter (buy S, then sell S on the pool, both quoted at the current state; docs/METHODOLOGY.md). For the
 * calibrated per-DEX version use calibratedRoundTripCost (impact.ts). The earlier definition, an immediate re-sell into the
 * moved pool, is immediateRoundTripCost: it is close to two fees at any size and understated Jupiter's round trip.
 */
export function roundTripCost(sizeUsd: number, reserveUsd: number, feePct: number = DEFAULT_FEE_PCT): {
  sizeUsd: number;
  returnedUsd: number;
  roundTripCostPct: number;
} {
  const X = Math.max(0, sizeUsd);
  if (X === 0) return { sizeUsd: 0, returnedUsd: 0, roundTripCostPct: 0 };
  const buy = swapCost(X, reserveUsd, feePct);
  const sell = swapCost(buy.receivedUsd, reserveUsd, feePct);
  return { sizeUsd: X, returnedUsd: sell.receivedUsd, roundTripCostPct: (1 - sell.receivedUsd / X) * 100 };
}

/**
 * Immediate round trip: buy sizeUsd of the token, then immediately sell everything back into the
 * (now moved) pool. Works in token units: quote reserve x (USD), base reserve y = x/P.
 * Returns the % of sizeUsd lost. A lower bound (about two fees): the trade's impact is undone by the re-sell.
 */
export function immediateRoundTripCost(sizeUsd: number, reserveUsd: number, feePct: number = DEFAULT_FEE_PCT): {
  sizeUsd: number;
  returnedUsd: number;
  roundTripCostPct: number;
} {
  const f = feePct / 100;
  const X = Math.max(0, sizeUsd);
  const x = Math.max(0, reserveUsd) / 2;
  if (X === 0) return { sizeUsd: 0, returnedUsd: 0, roundTripCostPct: 0 };
  if (x <= 0) return { sizeUsd: X, returnedUsd: 0, roundTripCostPct: 100 };
  const y = x; // base units with P = 1 (WLOG)
  const Xin = X * (1 - f);
  const tokens = (y * Xin) / (x + Xin);
  const x1 = x + X; // the input fee stays in the pool (Uniswap-v2 / Raydium style), so the reserve grows by the full X
  const y1 = y - tokens;
  const tin = tokens * (1 - f);
  const back = (x1 * tin) / (y1 + tin);
  return { sizeUsd: X, returnedUsd: back, roundTripCostPct: (1 - back / X) * 100 };
}

/**
 * Largest trade (USD) whose curve-only price impact stays <= maxImpactPct:
 *   X'/(x+X') <= m  <=>  X' <= m*x/(1-m)  <=>  X <= m*x / ((1-m)(1-f)).
 */
export function maxSizeForImpact(reserveUsd: number, maxImpactPct: number, feePct: number = DEFAULT_FEE_PCT): number {
  const m = maxImpactPct / 100;
  const f = feePct / 100;
  const x = Math.max(0, reserveUsd) / 2;
  if (m <= 0 || x <= 0) return 0;
  if (m >= 1) return Number.POSITIVE_INFINITY;
  return (m * x) / ((1 - m) * (1 - f));
}

/**
 * Impermanent loss of a 50/50 constant-product LP vs. holding, for price ratio r = P1/P0:
 *   IL(r) = 2*sqrt(r)/(1+r) - 1   (<= 0; e.g. r=4 -> -0.2, r=2 -> -0.05719)
 * Returned as a fraction (not %).
 */
export function impermanentLoss(r: number): number {
  if (!(r > 0)) return -1; // limit r -> 0+: the LP ends up holding only the worthless token
  return (2 * Math.sqrt(r)) / (1 + r) - 1;
}

export interface LpEvInput {
  positionUsd: number;
  tvlUsd: number;
  volume24hUsd: number;
  /** Pool fee, percent (default DEFAULT_FEE_PCT = 0.25). Same name as everywhere a fee is used (RiskCard, LP, backtest). */
  feePct?: number;
  days: number;
  /** Expected price ratio at the end (P_end/P_start) for IL, among survivors. Default 1. */
  priceRatio?: number;
  /** Probability the pool dies within `days`. */
  pDeath: number;
  /** Fraction of the position recoverable after death (default 0). */
  recoveryFrac?: number;
}

export interface LpEv {
  feeAprPct: number;
  feesUsd: number;
  ilUsd: number;
  deathLossUsd: number;
  evUsd: number;
  evPct: number;
}

/**
 * Expected value of an LP position over `days`:
 *   feeApr     = volume24h * fee / TVL * 365
 *   fees       = position * volume24h*fee/TVL * days * (1 - pDeath/2)
 *                (fees only accrue while alive; death time assumed uniform in the window)
 *   IL         = (1 - pDeath) * position * IL(priceRatio)     (survivors)
 *   deathLoss  = pDeath * position * (1 - recoveryFrac)
 *   EV         = fees + IL - deathLoss                        (IL is <= 0)
 * Assumes volume and TVL stay at current levels and the LP's share of fees is position/TVL.
 */
export function lpExpectedValue(i: LpEvInput): LpEv {
  const fee = (i.feePct ?? DEFAULT_FEE_PCT) / 100;
  const daily = i.tvlUsd > 0 ? (i.volume24hUsd * fee) / i.tvlUsd : 0;
  const pD = Math.min(1, Math.max(0, i.pDeath));
  const feesUsd = i.positionUsd * daily * i.days * (1 - pD / 2);
  const ilUsd = (1 - pD) * i.positionUsd * impermanentLoss(i.priceRatio ?? 1);
  const deathLossUsd = pD * i.positionUsd * (1 - (i.recoveryFrac ?? 0));
  const evUsd = feesUsd + ilUsd - deathLossUsd;
  return {
    feeAprPct: daily * 365 * 100,
    feesUsd,
    ilUsd,
    deathLossUsd,
    evUsd,
    evPct: i.positionUsd > 0 ? (evUsd / i.positionUsd) * 100 : 0,
  };
}

/**
 * Funding cost of a perp hedge held `days` with funding quoted per 8h (fraction, e.g. 0.0001 = 0.01%/8h).
 * Positive funding: longs pay shorts. Linear (no compounding): cost = notional * rate * (days*3) for a long,
 * the negative of that for a short. Returns USD paid (negative = received).
 */
export function hedgeFundingCost(
  notionalUsd: number,
  fundingRatePer8h: number,
  days: number,
  side: "long" | "short" = "short",
): number {
  const paidByLong = notionalUsd * fundingRatePer8h * days * 3;
  const r = side === "long" ? paidByLong : -paidByLong;
  return Object.is(r, -0) ? 0 : r;
}
