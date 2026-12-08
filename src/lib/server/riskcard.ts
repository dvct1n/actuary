// Risk card assembly (server-side). Pure thresholds live in RISK_THRESHOLDS.
import {
  COINGECKO_DEATH_CONFIG,
  DAY,
  DEFAULT_DEATH_CONFIG,
  IMPACT_CALIBRATION,
  JUPITER_DEX_LABELS,
  LEARNED_DEPTH_CALIBRATION,
  TOKEN_IMPACT_CALIBRATION,
  depthFeatures,
  learnedDepthApplies,
  learnedDepthCost,
  learnedDepthMaxSize,
  USDC_MINT_ADDR,
  tokenVenues,
  tokenWideCost,
  tokenWideMaxSize,
  calibratedCost,
  depthCheck,
  calibratedMaxSizeForImpact,
  computeFeatures,
  SIZING_TABLE,
  describeSizingBucket,
  sizingBucket,
  dexFamilyFromCoinGecko,
  familyParams,
  maxSizeFromAnchor,
  poolDeath,
  poolStartT,
  predictDeath,
} from "@/lib/core";
import type { ImpactCalibration, LearnedDepthCalibration, SurvivalModel, TokenImpactCalibration, TokenPoolInput } from "@/lib/core";
import { CoinGeckoError, indexIncluded, mapPool, poolMarketFields, type PoolMarketFields } from "@/lib/coingecko";
import { tokenPoolInputs } from "@/lib/coingecko/token-pools";
import type { PoolLiveState, PoolRecord, RiskCard, RiskCardSizing } from "@/lib/types";
import { getClient } from "./coingecko";
import { prepareCandles } from "./dataset";
import { SOL_MINT, fetchJupiterCost, probePool, type JupiterCost, type JupQuoteRaw, type PoolProbe } from "./jupiter-cost";
import { fetchPoolHistory, getHistoryClient } from "./pool-history";
import { cachedTokenPools } from "./token-pools-cache";

export const NETWORK = "solana";

/** Single source of truth for the verdict. block beats caution. */
export const RISK_THRESHOLDS = {
  block: { p7d: 0.5, priceImpactPct: 5, costPct: 5 },
  caution: { p7d: 0.2, priceImpactPct: 2, costPct: 2 },
} as const;

/**
 * Sizing (documented on the card). The Kelly fraction comes from the empirical table in src/lib/core/sizing-table.ts
 * (scripts/sizing.ts): half-Kelly maximised over the 7-day returns after costs of past would-be trades in pools like
 * this one (same age, 24h volume and P(death 7d) bucket, death outcomes included), and only for buckets whose positive
 * edge held both before and after the out-of-time split. Every other bucket gets 0. The size is also capped so that
 * price impact <= maxImpactPct.
 */
export const SIZING_ASSUMPTIONS = {
  method: "empirical-kelly",
  table: SIZING_TABLE.version,
  horizonDays: SIZING_TABLE.horizonDays,
  kellyMultiplier: SIZING_TABLE.kellyMultiplier,
  costSizeUsd: SIZING_TABLE.costSizeUsd,
  maxImpactPct: 2,
  note:
    `Empirical half-Kelly from ${SIZING_TABLE.description}. A bucket (pool age x 24h volume x P(death 7d)) gets a fraction ` +
    `only if its mean return after costs was positive with 90% confidence before ${SIZING_TABLE.trainWindow.toIso} and again after it ` +
    `(Bonferroni over the ${SIZING_TABLE.bucketsCarried} buckets carried over); ${replicatedCount()} of ${Object.keys(SIZING_TABLE.buckets).length} buckets qualify. ` +
    "Otherwise the fraction is 0: no positive edge found historically. The size is also capped so that price impact <= 2%. Past returns, one snapshot.",
} as const;

function replicatedCount(): number {
  return Object.values(SIZING_TABLE.buckets).filter((b) => b.fraction > 0).length;
}

const pctSigned = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`);

/** The card's sizing: bucket, its history before / after the split, the fraction used and a one-line explanation. */
export function sizingSummary(x: { status: "dead" | "not-applicable" } | { ageDays: number; volume24hUsd: number; p7d: number }): RiskCardSizing {
  const T = SIZING_TABLE;
  const base = { method: "empirical-kelly" as const, table: T.version, horizonDays: T.horizonDays, splitIso: T.trainWindow.toIso };
  if ("status" in x) {
    return {
      ...base,
      bucket: null,
      bucketLabel: null,
      status: x.status,
      fraction: x.status === "dead" ? 0 : null,
      before: null,
      after: null,
      text:
        x.status === "dead"
          ? "Pool already dead by the app's rule: no size."
          : "No sizing table for pools whose two sides are majors/stablecoins (the data covers long-tail pools only): the size cap is the 2% price-impact cap.",
    };
  }
  const bucket = sizingBucket(x);
  const label = describeSizingBucket(bucket);
  const b = T.buckets[bucket];
  const w = (s: { n: number; meanReturn: number | null; medianReturn: number | null } | undefined) =>
    s ? { n: s.n, meanReturn: s.meanReturn, medianReturn: s.medianReturn } : { n: 0, meanReturn: null, medianReturn: null };
  const before = w(b?.train);
  const after = w(b?.test);
  const hist = `mean ${T.horizonDays}-day return after costs ${pctSigned(before.meanReturn)} before ${T.trainWindow.toIso} (${before.n.toLocaleString("en-US")} trades) and ${pctSigned(after.meanReturn)} after (${after.n.toLocaleString("en-US")})`;
  const status = b?.status ?? "no-edge";
  const fraction = b?.fraction ?? 0;
  let text: string;
  if (fraction > 0) text = `Empirical half-Kelly ${(fraction * 100).toFixed(1)}% of bankroll: pools like this (${label}) had a positive edge that held out of time: ${hist}.`;
  else if (status === "not-replicated")
    text = `No positive edge found historically for pools like this (${label}) that held out of time: ${hist}. Any size is speculation.`;
  else text = `No positive edge found historically for pools like this (${label}): ${hist}. Any size is speculation.`;
  return { ...base, bucket, bucketLabel: label, status, fraction, before, after, text };
}

/**
 * A pool silent (no day with >= $100 volume) for at least this many full days, but not yet dead by the 14-day rule,
 * gets at least CAUTION. The point-in-time model prices silence (daysSilent is a feature and its labels include silent
 * days), but the verdict reads P(death 7d), and the 14-day inactivity rule cannot fire within 7 days for a pool silent
 * fewer than 7 days, so its p7d stays low while its P(death 30d) is high. The explicit rule keeps that risk visible and
 * quotes the model's p30d. 1 = the last closed day had no $100 volume day. Pools that traded >= $100 yesterday
 * (daysSilent 0) are not affected.
 */
export const SILENT_CAUTION_DAYS = 1;

/**
 * "Still actively trading": a pool that is dead by the crash rule but meets both conditions gets CAUTION instead of BLOCK.
 * >= $100 volume (the app's activity floor) on at least minActiveDays of the last `lastDays` closed daily bars, and a
 * current 24h volume (CoinGecko's pool attribute) of at least minVolume24hUsd. A judgement call, not estimated from data.
 */
export const ACTIVE_TRADING = { lastDays: 7, minActiveDays: 5, minVolume24hUsd: 10_000 } as const;

export const SILENT_POOL_CAVEAT =
  "This pool has gone quiet (no recent day with >= $100 volume). The death probabilities are point-in-time: P(death h) is the chance " +
  "the app's rule declares the pool dead within h days, and silence counts toward the 14-day inactivity rule. For a pool silent fewer " +
  "than 7 days that rule cannot fire within 7 days, so P(death 7d) stays low; read P(death 30d). The model is calibrated by days " +
  "silent on the out-of-time window (docs/METHODOLOGY.md).";

/** Neutral note for silent pools without a death model (both-major pools): no claim about the model. */
export const SILENT_NO_MODEL_CAVEAT =
  "This pool has gone quiet (no recent day with >= $100 volume): the reserve and price shown may be stale, so check recent trading before relying on them.";

const usd0 = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
const ymd = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);


/** The CAUTION reason for a crash-dead pool that still trades. */
export function crashedReason(s: PoolLiveState): string {
  const act = s.activity ? ` (>= ${usd0(s.minActiveVolumeUsd)} volume on ${s.activity.activeDaysLast7} of the last ${ACTIVE_TRADING.lastDays} days, 24h volume ${usd0(s.activity.volume24hUsd)})` : "";
  return `CAUTION: crashed >95% from its all-time peak on ${s.sinceT ? ymd(s.sinceT) : "an unknown date"} and never recovered above 10%; still trading, so not blocked${act}`;
}

export interface VerdictInput {
  /** null: not applicable (both-major pool); the death rules are skipped. */
  p7d: number | null;
  /** The model's P(death 30d), quoted in the silent-pool reason. */
  p30d?: number | null;
  priceImpactPct: number;
  /**
   * All-in cost of the trade (fee + impact), %. Judgement call: the same 2% / 5% lines as price impact, because a
   * dynamic or scheduled fee (seen up to several % on DLMM and DAMM v2 pools in the Jupiter benchmark) costs the trader
   * just like impact does, while the impact measure cancels it.
   */
  costPct?: number;
  /** Where the impact came from, named in the reason text ("Jupiter quote" or "model"). */
  impactSource?: "jupiter" | "model";
  sizeUsd?: number;
  maxSizeUsd?: number;
  /** Which cap set maxSizeUsd (for the reason text). */
  binding?: "kelly" | "impact";
  /** The empirical Kelly fraction is 0 because no positive edge held historically for pools like this one. */
  noEdge?: boolean;
  poolState?: PoolLiveState;
  /** CoinGecko-based depth warnings when no Jupiter quote could check the depth: CAUTION "depth unverified". */
  depthUnverified?: string[];
  /** The pool's own $1 round trip on Jupiter lost > 20%: CAUTION (the reserve is not tradable depth on this pool). */
  probePathological?: { feePct: number | null };
}

/** v3 learned depth as the no-Jupiter fallback for liquid tokens. Off: it lost to the single-pool model on clean held-out tokens. */
export const LEARNED_DEPTH_AS_FALLBACK = false;
/** Token-wide model as the no-Jupiter fallback. Off (Shin, 2026-12-08): on the 43 clean held-out tokens it is slightly worse than
 * the single-pool model in every group (liquid median |log ratio| 0.23 vs 0.19), so the single-pool model is the fallback. */
export const TOKEN_WIDE_AS_FALLBACK = false;

export const NO_EDGE_NOTE =
  "Sizing note: no positive edge found historically for pools like this (empirical Kelly 0, max size $0); any size is speculation. The verdict above reflects this pool's own risk, not expected profit.";

/** Human-readable state, e.g. "inactive: no day with >= $100 volume since 2026-11-17". */
export function poolStateText(s: PoolLiveState): string {
  const vol = usd0(s.minActiveVolumeUsd);
  if (s.status === "dead") {
    if (s.cause === "crash") return `crashed more than 95% from its peak with no recovery${s.sinceT ? ` (since ${ymd(s.sinceT)})` : ""}`;
    if (s.cause === "inactive") {
      if (s.lastActiveT === null) return `inactive: no day with >= ${vol} volume in the candles checked (up to ${s.windowDays} days)`;
      return `inactive: no day with >= ${vol} volume for ${s.daysSilent} days (dead since ${ymd(s.sinceT ?? s.lastActiveT + DAY)})`;
    }
    return `${s.cause ?? "dead"}${s.sinceT ? ` since ${ymd(s.sinceT)}` : ""}`;
  }
  if (s.status === "crashed") return `crashed more than 95% from its all-time peak${s.sinceT ? ` on ${ymd(s.sinceT)}` : ""} with no recovery above 10%, but still trading`;
  if (s.status === "migrated") return `bonding curve went silent ${s.daysSilent} days ago after apparently filling: trading likely moved to another pool`;
  if (s.status === "silent") return `no day with >= ${vol} volume for ${s.daysSilent} day${s.daysSilent === 1 ? "" : "s"}${s.lastActiveT ? ` (last on ${ymd(s.lastActiveT - DAY)})` : ""}`;
  return "active";
}

/** Verdict and the reason for every rule that fired (block beats caution). Single source of truth. */
export function assessVerdict(x: VerdictInput): { verdict: RiskCard["verdict"]; reasons: string[] } {
  const { block, caution } = RISK_THRESHOLDS;
  const blocks: string[] = [];
  const cautions: string[] = [];
  const st = x.poolState;
  if (st?.status === "dead") blocks.push(`BLOCK: pool already dead/inactive by the app's own rule (${poolStateText(st)})`);
  // A number we cannot compute (e.g. impact of an infinite size) must never read as merely "caution".
  if (x.p7d !== null && !Number.isFinite(x.p7d)) blocks.push("BLOCK: death probability could not be computed");
  if (!Number.isFinite(x.priceImpactPct)) blocks.push("BLOCK: price impact could not be computed");
  // The model is trained on pool-days that are not dead by the rule (point-in-time), so for a pool that is dead
  // (BLOCK above) or crashed-but-trading (CAUTION below) its probabilities are out of sample and do not set the verdict.
  const outOfSample = st?.status === "dead" || st?.status === "crashed";
  const p = !outOfSample && x.p7d !== null && Number.isFinite(x.p7d) ? x.p7d : null;
  const src = x.impactSource === "jupiter" ? " (Jupiter quote)" : x.impactSource === "model" ? " (model estimate)" : "";
  const imp = Number.isFinite(x.priceImpactPct) ? x.priceImpactPct : null;
  if (p !== null && p >= block.p7d) blocks.push(`BLOCK: P(death 7d) ${(p * 100).toFixed(1)}% >= ${block.p7d * 100}%`);
  if (imp !== null && imp > block.priceImpactPct) blocks.push(`BLOCK: price impact ${imp.toFixed(2)}%${src} > ${block.priceImpactPct}%`);
  if (p !== null && p < block.p7d && p >= caution.p7d) cautions.push(`CAUTION: P(death 7d) ${(p * 100).toFixed(1)}% >= ${caution.p7d * 100}%`);
  if (imp !== null && imp <= block.priceImpactPct && imp > caution.priceImpactPct) cautions.push(`CAUTION: price impact ${imp.toFixed(2)}%${src} > ${caution.priceImpactPct}%`);
  // All-in cost: only when the impact rule did not already fire at the same level (the cost includes the impact).
  const cost = x.costPct !== undefined && Number.isFinite(x.costPct) ? x.costPct : null;
  if (cost !== null && cost > block.costPct && !(imp !== null && imp > block.priceImpactPct))
    blocks.push(`BLOCK: all-in cost ${cost.toFixed(2)}%${src} (fee + impact) > ${block.costPct}%`);
  else if (cost !== null && cost > caution.costPct && cost <= block.costPct && !(imp !== null && imp > caution.priceImpactPct))
    cautions.push(`CAUTION: all-in cost ${cost.toFixed(2)}%${src} (fee + impact) > ${caution.costPct}%`);
  if (x.depthUnverified?.length) cautions.push(`CAUTION: depth unverified: ${x.depthUnverified.join("; ")}, and no Jupiter quote could check it`);
  if (x.probePathological)
    cautions.push(
      `CAUTION: a $1 round trip on this pool itself lost ${x.probePathological.feePct != null ? `${(100 - (1 - x.probePathological.feePct / 100) ** 2 * 100).toFixed(0)}%` : "more than 20%"}: its reported reserve is not tradable depth`,
    );
  if (st?.status === "migrated") cautions.push(`CAUTION: ${poolStateText(st)}`);
  if (st?.status === "crashed") cautions.push(crashedReason(st));
  if (st?.status === "silent" && st.daysSilent >= SILENT_CAUTION_DAYS) {
    // Both-major pools have no death model (p7d null): state the inactivity only.
    cautions.push(
      x.p7d === null
        ? `CAUTION: pool silent, ${poolStateText(st)}`
        : `CAUTION: pool silent, ${poolStateText(st)}` +
            (x.p30d != null && Number.isFinite(x.p30d) ? `; P(death 30d) ${(x.p30d * 100).toFixed(1)}% (silence counts toward the 14-day inactivity rule)` : ""),
    );
  }
  // Oversized order: larger than the empirical Kelly / impact cap recommends. With no historical edge the Kelly cap is $0.
  if (x.sizeUsd !== undefined && x.maxSizeUsd !== undefined && x.sizeUsd > x.maxSizeUsd && st?.status !== "dead") {
    // No historical edge (empirical Kelly 0) is shown as a note (NO_EDGE_NOTE in caveats), not a verdict change:
    // the verdict reflects the pool's own risk (death, cost, state). Shin chose this on 2026-12-08.
    if (x.noEdge && x.binding !== "impact") {
      /* note only */
    } else {
      const cap = x.binding === "impact" ? `the ${SIZING_ASSUMPTIONS.maxImpactPct}% price-impact cap` : "the empirical Kelly cap";
      cautions.push(`CAUTION: size ${usd0(x.sizeUsd)} above ${cap} of ${usd0(x.maxSizeUsd)}`);
    }
  }
  if (blocks.length) return { verdict: "block", reasons: [...blocks, ...cautions] };
  if (cautions.length) return { verdict: "caution", reasons: cautions };
  return { verdict: "ok", reasons: [] };
}

export function verdictFor(p7d: number | null, priceImpactPct: number, sizeUsd?: number, maxSizeUsd?: number): RiskCard["verdict"] {
  return assessVerdict({ p7d, priceImpactPct, sizeUsd, maxSizeUsd }).verdict;
}

export interface HistoryCoverage {
  fromT: number;
  complete: boolean;
}

/**
 * Point-in-time dead / silent check with the same detector and config as training and Autopsy
 * (poolDeath + COINGECKO_DEATH_CONFIG), on the candles the card fetched (closed daily bars, t = bar close).
 * A pool with no active day in the fetched window that has existed for more than maxInactiveDays (from createdAt)
 * is dead by the inactivity rule even if its first fetched candle is recent (its last active day, if any, is older).
 * A pool dead by the crash rule that is still actively trading (ACTIVE_TRADING, with rec.volume24hUsd) is "crashed".
 * `windowDays` is the number of days the candles cover, or pass `coverage` to derive it.
 */
export function livePoolState(rec: PoolRecord, now: number, windowDays: number, coverage?: HistoryCoverage): PoolLiveState {
  const minV = COINGECKO_DEATH_CONFIG.minActiveVolumeUsd ?? 0;
  let lastActiveT: number | null = null;
  for (let i = rec.candles.length - 1; i >= 0; i--) {
    if (!(rec.candles[i].v < minV)) {
      lastActiveT = rec.candles[i].t;
      break;
    }
  }
  const firstT = rec.candles.length ? rec.candles[0].t : now;
  const daysSilent = Math.max(0, Math.floor((now - (lastActiveT ?? firstT)) / DAY));
  let activeDaysLast7 = 0;
  for (const c of rec.candles) if (c.t <= now && c.t > now - ACTIVE_TRADING.lastDays * DAY && !(c.v < minV)) activeDaysLast7++;
  const volume24hUsd = Number.isFinite(rec.volume24hUsd) ? rec.volume24hUsd : 0;
  const base = {
    lastActiveT,
    daysSilent,
    minActiveVolumeUsd: minV,
    windowDays: coverage ? Math.max(0, Math.floor((now - coverage.fromT) / DAY)) : windowDays,
    ...(coverage ? { historyFromT: coverage.fromT, historyComplete: coverage.complete } : {}),
    activity: { activeDaysLast7, volume24hUsd },
  };
  const d = rec.candles.length ? poolDeath(rec, { asOf: now, config: COINGECKO_DEATH_CONFIG }) : null;
  if (d?.died) {
    const trading = activeDaysLast7 >= ACTIVE_TRADING.minActiveDays && volume24hUsd >= ACTIVE_TRADING.minVolume24hUsd;
    if (d.cause === "crash" && trading) return { status: "crashed", cause: "crash", sinceT: d.deathT, sinceOnOrBefore: false, ...base };
    return { status: "dead", cause: d.cause, sinceT: d.deathT, sinceOnOrBefore: d.cause === "inactive" && lastActiveT === null, ...base };
  }
  const maxInactive = COINGECKO_DEATH_CONFIG.maxInactiveDays ?? DEFAULT_DEATH_CONFIG.maxInactiveDays;
  if (lastActiveT === null && rec.candles.length && now - poolStartT(rec) > maxInactive * DAY) {
    // Never active in the window, and the pool is older than the inactivity limit: its last active day (if any) is older.
    return { status: "dead", cause: "inactive", sinceT: null, sinceOnOrBefore: true, ...base };
  }
  if (d?.migrated) return { status: "migrated", cause: null, sinceT: null, sinceOnOrBefore: false, ...base };
  return { status: daysSilent >= 1 ? "silent" : "active", cause: null, sinceT: null, sinceOnOrBefore: false, ...base };
}

/** Major quote assets (wSOL, USDC, USDT): they sit on the quote side of most pools, so a mint lookup is meaningless. */
export const MAJOR_QUOTE_MINTS: ReadonlyMap<string, string> = new Map([
  ["So11111111111111111111111111111111111111112", "SOL (wrapped SOL)"],
  ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "USDC"],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USDT"],
]);
const STABLE_OR_SOL: ReadonlySet<string> = new Set(MAJOR_QUOTE_MINTS.keys());

export class NotFoundError extends Error {}

/**
 * Default trade size and bankroll for the API and the Blink ($25 on $1,000). The size is checked against the empirical
 * Kelly cap: for a bucket with no replicated historical edge the cap is $0, so any size reads CAUTION.
 */
export const DEFAULT_SIZE_USD = 25;
export const DEFAULT_BANKROLL_USD = 1000;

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
async function resolvePool(id: string): Promise<{ pool: PoolRecord; via: "pool" | "token"; market?: PoolMarketFields; tokenPools?: TokenPoolInput[] }> {
  const major = majorQuoteAssetMessage(id);
  if (major) throw new BadInputError(major);
  const client = getClient();
  try {
    const r = await client.getPool(NETWORK, id, { ttlSec: 60 });
    return { pool: mapPool(r.data, NETWORK, indexIncluded(r.included)), via: "pool", market: poolMarketFields(r.data) };
  } catch (e) {
    if (!(e instanceof CoinGeckoError) || (e.status !== 404 && e.status !== 400)) throw e;
  }
  let tp;
  try {
    tp = await cachedTokenPools(NETWORK, id);
  } catch (e) {
    if (e instanceof CoinGeckoError && (e.status === 404 || e.status === 400)) throw new NotFoundError(`No Solana pool or token found for ${id}`);
    throw e;
  }
  const idx = indexIncluded(tp.included);
  const pools = (tp.data ?? []).map((p) => mapPool(p, NETWORK, idx));
  if (!pools.length) throw new NotFoundError(`No Solana pools found for token ${id}`);
  const pool = pickBasePool(pools, id);
  if (!pool) throw new NotFoundError(`No Solana pool found with token ${id} as its base token; enter a specific pool address instead.`);
  const raw = (tp.data ?? []).find((p) => p.attributes.address === pool.address);
  return { pool, via: "token", ...(raw ? { market: poolMarketFields(raw) } : {}), tokenPools: tokenPoolInputs(tp, NETWORK) };
}

export interface RiskCardResponse {
  card: RiskCard;
  baseToken: { address: string; symbol: string };
  resolvedFrom: "pool" | "token";
  sizeUsd: number;
  bankrollUsd: number;
  /** kellyUsd null: no Kelly cap applies (both-major pool), only the impact cap. */
  kelly: { fraction: number; kellyUsd: number | null; impactCapUsd: number; binding: "kelly" | "impact" };
  assumptions: typeof SIZING_ASSUMPTIONS;
  sizing: RiskCardSizing;
  thresholds: typeof RISK_THRESHOLDS;
  caveats: string[];
  live: { candles: number; asOf: number; latencyMs?: { total: number; jupiter: number | null; tokenPools?: number | null } };
  /** The raw Jupiter quote the card used (requested size, SOL -> token), for the paper trade and the optional mainnet swap. */
  jupiterQuote: JupQuoteRaw | null;
}

/** Cost caveat: what the verdict's cost number is, and whether Jupiter agrees with the model. */
export function costCaveats(card: Pick<RiskCard, "costSource" | "modelCost" | "jupiter" | "priceImpactPct" | "tokenCost" | "modelBasis" | "learnedCost">): string[] {
  const m = card.modelCost;
  const j = card.jupiter;
  const t = card.tokenCost ?? null;
  const l = card.learnedCost ?? null;
  const lBand = l ? `${l.impactBandPct[0].toFixed(2)}-${l.impactBandPct[1].toFixed(2)}%` : "";
  const lEst = l
    ? `learned-depth estimate ${l.priceImpactPct.toFixed(2)}% (${Math.round(l.bandLevel * 100)}% band ${lBand}; effective depth ${l.depthMultiple.toFixed(2)}x the deepest pool's reserve` +
      `${l.applies ? "" : "; reference only: worse than the single-pool model on clean held-out tokens"})`
    : "";
  if (!m) return [];
  const tBand = t ? `${t.impactBandPct[0].toFixed(2)}-${t.impactBandPct[1].toFixed(2)}%` : "";
  const tEst = t ? `token-wide estimate over all ${t.venues} pool${t.venues === 1 ? "" : "s"} ${t.priceImpactPct.toFixed(2)}% (${Math.round(t.bandLevel * 100)}% band ${tBand})` : "";
  const band = `${m.impactBandPct[0].toFixed(2)}-${m.impactBandPct[1].toFixed(2)}%`;
  const est = `model estimate ${m.priceImpactPct.toFixed(2)}% (${Math.round(m.bandLevel * 100)}% band ${band}; ${m.family} fit on live Jupiter quotes, see docs/METHODOLOGY.md)`;
  const out: string[] = [];
  if (card.costSource === "jupiter" && j) {
    out.push(
      `Price impact and the impact cap come from live Jupiter quotes (best route, ${j.inputSymbol} -> token, ` +
        `${j.impactMethod === "jupiter-field" ? "impact from Jupiter's own priceImpactPct, which includes fees, because no $1 quote came back" : "impact measured against a $1 quote on the same DEXes"}); single-pool ${est}${t ? `; ${tEst}` : ""}${l ? `; ${lEst}` : ""}.`,
    );
    // Divergence: Jupiter vs the band of the fallback model (learned depth, token-wide, or single-pool).
    if (card.modelBasis === "learned-depth" && l) {
      if (j.withinLearnedBand === false)
        out.push(
          `On-chain depth differs from the learned-depth estimate: Jupiter's impact ${j.priceImpactPct.toFixed(2)}% is outside its ${Math.round(l.bandLevel * 100)}% band (${lBand}).`,
        );
    } else if (t && card.modelBasis === "token-wide" ? j.withinTokenBand === false : !j.withinModelBand)
      out.push(
        t && card.modelBasis === "token-wide"
          ? `On-chain depth differs from the token-wide estimate: Jupiter's impact ${j.priceImpactPct.toFixed(2)}% is outside the ${Math.round(t.bandLevel * 100)}% band over all ${t.venues} pools (${tBand}). ` +
              "Jupiter may route through venues CoinGecko does not list, or a pool's liquidity sits in a narrow price range."
          : `On-chain depth differs from the TVL-based estimate: Jupiter's impact ${j.priceImpactPct.toFixed(2)}% is outside the model's ${Math.round(m.bandLevel * 100)}% band (${band}). ` +
              "Jupiter may route through other pools, or the pool's liquidity sits in a narrow price range.",
      );
  } else if (l && card.modelBasis === "learned-depth") {
    out.push(
      `No live Jupiter quote (no route, error or timeout): price impact and the impact cap are the ${lEst}: the deepest pool's calibrated curve on an ` +
        `effective depth learned from Jupiter quotes for liquid tokens (see docs/METHODOLOGY.md, "Learned depth"); single-pool ${est}${t ? `; ${tEst}` : ""}.`,
    );
  } else if (t && card.modelBasis === "token-wide") {
    out.push(
      `No live Jupiter quote (no route, error or timeout): price impact and the impact cap are the ${tEst}: the order split across the token's pools ` +
        `${t!.venues > 1 && t!.secondaryWeight !== 1 ? `(pools other than the deepest at a fitted ${t!.secondaryWeight}x of their listed reserve) ` : ""}` +
        `see docs/METHODOLOGY.md, "Token-wide impact"; single-pool ${est}${l ? `; ${lEst}` : ""}.`,
    );
  } else {
    out.push(
      `No live Jupiter quote (no route, error or timeout): price impact and the impact cap are the ${est}. ` +
        "Concentrated-liquidity pools can deviate a lot from a TVL-based estimate, especially for trades above about 1% of TVL." +
        (t || l ? ` For reference only (less accurate on clean held-out tokens): ${[t ? tEst : "", l ? lEst : ""].filter(Boolean).join("; ")}.` : ""),
    );
  }
  return out;
}

/** Days of daily candles in the card's feature window (rec.candles). Features use the full history when it is given. */
export const LIVE_WINDOW_DAYS = 100;

export const BOTH_MAJOR_CAVEAT =
  "Both sides of this pool are majors/stablecoins (SOL, USDC, USDT): the death model was trained on risky tokens only, so death " +
  "probabilities are not applicable here (shown as n/a; LP Lab uses 0). The verdict is based on trading cost and size only.";

/** Both sides are SOL / USDC / USDT. */
export function isBothMajor(pool: Pick<PoolRecord, "baseToken" | "quoteToken">): boolean {
  return STABLE_OR_SOL.has(pool.baseToken.address) && STABLE_OR_SOL.has(pool.quoteToken.address);
}

export interface AssembleInput {
  /** Pool with prepared candles (closed daily bars, t = bar close) and optional security; candles = feature window. */
  rec: PoolRecord;
  /** Longer candle history for the dead / silent check (defaults to rec.candles). */
  historyCandles?: PoolRecord["candles"];
  /** What historyCandles cover (sets poolState.windowDays / historyFromT / historyComplete). */
  coverage?: HistoryCoverage;
  target: { address: string; symbol: string };
  via: "pool" | "token";
  now: number;
  sizeUsd: number;
  bankrollUsd: number;
  model: SurvivalModel;
  dataVersion: string;
  windowDays?: number;
  securityMissing?: boolean;
  /** Live Jupiter cost for the requested size (null / absent: the calibrated model is used). */
  jupiter?: JupiterCost | null;
  /** Why `jupiter` is null (shown on the card). */
  jupiterUnavailableReason?: string;
  /** Jupiter quotes on the pool itself: measured fee, pathological check, depth anchor. */
  probe?: PoolProbe | null;
  /** CoinGecko market fields of the pool (depth check; token price for the pump.fun curve). */
  market?: PoolMarketFields;
  calibration?: ImpactCalibration;
  /** CoinGecko's pools for the target token (token-wide model); null / absent when the list was unavailable. */
  tokenPools?: TokenPoolInput[] | null;
  /** Why tokenPools is null (shown on the card). */
  tokenPoolsUnavailableReason?: string;
  tokenCalibration?: TokenImpactCalibration;
  learnedCalibration?: LearnedDepthCalibration;
}

/** Pure part of the card: features, model, cost, Kelly, dead/silent check, verdict and caveats. */
export function assembleRiskCard(x: AssembleInput): RiskCardResponse {
  const { rec, now, sizeUsd, bankrollUsd, model } = x;
  // Features on the full fetched history, as in training (all candles <= t): the drawdown and days-since-peak features
  // need the all-time peak; the 7-day and 24h features only read the last week, so the window does not change them.
  const features = computeFeatures(x.historyCandles ? { ...rec, candles: x.historyCandles } : rec, now);
  const bothMajor = isBothMajor(rec);
  const death = bothMajor ? null : predictDeath(model, features);
  const poolState = livePoolState(x.historyCandles ? { ...rec, candles: x.historyCandles } : rec, now, x.windowDays ?? LIVE_WINDOW_DAYS, x.coverage);
  // Cost: the live Jupiter quote when available (executable), else the model calibrated on Jupiter quotes.
  const cal = x.calibration ?? IMPACT_CALIBRATION;
  // Model cost: the fee measured on the pool when the probe has one (else CoinGecko's fee tier, else the DEX default), the
  // family curve scaled through the probe's quote on the pool, or the exact pump.fun curve with CoinGecko's token price.
  const probe = x.probe && !x.probe.pathological ? x.probe : null;
  const targetIsBase = !isBothMajor(rec) && !STABLE_OR_SOL.has(rec.baseToken.address);
  const tokenPriceUsd = (targetIsBase ? x.market?.basePriceUsd : x.market?.quotePriceUsd) ?? undefined;
  const feePct = probe?.feePct != null ? probe.feePct : rec.feeTierPct;
  const mc = calibratedCost(sizeUsd, rec.reserveUsd, rec.dex, cal, {
    ...(feePct !== undefined ? { feePct } : {}),
    ...(probe?.anchor ? { anchor: probe.anchor } : {}),
    ...(tokenPriceUsd ? { tokenPriceUsd } : {}),
    volume24hUsd: rec.volume24hUsd,
  });
  const modelCap =
    mc.depthModel === "pool-anchored" && probe?.anchor
      ? maxSizeFromAnchor(probe.anchor.sizeUsd, probe.anchor.impactPct, SIZING_ASSUMPTIONS.maxImpactPct, familyParams(cal, mc.family).p.buy.b)
      : calibratedMaxSizeForImpact(rec.reserveUsd, SIZING_ASSUMPTIONS.maxImpactPct, rec.dex, cal, rec.volume24hUsd);
  // Depth check from CoinGecko fields alone (FDV is the base token's: only used when the token is the base side).
  const dc = depthCheck({ reserveUsd: rec.reserveUsd, volume24hUsd: rec.volume24hUsd, dex: rec.dex, fdvUsd: targetIsBase ? x.market?.fdvUsd : null, chg24: x.market?.chg24Pct });
  const fee = mc.feePct;
  const j = x.jupiter ?? null;
  // Token-wide model: the order split across all of the token's pools (the card's own pool included), paid in SOL (USDC for SOL).
  const tcal = x.tokenCalibration ?? TOKEN_IMPACT_CALIBRATION;
  const targetMint = x.target.address;
  const ldc = x.learnedCalibration ?? LEARNED_DEPTH_CALIBRATION;
  let tokenCost: RiskCard["tokenCost"] = null;
  let learnedCost: RiskCard["learnedCost"] = null;
  if (x.tokenPools) {
    const own: TokenPoolInput = {
      address: rec.address,
      dex: rec.dex,
      reserveUsd: rec.reserveUsd,
      volume24hUsd: rec.volume24hUsd,
      baseMint: rec.baseToken.address,
      quoteMint: rec.quoteToken.address,
      ...(rec.feeTierPct !== undefined ? { feeTierPct: rec.feeTierPct } : {}),
      fdvUsd: x.market?.fdvUsd ?? null,
      chg24Pct: x.market?.chg24Pct ?? null,
    };
    // The card's pool uses the fee measured on it when the probe has one (CoinGecko reports no fee tier for most pools).
    const pools = (x.tokenPools.some((p) => p.address === rec.address) ? x.tokenPools : [own, ...x.tokenPools]).map((p) =>
      p.address === rec.address && probe?.feePct != null ? { ...p, feeTierPct: probe.feePct } : p,
    );
    const inputMint = targetMint === SOL_MINT ? USDC_MINT_ADDR : SOL_MINT;
    const { venues, dropped } = tokenVenues(pools, targetMint, inputMint, cal, {
      minReserveUsd: tcal.minReserveUsd,
      majorHopPct: tcal.majorHopPct,
      otherHopPct: tcal.otherHopPct,
      otherQuote: tcal.otherQuote,
      ...(tcal.minShareOfDeepest !== undefined ? { minShareOfDeepest: tcal.minShareOfDeepest } : {}),
    });
    const tc = tokenWideCost(sizeUsd, venues, cal, tcal, "buy");
    if (tc)
      tokenCost = {
        venues: tc.venues,
        droppedVenues: dropped.length,
        priceImpactPct: tc.impactPct,
        impactBandPct: tc.impactBandPct,
        slippagePct: tc.allInPct,
        bandLevel: tc.bandLevel,
        depthMultiplier: tc.depthMultiplier,
        secondaryWeight: tcal.secondaryWeight ?? 1,
        impactCapUsd: tokenWideMaxSize(SIZING_ASSUMPTIONS.maxImpactPct, venues, cal, tcal),
        split: tc.split.slice(0, 5),
        calibration: tc.calibration,
      };
    // Learned depth (impact model v3): the deepest venue's curve on an effective depth from the pool list's features (no
    // extra request: the list is already here). The card's own pool joins the list without activity fields.
    const f = depthFeatures(pools, targetMint, inputMint, cal, ldc.rules, now);
    if (f) {
      const lc = learnedDepthCost(sizeUsd, f, ldc, cal, "buy");
      learnedCost = {
        priceImpactPct: lc.impactPct,
        impactBandPct: lc.impactBandPct,
        slippagePct: (1 - (1 - fee / 100) * (1 - lc.impactPct / 100)) * 100,
        bandLevel: lc.bandLevel,
        depthUsd: lc.depthUsd,
        depthMultiple: lc.depthMultiple,
        deepestReserveUsd: lc.deepestReserveUsd,
        deepestDex: lc.deepestDex,
        venues: lc.venues,
        impactCapUsd: learnedDepthMaxSize(SIZING_ASSUMPTIONS.maxImpactPct, f, ldc, cal),
        // Reference only (2026-12-08): on clean held-out tokens v3 is worse than the single-pool model even above the
        // liquid-token gate (median |log ratio| 0.29 vs 0.19; at $100k 0.41 vs 0.15), so it is never the fallback.
        applies: LEARNED_DEPTH_AS_FALLBACK && learnedDepthApplies(f, ldc),
        calibration: lc.calibration,
      };
    }
  }
  // Fallback cost without Jupiter: the single-pool model, the best of the three on clean held-out tokens. The token-wide and
  // learned-depth estimates are shown for reference; each is the fallback only if its switch above is on
  // (docs/METHODOLOGY.md, "Clean held-out"). With Jupiter, the verdict uses Jupiter.
  const modelBasis: RiskCard["modelBasis"] = learnedCost?.applies ? "learned-depth" : TOKEN_WIDE_AS_FALLBACK && tokenCost ? "token-wide" : "single-pool";
  const fb = modelBasis === "learned-depth" ? learnedCost! : modelBasis === "token-wide" ? tokenCost! : null;
  const fbImpact = fb ? fb.priceImpactPct : mc.impactPct;
  const fbSlippage = fb ? fb.slippagePct : mc.slippagePct;
  const fbCap = fb ? fb.impactCapUsd : modelCap;
  const priceImpactPct = j ? j.priceImpactPct : fbImpact;
  // Jupiter's all-in cost needs a token USD price; without one, apply the model fee to Jupiter's impact.
  const slippagePct = j ? (j.slippagePct ?? (1 - (1 - fee / 100) * (1 - j.priceImpactPct / 100)) * 100) : fbSlippage;
  const impactCapUsd = j && j.impactCapUsd !== null ? j.impactCapUsd : fbCap;
  // Sizing: the empirical Kelly fraction of the pool's bucket (0 for a dead pool, none for a both-major pool), capped by impact.
  const sizing = poolState.status === "dead"
    ? sizingSummary({ status: "dead" })
    : !death
      ? sizingSummary({ status: "not-applicable" })
      : sizingSummary({ ageDays: features.ageDays, volume24hUsd: Math.expm1(features.logVolume24hUsd), p7d: death.p7d });
  const kellyFraction = sizing.fraction;
  const kellyUsd = kellyFraction === null ? Number.POSITIVE_INFINITY : kellyFraction * Math.max(0, bankrollUsd);
  const binding: "kelly" | "impact" = impactCapUsd < kellyUsd ? "impact" : "kelly";
  const kelly = {
    fraction: kellyFraction ?? 0,
    kellyUsd: Number.isFinite(kellyUsd) ? kellyUsd : null,
    impactCapUsd,
    binding,
    maxSizeUsd: Math.max(0, Math.min(kellyUsd, impactCapUsd)),
  };
  const v = assessVerdict({
    p7d: death ? death.p7d : null,
    p30d: death ? death.p30d : null,
    priceImpactPct,
    costPct: slippagePct,
    impactSource: j ? "jupiter" : "model",
    sizeUsd,
    maxSizeUsd: kelly.maxSizeUsd,
    binding: kelly.binding,
    noEdge: kellyFraction === 0,
    poolState,
    depthUnverified: dc.suspect && !j && !x.probe ? dc.reasons : undefined,
    probePathological: x.probe?.pathological ? x.probe : undefined,
  });
  const card: RiskCard = {
    pool: { address: rec.address, name: rec.name, dex: rec.dex, reserveUsd: rec.reserveUsd },
    features,
    death,
    poolState,
    slippagePct,
    priceImpactPct,
    feePct: fee,
    maxSizeUsd: kelly.maxSizeUsd,
    sizing,
    costSource: j ? "jupiter" : "model",
    tokenCost,
    ...(tokenCost ? {} : { tokenCostUnavailableReason: x.tokenPoolsUnavailableReason ?? "the token's pool list was not available" }),
    learnedCost,
    modelBasis,
    modelCost: {
      family: mc.family,
      familyFit: mc.familyFit,
      feePct: mc.feePct,
      priceImpactPct: mc.impactPct,
      slippagePct: mc.slippagePct,
      impactBandPct: mc.impactBandPct,
      slippageBandPct: mc.slippageBandPct,
      bandLevel: mc.bandLevel,
      impactCapUsd: modelCap,
      calibration: cal.version,
      depthModel: mc.depthModel,
      feeMeasured: mc.feeMeasured && probe?.feePct != null,
      depthWarnings: dc.reasons,
    },
    jupiter: j
      ? {
          inputSymbol: j.inputSymbol,
          inAmount: j.quote.inAmount,
          outAmount: j.quote.outAmount,
          priceImpactPct: j.priceImpactPct,
          jupiterFieldImpactPct: j.jupiterFieldImpactPct,
          impactMethod: j.impactMethod,
          slippagePct: j.slippagePct,
          routeLabels: j.routeLabels,
          impactCapUsd: j.impactCapUsd,
          impactCapMethod: j.impactCapMethod,
          withinModelBand: j.priceImpactPct >= mc.impactBandPct[0] - 1e-9 && j.priceImpactPct <= mc.impactBandPct[1] + 1e-9,
          ...(tokenCost ? { withinTokenBand: j.priceImpactPct >= tokenCost.impactBandPct[0] - 1e-9 && j.priceImpactPct <= tokenCost.impactBandPct[1] + 1e-9 } : {}),
          ...(learnedCost ? { withinLearnedBand: j.priceImpactPct >= learnedCost.impactBandPct[0] - 1e-9 && j.priceImpactPct <= learnedCost.impactBandPct[1] + 1e-9 } : {}),
          quotes: j.quotes,
          latencyMs: j.latencyMs,
        }
      : null,
    ...(j ? {} : { jupiterUnavailableReason: x.jupiterUnavailableReason ?? "No live Jupiter quote" }),
    poolProbe: x.probe ? { feePct: x.probe.feePct, pathological: x.probe.pathological, anchor: x.probe.anchor, quotes: x.probe.quotes, latencyMs: x.probe.latencyMs } : null,
    verdict: v.verdict,
    verdictReasons: v.reasons,
    dataVersion: x.dataVersion,
    modelVersion: model.modelVersion,
  };
  const caveats: string[] = [];
  if (poolState.status === "dead") {
    caveats.push(
      `This pool is already dead by the app's own rule (${poolStateText(poolState)}). The model's probabilities describe pools that are still alive and do not apply.`,
    );
  } else if (poolState.status === "crashed") {
    caveats.push(
      `By the app's own death rule this pool died in a crash (${poolStateText(poolState)}). It still trades actively, so the card shows ` +
        "CAUTION instead of BLOCK. The model was trained only on pool-days when the pool was not dead by the rule, so its probabilities for this pool are out of sample.",
    );
  } else if (poolState.status === "silent" || poolState.status === "migrated") caveats.push(bothMajor ? SILENT_NO_MODEL_CAVEAT : SILENT_POOL_CAVEAT);
  if (bothMajor) caveats.push(BOTH_MAJOR_CAVEAT);
  if (kellyFraction === 0 && poolState.status !== "dead") caveats.push(NO_EDGE_NOTE);
  caveats.push(...costCaveats(card));
  if (x.securityMissing) caveats.push("Token security data was unavailable (holder concentration and authority flags; the death model does not use them).");
  if (rec.candles.length < 8) caveats.push("Fewer than 8 daily candles: return and volatility features are weak.");
  return {
    card,
    baseToken: x.target,
    resolvedFrom: x.via,
    sizeUsd,
    bankrollUsd,
    kelly: { fraction: kelly.fraction, kellyUsd: kelly.kellyUsd, impactCapUsd: kelly.impactCapUsd, binding: kelly.binding },
    assumptions: SIZING_ASSUMPTIONS,
    sizing,
    thresholds: RISK_THRESHOLDS,
    caveats,
    live: { candles: rec.candles.length, asOf: now },
    jupiterQuote: j ? j.quote : null,
  };
}

export async function buildLiveRiskCard(
  id: string,
  sizeUsd: number,
  bankrollUsd: number,
  model: SurvivalModel,
  dataVersion: string,
): Promise<RiskCardResponse> {
  const t0 = Date.now();
  const client = getClient();
  const { pool, via, market, tokenPools: resolvedPools } = await resolvePool(id);
  // The token being evaluated: the requested mint if given, else the non-SOL/stable side.
  let target = pool.baseToken;
  let side: "base" | "quote" = "base";
  if (via === "pool" && STABLE_OR_SOL.has(pool.baseToken.address) && !STABLE_OR_SOL.has(pool.quoteToken.address)) {
    target = pool.quoteToken;
    side = "quote";
  }

  const now = Math.floor(Date.now() / 1000);
  const hc = getHistoryClient();
  const fetchPage = async (before: number | undefined) =>
    (await hc.getPoolOhlcv(NETWORK, pool.address, "day", { token: side, limit: 1000, maxPages: 1, toTs: before, ttlSec: 300 })).candles;
  const cal = IMPACT_CALIBRATION;
  const tJ = Date.now();
  let jupiterMs: number | null = null;
  const jdiag: { reason?: string } = {};
  // SOL price for sizing the pool probe: CoinGecko's price of the pool's SOL side (no extra request).
  const solUsd = pool.quoteToken.address === SOL_MINT ? market?.quotePriceUsd : pool.baseToken.address === SOL_MINT ? market?.basePriceUsd : 1;
  // The token's pools for the token-wide model (10-minute cache; already fetched when the card was asked for a token mint).
  let tokenPoolsMs: number | null = null;
  let tokenPoolsFailed = false;
  const tTP = Date.now();
  const tokenPoolsP: Promise<TokenPoolInput[] | null> = resolvedPools
    ? Promise.resolve(resolvedPools)
    : cachedTokenPools(NETWORK, target.address)
        .then((r) => tokenPoolInputs(r, NETWORK))
        .catch(() => ((tokenPoolsFailed = true), null))
        .finally(() => (tokenPoolsMs = Date.now() - tTP));
  const [ohlcv, security, jupiter, probe] = await Promise.all([
    // Full daily history back to pool creation (paged, capped, older pages cached), so an old crash is seen.
    fetchPoolHistory(`${pool.address}|${side}`, pool.createdAt, now, fetchPage),
    client.getSecurity(NETWORK, target.address).catch(() => undefined),
    // Live Jupiter quotes (in parallel with CoinGecko; bounded requests and time; null on any failure).
    jupiterEnabled()
      ? fetchJupiterCost({
          tokenMint: target.address,
          sizeUsd,
          maxImpactPct: SIZING_ASSUMPTIONS.maxImpactPct,
          modelB: familyParams(cal, dexFamilyFromCoinGecko(pool.dex)).p.buy.b,
          modelCapUsd: calibratedMaxSizeForImpact(pool.reserveUsd, SIZING_ASSUMPTIONS.maxImpactPct, pool.dex, cal, pool.volume24hUsd),
          diag: jdiag,
        }).then((r) => ((jupiterMs = Date.now() - tJ), r))
      : Promise.resolve(null),
    // Quotes on the pool itself (fee, pathological check, depth anchor): 3 Jupiter quotes, null on any failure.
    jupiterEnabled() && solUsd ? probePool(pool, JUPITER_DEX_LABELS[pool.dex], solUsd).catch(() => null) : Promise.resolve(null),
  ]);
  // The token-wide estimate is optional: wait at most TOKEN_POOLS_GRACE_MS beyond the card's other requests (an uncached
  // CoinGecko token -> pools lookup can take ~2 s); a late list still fills the 10-minute cache for the next request.
  const tokenPools = await Promise.race([tokenPoolsP, new Promise<null>((res) => setTimeout(() => res(null), TOKEN_POOLS_GRACE_MS))]);
  // Same convention as training: bar open -> bar close (+1 day), still-open bar dropped.
  const history = prepareCandles(ohlcv.candles, now);
  // rec.candles: the last LIVE_WINDOW_DAYS days; the features and the dead / silent check see the whole history.
  const windowStart = now - LIVE_WINDOW_DAYS * 86_400;
  // Exactly the candles the card used before (raw bars opened at/after windowStart, at most the last 100).
  const featureRaw = ohlcv.candles.filter((c) => c.t >= windowStart).slice(-LIVE_WINDOW_DAYS);
  const rec: PoolRecord = { ...pool, candles: prepareCandles(featureRaw, now), ...(security ? { security } : {}) };
  if (!rec.candles.length) {
    const last = history.length ? history[history.length - 1].t : null;
    throw new NotFoundError(
      `Pool ${pool.address} has no closed daily candles in the last ${LIVE_WINDOW_DAYS} days` +
        (last ? ` (last trade day ${new Date((last - DAY) * 1000).toISOString().slice(0, 10)})` : "") +
        `: it has not traded, so it is inactive (dead by the app's rule) or brand new.`,
    );
  }
  const out = assembleRiskCard({
    rec,
    jupiter,
    probe,
    tokenPools,
    ...(tokenPools ? {} : { tokenPoolsUnavailableReason: tokenPoolsFailed ? "CoinGecko's pool list for the token failed" : "CoinGecko's pool list for the token did not arrive in time (cached for the next request)" }),
    ...(market ? { market } : {}),
    jupiterUnavailableReason: jupiterEnabled() ? (jdiag.reason ?? "Jupiter request failed or timed out") : "Jupiter quotes are turned off on this server (ACTUARY_DISABLE_JUPITER=1)",
    calibration: cal,
    target: { address: target.address, symbol: target.symbol },
    via,
    now,
    sizeUsd,
    bankrollUsd,
    model,
    dataVersion,
    historyCandles: history,
    coverage: { fromT: ohlcv.fromT, complete: ohlcv.complete },
    securityMissing: !security,
  });
  out.live.latencyMs = { total: Date.now() - t0, jupiter: jupiterMs, tokenPools: tokenPoolsMs };
  return out;
}

/** How long the card waits for the token's pool list after its other requests finished, ms. */
export const TOKEN_POOLS_GRACE_MS = 1000;

/** Live Jupiter quotes in the risk card; ACTUARY_DISABLE_JUPITER=1 turns them off (the model is used). */
export function jupiterEnabled(): boolean {
  return process.env.ACTUARY_DISABLE_JUPITER !== "1";
}
