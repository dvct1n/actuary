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

export interface RiskCard {
  pool: Pick<PoolRecord, "address" | "name" | "dex" | "reserveUsd">;
  features: PoolFeatures;
  death: DeathProbabilities;
  slippagePct: number; // for the requested size
  priceImpactPct: number;
  feePct: number;
  maxSizeUsd: number; // death-aware Kelly cap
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
