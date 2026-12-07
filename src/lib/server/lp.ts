// LP Lab (server only): live pool + OHLCV from CoinGecko, survival model, then src/lib/lp maths.
import { CLMM_CAVEAT, JUPITER_DEX_LABELS, computeFeatures, predictDeath, type SurvivalModel } from "@/lib/core";
import { CoinGeckoError, indexIncluded, mapPool } from "@/lib/coingecko";
import { breakEvenDays, deathProbAt, defaultFeePct, expectedIL, isConcentrated, lpScenario, realizedDailyVol, type LpScenario } from "@/lib/lp/math";
import type { DeathProbabilities, PoolFeatures, PoolRecord } from "@/lib/types";
import { getClient } from "./coingecko";
import { measurePoolFee, type PoolFeeMeasurement } from "./jupiter-cost";
import { prepareCandles } from "./dataset";
import { NETWORK, NotFoundError } from "./riskcard";

const STABLE_OR_SOL = new Set([
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
]);

export const HORIZONS = [7, 30, 90] as const;
export const RATIOS = [0.25, 0.5, 0.75, 1, 1.5, 2, 4] as const;

export interface LpResponse {
  pool: { address: string; name: string; dex: string; reserveUsd: number; volume24hUsd: number; feePct: number; feeSource: "coingecko" | "jupiter-measured" | "dex-default"; concentrated: boolean; feeMeasurement?: PoolFeeMeasurement | null };
  inputs: { positionUsd: number; days: number; recoveryFrac: number };
  volume: { avg7dUsd: number; last24hUsd: number; usedDailyUsd: number; basis: string };
  volatility: { dailySigma: number; annualizedPct: number; observations: number; basis: string };
  death: DeathProbabilities & { atHorizon: number; target: { address: string; symbol: string } };
  features: PoolFeatures;
  headline: LpScenario & { expectedIlPct: number; breakEvenDays: number | null; days: number };
  horizons: { days: number; scenario: LpScenario; expectedIlPct: number; pDeath: number }[];
  /** EV in USD for fixed price ratios (survivor IL) by horizon: grid[horizonIndex][ratioIndex]. */
  sensitivity: { ratios: number[]; horizons: number[]; evUsd: number[][] };
  caveats: string[];
  assumptions: string[];
  modelVersion: string;
  asOf: number;
}

export async function buildLp(poolAddr: string, positionUsd: number, days: number, recoveryFrac: number, model: SurvivalModel): Promise<LpResponse> {
  const client = getClient();
  let raw;
  try {
    raw = await client.getPool(NETWORK, poolAddr, { ttlSec: 60 });
  } catch (e) {
    if (e instanceof CoinGeckoError && (e.status === 404 || e.status === 400)) throw new NotFoundError(`No Solana pool found at ${poolAddr}`);
    throw e;
  }
  const pool = mapPool(raw.data, NETWORK, indexIncluded(raw.included));
  const cgFee = Number(raw.data.attributes["pool_fee_percentage"]);
  const hasFee = Number.isFinite(cgFee) && cgFee > 0 && raw.data.attributes["pool_fee_percentage"] != null;
  const cgFeePct = pool.feeTierPct ?? (hasFee ? cgFee : null);

  // The volatile token: the non-SOL/stable side (matches riskcard).
  let side: "base" | "quote" = "base";
  if (STABLE_OR_SOL.has(pool.baseToken.address) && !STABLE_OR_SOL.has(pool.quoteToken.address)) side = "quote";
  const target = side === "base" ? pool.baseToken : pool.quoteToken;

  const now = Math.floor(Date.now() / 1000);
  const common = { limit: 100, maxPages: 1, fromTs: now - 100 * 86_400, ttlSec: 300 } as const;
  const [usdO, ratioO, security, feeMeasurement] = await Promise.all([
    client.getPoolOhlcv(NETWORK, pool.address, "day", { ...common, token: side }),
    // currency=token: price of the base token in the quote token = the pool's own price ratio (what IL depends on)
    client.getPoolOhlcv(NETWORK, pool.address, "day", { ...common, currency: "token", token: "base" }),
    client.getSecurity(NETWORK, target.address).catch(() => undefined),
    // The pool's own taker fee from a tiny Jupiter buy + sell restricted to the pool (null when unavailable).
    cgFeePct === null && process.env.ACTUARY_DISABLE_JUPITER !== "1" ? measurePoolFee(pool, JUPITER_DEX_LABELS[pool.dex]) : Promise.resolve(null),
  ]);
  // Fee: CoinGecko's fee when given; else the taker fee measured on the pool via Jupiter; else the DEX default.
  const measured = feeMeasurement && !feeMeasurement.pathological ? feeMeasurement : null;
  const feePct = cgFeePct ?? (measured ? Number(measured.takerFeePct.toFixed(4)) : defaultFeePct(pool.dex));
  const feeSource: LpResponse["pool"]["feeSource"] = cgFeePct !== null ? "coingecko" : measured ? "jupiter-measured" : "dex-default";
  const rec: PoolRecord = { ...pool, candles: prepareCandles(usdO.candles, now), ...(security ? { security } : {}) };
  if (!rec.candles.length) throw new NotFoundError(`Pool ${pool.address} has no closed daily candles`);

  const features = computeFeatures(rec, now);
  const bothMajor = STABLE_OR_SOL.has(pool.baseToken.address) && STABLE_OR_SOL.has(pool.quoteToken.address);
  const modelDeath = predictDeath(model, features);
  // Majors/stables do not die in the sense the model was trained on: use 0 rather than a meaningless number.
  const death: DeathProbabilities = bothMajor ? { p1d: 0, p7d: 0, p30d: 0 } : modelDeath;

  // Volume: mean of the last 7 closed daily candles (more stable than the 24h print).
  const closed = usdO.candles.filter((c) => c.t + 86_400 <= now);
  const last7 = closed.slice(-7);
  const avg7 = last7.length ? last7.reduce((a, c) => a + c.v, 0) / last7.length : 0;
  const usedDaily = last7.length >= 3 ? avg7 : pool.volume24hUsd;
  const basis = last7.length >= 3 ? `mean of last ${last7.length} closed daily candles` : "24h volume (fewer than 3 closed daily candles)";

  const ratioCloses = ratioO.candles.filter((c) => c.t + 86_400 <= now).map((c) => c.c);
  let sigma = realizedDailyVol(ratioCloses);
  let sigmaBasis = `daily log returns of the pool price ratio (${ratioCloses.length} closes)`;
  let sigmaN = ratioCloses.length;
  if (ratioCloses.length < 8) {
    // Young pool: estimate from hourly closes (up to 7 days) and scale by sqrt(24).
    try {
      const h = await client.getPoolOhlcv(NETWORK, pool.address, "hour", { limit: 168, maxPages: 1, fromTs: now - 7 * 86_400, currency: "token", token: "base", ttlSec: 300 });
      const hc = h.candles.filter((c) => c.t + 3600 <= now).map((c) => c.c);
      if (hc.length >= 12) {
        sigma = realizedDailyVol(hc) * Math.sqrt(24);
        sigmaN = hc.length;
        sigmaBasis = `hourly log returns of the pool price ratio (${hc.length} closes) x sqrt(24); includes microstructure noise, so it can overstate daily vol`;
      }
    } catch (e) {
      if (!(e instanceof CoinGeckoError)) throw e;
    }
  }

  const scen = (d: number): { s: LpScenario; pD: number } => {
    const pD = deathProbAt(d, death);
    return { s: lpScenario({ positionUsd, tvlUsd: pool.reserveUsd, dailyVolumeUsd: usedDaily, feePct, days: d, pDeath: pD, recoveryFrac, dailySigma: sigma }), pD };
  };
  const be = breakEvenDays((d) => scen(d).s);
  const head = scen(days);
  const horizons = HORIZONS.map((d) => {
    const x = scen(d);
    return { days: d, scenario: x.s, expectedIlPct: expectedIL(sigma, d) * 100, pDeath: x.pD };
  });
  const evUsd = HORIZONS.map((d) => RATIOS.map((r) => lpScenario({ positionUsd, tvlUsd: pool.reserveUsd, dailyVolumeUsd: usedDaily, feePct, days: d, pDeath: deathProbAt(d, death), recoveryFrac, priceRatio: r }).evUsd));

  const concentrated = isConcentrated(pool.dex);
  const caveats: string[] = [];
  if (concentrated) caveats.push(CLMM_CAVEAT, "Fee income and IL for concentrated positions depend on your chosen range: in range, fees per dollar are higher than shown and IL is amplified; out of range, fees stop. This lab models a full-range (x*y=k) position.");
  if (!security) caveats.push("Token security data was unavailable (holder concentration and authority flags; the death model does not use them).");
  if (bothMajor) caveats.push("Both sides are majors/stablecoins: the death model was trained on risky tokens, so death probability is set to 0 here rather than shown as a meaningless number.");
  else if (STABLE_OR_SOL.has(target.address)) caveats.push("The target token is a major/stablecoin: model death probabilities are not meaningful for it.");
  if (ratioCloses.length < 8) caveats.push(`Only ${ratioCloses.length} closed daily candles (young pool): volatility comes from hourly data and the volume/fee estimate rests on the latest 24h, which is often hype-inflated and decays. Treat fee income as an upper bound.`);
  if (feeSource === "jupiter-measured")
    caveats.push(
      `Fee ${feePct}% is the taker fee measured on this pool from a tiny Jupiter buy and sell (${feeMeasurement!.label}). ` +
        "LPs receive it minus the protocol's share, and dynamic-fee pools change it with volatility, so fee income is an upper bound.",
    );
  if (feeMeasurement?.pathological)
    caveats.push(
      "A tiny Jupiter round trip on this pool lost more than 20%: the reported reserve is not tradable depth (one side nearly empty or mispriced) or the token charges a transfer fee. Treat every number here as unreliable.",
    );
  if (feeSource === "dex-default") caveats.push(`CoinGecko gave no fee for this pool and no Jupiter measurement was available; using the ${pool.dex} default of ${feePct}%.`);
  const assumptions = [
    "Volume and TVL stay at current levels; your share is position / (TVL + position).",
    "Expected IL: price ratio P_T/P_0 lognormal with zero expected change (E[ratio] = 1), sigma = daily stdev of log returns of the pool's own price ratio (base in quote tokens) over up to 100 days x sqrt(days).",
    "Death probability at horizon: model p1d/p7d/p30d, cumulative hazard interpolated linearly; beyond 30 days the 7d to 30d hazard is held constant (an extrapolation).",
    `Fees accrue only while alive (death uniform in the window); IL applies to survivors; death loses (1 - ${recoveryFrac}) of the position.`,
    "Fees ignore trading-volume decay after hype fades; real fee income of dying pools is typically lower than the 7-day average.",
  ];
  return {
    pool: { address: pool.address, name: pool.name, dex: pool.dex, reserveUsd: pool.reserveUsd, volume24hUsd: pool.volume24hUsd, feePct, feeSource, concentrated, feeMeasurement },
    inputs: { positionUsd, days, recoveryFrac },
    volume: { avg7dUsd: avg7, last24hUsd: pool.volume24hUsd, usedDailyUsd: usedDaily, basis },
    volatility: { dailySigma: sigma, annualizedPct: sigma * Math.sqrt(365) * 100, observations: sigmaN, basis: sigmaBasis },
    death: { ...death, atHorizon: head.pD, target: { address: target.address, symbol: target.symbol } },
    features,
    headline: { ...head.s, expectedIlPct: expectedIL(sigma, days) * 100, breakEvenDays: be, days },
    horizons,
    sensitivity: { ratios: [...RATIOS], horizons: [...HORIZONS], evUsd },
    caveats,
    assumptions,
    modelVersion: model.modelVersion,
    asOf: now,
  };
}
