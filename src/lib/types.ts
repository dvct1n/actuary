// Shared contracts between data layer (src/lib/coingecko), core models (src/lib/core) and UI (src/app).
// Change only with care: three workstreams depend on these shapes.

export type UnixSec = number;

/** One daily (or hourly) OHLCV candle for a pool, USD. */
export interface Candle {
  t: UnixSec;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number; // volume USD
}

export interface SecurityFlags {
  mintAuthorityRenounced?: boolean;
  freezeAuthorityRenounced?: boolean;
  isHoneypot?: boolean;
  top10HolderPct?: number; // 0..100
  holderCount?: number;
}

/** A Solana pool as the models see it. Built from CoinGecko onchain endpoints, cached in data/. */
export interface PoolRecord {
  address: string;
  name: string; // e.g. "BONK / SOL"
  dex: string; // raydium | orca | meteora | pump-fun ...
  baseToken: { address: string; symbol: string };
  quoteToken: { address: string; symbol: string };
  createdAt: UnixSec;
  reserveUsd: number; // latest
  volume24hUsd: number;
  feeTierPct?: number; // e.g. 0.25
  security?: SecurityFlags;
  candles: Candle[]; // ascending by t
}

/** Features used by the survival model, measured at an observation time. */
export interface PoolFeatures {
  ageDays: number;
  logLiquidityUsd: number;
  logVolume24hUsd: number;
  volToLiq: number;
  top10HolderPct: number; // 0..100, default 50 when unknown
  mintRenounced: number; // 0/1
  freezeRenounced: number; // 0/1
  ret7d: number; // log return last 7d
  vol7d: number; // stdev of daily log returns last 7d
  /** Full days since the last daily bar with >= $100 volume (point-in-time; see core/features.ts). */
  daysSilent: number;
  /** 1 - last close / running peak close, 0..1. */
  drawdownFromPeak: number;
  /** Days since the running peak close. */
  daysSincePeak: number;
}

export interface DeathProbabilities {
  p1d: number;
  p7d: number;
  p30d: number;
}

export interface SurvivalPoint {
  t: number; // days
  s: number; // survival probability
  atRisk: number;
  events: number;
  /** 95% confidence band (Greenwood), when the curve was fitted with one. */
  lower?: number;
  upper?: number;
}

/**
 * Point-in-time state of a pool by the app's own death rule (COINGECKO_DEATH_CONFIG) on the live candles.
 * "dead": dead now (crash, or no day with >= minActiveVolumeUsd for more than 14 days).
 * "migrated": a launchpad bonding curve that went silent after apparently filling (trading moved to another pool).
 * "silent": not dead yet, but the last day with >= minActiveVolumeUsd was daysSilent days ago (>= 1).
 * "crashed": dead by the crash rule (> 95% below the all-time peak, never back above 10% of it) but still actively
 *   trading (see activity); shown as CAUTION, not BLOCK.
 */
export interface PoolLiveState {
  status: "active" | "silent" | "migrated" | "crashed" | "dead";
  cause: "crash" | "liquidity" | "inactive" | null;
  /** Death date (unix s), when dead and known. */
  sinceT: number | null;
  /** true when the real death date is earlier than sinceT (or unknown): no active day in the candles fetched. */
  sinceOnOrBefore: boolean;
  /** Close time of the last daily bar with >= minActiveVolumeUsd volume in the fetched window, or null. */
  lastActiveT: number | null;
  /** Whole days since lastActiveT (a lower bound when lastActiveT is null). */
  daysSilent: number;
  minActiveVolumeUsd: number;
  /** Days of daily candles the check looked at (from historyFromT to now). */
  windowDays: number;
  /** Start of the candle history checked (unix s). */
  historyFromT?: number;
  /** true when the history checked reaches back to pool creation. */
  historyComplete?: boolean;
  /** Recent activity, used to tell a crashed pool that still trades from a dead one. */
  activity?: { activeDaysLast7: number; volume24hUsd: number };
}

export interface CostEstimate {
  family: string;
  /** false when the DEX family had too few benchmark pools and the global fit was used. */
  familyFit: boolean;
  feePct: number;
  priceImpactPct: number;
  slippagePct: number;
  impactBandPct: [number, number];
  slippageBandPct: [number, number];
  bandLevel: number;
  /** Largest size under the impact cap by the model, USD. */
  impactCapUsd: number;
  calibration: string;
  /** family-curve (TVL-based), pool-anchored (scaled through a Jupiter quote on the pool) or pump-curve (exact bonding curve). */
  depthModel?: "family-curve" | "pool-anchored" | "pump-curve";
  /** Fee measured on the pool (a $1 round trip on Jupiter), else a default. */
  feeMeasured?: boolean;
  /** Reasons the CoinGecko fields suggest the reported reserve may not be tradable depth (empty when none). */
  depthWarnings?: string[];
}

/** Token-wide model (src/lib/core/token-impact.ts): the order split across all of the token's pools. */
export interface TokenCostSummary {
  /** Venues (CoinGecko pools after the dust / depth-check filters) the split could use. */
  venues: number;
  /** Pools CoinGecko listed for the token that were left out (dust, depth check, junk pairings). */
  droppedVenues: number;
  priceImpactPct: number;
  impactBandPct: [number, number];
  slippagePct: number;
  bandLevel: number;
  /** Unobserved-depth multiplier applied to every reserve (fitted on the benchmark's train tokens). */
  depthMultiplier: number;
  /** Weight of the secondary pools' reserves (fitted on the benchmark's train tokens; 1 = full CoinGecko reserve). */
  secondaryWeight: number;
  /** Largest size under the impact cap by the token-wide model, USD. */
  impactCapUsd: number;
  /** Venues with >= 1% of the order, largest share first (at most 5). */
  split: Array<{ address: string; dex: string; sharePct: number }>;
  calibration: string;
}

/**
 * Learned-depth model (impact model v3, src/lib/core/learned-depth.ts): the deepest pool's calibrated curve on an effective
 * depth learned from Jupiter best-route quotes and the token's CoinGecko pool list.
 */
export interface LearnedCostSummary {
  priceImpactPct: number;
  impactBandPct: [number, number];
  /** Impact + the model fee (the card's pool fee), %. */
  slippagePct: number;
  bandLevel: number;
  /** Effective depth at this size, USD, and as a multiple of the deepest pool's reserve. */
  depthUsd: number;
  depthMultiple: number;
  deepestReserveUsd: number;
  deepestDex: string;
  venues: number;
  /** Largest size under the impact cap by the learned-depth model, USD. */
  impactCapUsd: number;
  /** true when the card uses it as the fallback (liquid token: venues >= the calibration's gate); false: shown for reference. */
  applies: boolean;
  calibration: string;
}

export interface PoolProbeSummary {
  /** One-way taker fee measured on the pool, %; null when the pool has no sell route. */
  feePct: number | null;
  pathological: boolean;
  anchor: { sizeUsd: number; impactPct: number } | null;
  quotes: number;
  latencyMs: number;
}

export interface JupiterCostSummary {
  inputSymbol: "SOL" | "USDC";
  /** Input amount in the input token's base units, and the output amount in the token's base units. */
  inAmount: string;
  outAmount: string;
  priceImpactPct: number;
  /** Jupiter's own priceImpactPct field, % (includes fees). */
  jupiterFieldImpactPct: number;
  /** priceImpactPct measured against a $1 quote on the same DEXes, or Jupiter's field when no $1 quote came back. */
  impactMethod: "vs-1usd-quote" | "jupiter-field";
  slippagePct: number | null;
  routeLabels: string[];
  impactCapUsd: number | null;
  impactCapMethod: "jupiter-search" | "jupiter-interpolated" | null;
  /** true when Jupiter's impact lies inside the single-pool model's 90% band. */
  withinModelBand: boolean;
  /** true when Jupiter's impact lies inside the token-wide model's 90% band (absent without a token-wide estimate). */
  withinTokenBand?: boolean;
  /** true when Jupiter's impact lies inside the learned-depth model's 90% band (absent without a learned-depth estimate). */
  withinLearnedBand?: boolean;
  quotes: number;
  latencyMs: number;
}

/** Past would-be trades in the pool's bucket, before or after the out-of-time split (returns as fractions). */
export interface SizingWindow {
  n: number;
  meanReturn: number | null;
  medianReturn: number | null;
}

export interface RiskCardSizing {
  method: "empirical-kelly";
  table: string;
  horizonDays: number;
  /** The out-of-time split date (YYYY-MM-DD) that separates `before` and `after`. */
  splitIso: string;
  /** Bucket key, e.g. "age7-30d|vol1k-10k|p7d<2%"; null for a dead or both-major pool. */
  bucket: string | null;
  bucketLabel: string | null;
  /**
   * replicated: positive edge before and after the split (sized); not-replicated: positive before only (0); no-edge (0);
   * dead: pool already dead (0); not-applicable: both-major pool (no Kelly cap, only the impact cap).
   */
  status: "replicated" | "not-replicated" | "no-edge" | "dead" | "not-applicable";
  /** Fraction of bankroll (half-Kelly); null when not applicable. */
  fraction: number | null;
  before: SizingWindow | null;
  after: SizingWindow | null;
  /** One-line explanation shown on the card. */
  text: string;
}

export interface RiskCard {
  pool: Pick<PoolRecord, "address" | "name" | "dex" | "reserveUsd">;
  features: PoolFeatures;
  /** null = not applicable (both sides of the pool are majors/stablecoins; the model was trained on risky tokens only). */
  death: DeathProbabilities | null;
  /** Point-in-time dead / silent check on the live candles. */
  poolState: PoolLiveState;
  /** One line per verdict rule that fired, e.g. "CAUTION: size $100 above the empirical Kelly cap of $38". Empty when OK. */
  verdictReasons: string[];
  /** All-in cost for the requested size, %: Jupiter's quote when costSource is "jupiter" (vs Jupiter's mid), else the model. */
  slippagePct: number;
  /** Price impact for the requested size, %: Jupiter (vs a $1 quote on the same route) when costSource is "jupiter", else the model. Drives the verdict. */
  priceImpactPct: number;
  /** Model fee (per-DEX default from the Jupiter benchmark), %. */
  feePct: number;
  /** min(empirical Kelly fraction x bankroll, impact cap); 0 when no positive edge was found historically for the pool's bucket. */
  maxSizeUsd: number;
  /** How maxSizeUsd was sized (empirical Kelly table, src/lib/core/sizing-table.ts). Absent on older payloads. */
  sizing?: RiskCardSizing;
  /** Which cost the verdict and sizing used: a live Jupiter quote (executable) or the calibrated model (fallback). */
  costSource?: "jupiter" | "model";
  /** Calibrated model estimate for this pool, with its 90% band (src/lib/core/impact.ts). */
  modelCost?: CostEstimate;
  /** Token-wide model estimate (all of the token's pools); null / absent when the token's pool list was unavailable. */
  tokenCost?: TokenCostSummary | null;
  /** Why tokenCost is null (shown on the card). */
  tokenCostUnavailableReason?: string;
  /** Learned-depth estimate (impact model v3); null / absent when the token's pool list was unavailable. */
  learnedCost?: LearnedCostSummary | null;
  /**
   * Which model the fallback cost uses (the verdict's cost when Jupiter is unavailable): learned depth for liquid tokens,
   * else the token-wide model, else the single-pool one.
   */
  modelBasis?: "learned-depth" | "token-wide" | "single-pool";
  /** Live Jupiter quote summary; null when Jupiter failed or timed out (the model is used instead). */
  jupiter?: JupiterCostSummary | null;
  /** Why there is no Jupiter quote (shown on the card), when `jupiter` is null. */
  jupiterUnavailableReason?: string;
  /** Jupiter quotes on the pool itself (fee, pathological check, depth anchor); null / absent when not available. */
  poolProbe?: PoolProbeSummary | null;
  verdict: "ok" | "caution" | "block";
  dataVersion: string; // snapshot hash
  modelVersion: string;
}

export interface BacktestSummary {
  trades: number;
  totalReturnPct: number;
  cagrPct?: number;
  maxDrawdownPct: number;
  cvar95Pct: number;
  winRatePct: number;
  deadTradesPct: number; // share of trades stuck in pools that died (death at or before the exit)
  graveyardTradesPct?: number; // share of trades in pools that are dead by the end of the data
  avgTradeReturnPct?: number; // equal-weight mean trade return, %
  equity: { t: UnixSec; v: number }[];
}

export interface BacktestResult {
  params: Record<string, number | string | boolean>;
  naive: BacktestSummary; // survivors only
  honest: BacktestSummary; // includes the graveyard + costs
  /**
   * core dataVersion() of the pools the backtest actually ran on (the backtest universe, after filters and with
   * the still-open bar dropped). Not the snapshot's dataVersion, which API responses carry at the top level.
   * Named dataVersion in older precomputed grids; server/precomputed.ts maps it on load.
   */
  universeVersion: string;
}

/** Payload hashed (sha256 of canonical JSON) and written via the Memo program. */
export interface ReceiptPayload {
  kind: "backtest" | "riskcard" | "autopsy";
  params: unknown;
  dataVersion: string;
  modelVersion: string;
  result: unknown;
  createdAt: UnixSec;
}
