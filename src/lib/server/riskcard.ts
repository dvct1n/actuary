// Risk card assembly (server-side). Pure thresholds live in RISK_THRESHOLDS.
import { CLMM_CAVEAT, DEFAULT_FEE_PCT, computeFeatures, deathAwareKellySize, predictDeath, swapCost } from "@/lib/core";
import type { SurvivalModel } from "@/lib/core";
import { CoinGeckoError, indexIncluded, mapPool } from "@/lib/coingecko";
import { getTokenPools } from "@/lib/coingecko/token-pools";
import type { PoolRecord, RiskCard } from "@/lib/types";
import { getClient } from "./coingecko";
import { prepareCandles } from "./dataset";

export const NETWORK = "solana";

/** Single source of truth for the verdict. block beats caution. */
export const RISK_THRESHOLDS = {
  block: { p7d: 0.5, priceImpactPct: 5 },
  caution: { p7d: 0.2, priceImpactPct: 2 },
} as const;

/** Sizing assumptions (documented on the card). Not estimated from data. */
export const KELLY_ASSUMPTIONS = {
  winProbGivenSurvival: 0.55,
  payoffB: 1,
  lossFrac: 1,
  recoveryFracOnDeath: 0,
  kellyMultiplier: 0.5,
  maxImpactPct: 2,
  deathProbUsed: "p7d (death within the 7-day holding horizon)",
  note:
    "Illustrative: assumes a 55% chance of a +100% / -100% outcome if the pool survives (b=1), total loss on death, half-Kelly, " +
    "capped so price impact <= 2%. The win probability is an assumption, not an estimate from the data.",
} as const;

export function verdictFor(p7d: number, priceImpactPct: number, sizeUsd?: number, maxSizeUsd?: number): RiskCard["verdict"] {
  const { block, caution } = RISK_THRESHOLDS;
  // A number we cannot compute (e.g. impact of an infinite size) must never read as merely "caution".
  if (!Number.isFinite(p7d) || !Number.isFinite(priceImpactPct)) return "block";
  if (p7d >= block.p7d || priceImpactPct > block.priceImpactPct) return "block";
  if (p7d >= caution.p7d || priceImpactPct > caution.priceImpactPct) return "caution";
  // Oversized order: larger than the death-aware Kelly / impact cap recommends.
  if (sizeUsd !== undefined && maxSizeUsd !== undefined && sizeUsd > maxSizeUsd) return "caution";
  return "ok";
}

/** Major quote assets (wSOL, USDC, USDT): they sit on the quote side of most pools, so a mint lookup is meaningless. */
export const MAJOR_QUOTE_MINTS: ReadonlyMap<string, string> = new Map([
  ["So11111111111111111111111111111111111111112", "SOL (wrapped SOL)"],
  ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "USDC"],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USDT"],
]);
const STABLE_OR_SOL: ReadonlySet<string> = new Set(MAJOR_QUOTE_MINTS.keys());

export class NotFoundError extends Error {}

/** Upper bound for USD inputs (size, bankroll, LP position). Also rejects NaN / Infinity (e.g. ?sizeUsd=1e999). */
export const MAX_USD = 1e9;
/** null when ok, else a user-facing error for a USD amount query parameter. */
export function usdParamError(name: string, x: number): string | null {
  if (!Number.isFinite(x) || !(x > 0)) return `${name} must be a finite number > 0`;
  if (x > MAX_USD) return `${name} must be <= ${MAX_USD.toLocaleString("en-US")}`;
  return null;
}
/** Input that is well-formed but cannot be analyzed (maps to HTTP 400). */
export class BadInputError extends Error {}

export function majorQuoteAssetMessage(mint: string): string | null {
  const name = MAJOR_QUOTE_MINTS.get(mint);
  return name
    ? `${name} is a major quote asset, not a long-tail token: enter a specific pool address or the mint of a long-tail token.`
    : null;
}

/**
 * From the pools CoinGecko lists for a token, pick the deepest one where the token is the BASE token.
 * Pools that merely quote it (e.g. a junk token priced in it) are ignored, so the card never shows another token's numbers.
 */
export function pickBasePool(pools: PoolRecord[], mint: string): PoolRecord | undefined {
  return pools.filter((p) => p.baseToken.address === mint).sort((a, b) => b.reserveUsd - a.reserveUsd)[0];
}

/** Resolve a pool address or token mint to a mapped pool (+ raw token ids). */
async function resolvePool(id: string): Promise<{ pool: PoolRecord; via: "pool" | "token" }> {
  const major = majorQuoteAssetMessage(id);
  if (major) throw new BadInputError(major);
  const client = getClient();
  try {
    const r = await client.getPool(NETWORK, id, { ttlSec: 60 });
    return { pool: mapPool(r.data, NETWORK, indexIncluded(r.included)), via: "pool" };
  } catch (e) {
    if (!(e instanceof CoinGeckoError) || (e.status !== 404 && e.status !== 400)) throw e;
  }
  let tp;
  try {
    tp = await getTokenPools(client, NETWORK, id);
  } catch (e) {
    if (e instanceof CoinGeckoError && (e.status === 404 || e.status === 400)) throw new NotFoundError(`No Solana pool or token found for ${id}`);
    throw e;
  }
  const idx = indexIncluded(tp.included);
  const pools = (tp.data ?? []).map((p) => mapPool(p, NETWORK, idx));
  if (!pools.length) throw new NotFoundError(`No Solana pools found for token ${id}`);
  const pool = pickBasePool(pools, id);
  if (!pool) throw new NotFoundError(`No Solana pool found with token ${id} as its base token; enter a specific pool address instead.`);
  return { pool, via: "token" };
}

export interface RiskCardResponse {
  card: RiskCard;
  baseToken: { address: string; symbol: string };
  resolvedFrom: "pool" | "token";
  sizeUsd: number;
  bankrollUsd: number;
  kelly: { fraction: number; kellyUsd: number; impactCapUsd: number; binding: "kelly" | "impact" };
  assumptions: typeof KELLY_ASSUMPTIONS;
  thresholds: typeof RISK_THRESHOLDS;
  caveats: string[];
  live: { candles: number; asOf: number };
}

export async function buildLiveRiskCard(
  id: string,
  sizeUsd: number,
  bankrollUsd: number,
  model: SurvivalModel,
  dataVersion: string,
): Promise<RiskCardResponse> {
  const client = getClient();
  const { pool, via } = await resolvePool(id);
  // The token being evaluated: the requested mint if given, else the non-SOL/stable side.
  let target = pool.baseToken;
  let side: "base" | "quote" = "base";
  if (via === "pool" && STABLE_OR_SOL.has(pool.baseToken.address) && !STABLE_OR_SOL.has(pool.quoteToken.address)) {
    target = pool.quoteToken;
    side = "quote";
  }

  const now = Math.floor(Date.now() / 1000);
  const [ohlcv, security] = await Promise.all([
    client.getPoolOhlcv(NETWORK, pool.address, "day", {
      token: side,
      limit: 100,
      maxPages: 1,
      fromTs: now - 100 * 86_400,
      ttlSec: 300,
    }),
    client.getSecurity(NETWORK, target.address).catch(() => undefined),
  ]);
  // Same convention as training: bar open -> bar close (+1 day), still-open bar dropped.
  const rec: PoolRecord = { ...pool, candles: prepareCandles(ohlcv.candles, now), ...(security ? { security } : {}) };
  if (!rec.candles.length) throw new NotFoundError(`Pool ${pool.address} has no closed daily candles`);

  const features = computeFeatures(rec, now);
  const death = predictDeath(model, features);
  const fee = rec.feeTierPct ?? DEFAULT_FEE_PCT;
  const cost = swapCost(sizeUsd, rec.reserveUsd, fee);
  const kelly = deathAwareKellySize({
    p: KELLY_ASSUMPTIONS.winProbGivenSurvival,
    b: KELLY_ASSUMPTIONS.payoffB,
    d: death.p7d,
    lossFrac: KELLY_ASSUMPTIONS.lossFrac,
    recoveryFrac: KELLY_ASSUMPTIONS.recoveryFracOnDeath,
    multiplier: KELLY_ASSUMPTIONS.kellyMultiplier,
    bankrollUsd,
    reserveUsd: rec.reserveUsd,
    feePct: fee,
    maxImpactPct: KELLY_ASSUMPTIONS.maxImpactPct,
  });
  const card: RiskCard = {
    pool: { address: rec.address, name: rec.name, dex: rec.dex, reserveUsd: rec.reserveUsd },
    features,
    death,
    slippagePct: cost.slippagePct,
    priceImpactPct: cost.priceImpactPct,
    feePct: fee,
    maxSizeUsd: kelly.maxSizeUsd,
    verdict: verdictFor(death.p7d, cost.priceImpactPct, sizeUsd, kelly.maxSizeUsd),
    dataVersion,
    modelVersion: model.modelVersion,
  };
  const caveats = [CLMM_CAVEAT];
  if (!security) caveats.push("Token security data was unavailable; holder concentration and authority flags use model defaults.");
  if (STABLE_OR_SOL.has(target.address)) caveats.push("This token is a major (SOL/stablecoin): the model was trained on risky tokens only, so its death probabilities are not meaningful here.");
  if (rec.candles.length < 8) caveats.push("Fewer than 8 daily candles: return and volatility features are weak.");
  return {
    card,
    baseToken: { address: target.address, symbol: target.symbol },
    resolvedFrom: via,
    sizeUsd,
    bankrollUsd,
    kelly: { fraction: kelly.fraction, kellyUsd: kelly.kellyUsd, impactCapUsd: kelly.impactCapUsd, binding: kelly.binding },
    assumptions: KELLY_ASSUMPTIONS,
    thresholds: RISK_THRESHOLDS,
    caveats,
    live: { candles: rec.candles.length, asOf: now },
  };
}
