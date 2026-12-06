// Raw CoinGecko onchain (GeckoTerminal-backed) response shapes.
// Only the fields we read are typed; everything is optional-tolerant because
// the docs mark many attributes nullable. Verified against docs.coingecko.com
// (see ENDPOINTS.md). Field names are the API's snake_case names.

export type Nullable<T> = T | null | undefined;

export interface ResourceId {
  id: string; // e.g. "solana_<mint>" for tokens, "raydium" for dexes, "solana" for networks
  type: string;
}

export interface JsonApiPool {
  id: string;
  type: string;
  attributes: {
    address: string;
    name: string;
    pool_created_at: Nullable<string>;
    reserve_in_usd: Nullable<string | number>;
    fdv_usd?: Nullable<string | number>;
    market_cap_usd?: Nullable<string | number>;
    base_token_price_usd?: Nullable<string | number>;
    quote_token_price_usd?: Nullable<string | number>;
    price_change_percentage?: Nullable<Record<string, string | number | null>>;
    transactions?: Nullable<Record<string, { buys?: number; sells?: number; buyers?: number; sellers?: number } | null>>;
    volume_usd?: Nullable<Record<string, string | number | null>>;
    sentiment_vote_positive_percentage?: Nullable<string | number>;
    sentiment_vote_negative_percentage?: Nullable<string | number>;
    community_sus_report?: Nullable<number>;
    locked_liquidity_percentage?: Nullable<string | number>;
    [extra: string]: unknown;
  };
  relationships?: {
    base_token?: { data?: ResourceId | null };
    quote_token?: { data?: ResourceId | null };
    dex?: { data?: ResourceId | null };
    network?: { data?: ResourceId | null };
  };
}

export interface IncludedToken {
  id: string;
  type: string;
  attributes: {
    address: string;
    name?: string;
    symbol?: string;
    decimals?: number;
    image_url?: Nullable<string>;
    coingecko_coin_id?: Nullable<string>;
  };
}

export interface IncludedDex {
  id: string;
  type: string;
  attributes: { name?: string };
}

export type IncludedResource = IncludedToken | IncludedDex | { id: string; type: string; attributes: Record<string, unknown> };

export interface JsonApiListResponse<T> {
  data: T[];
  included?: IncludedResource[];
  meta?: { next_cursor?: Nullable<string> } & Record<string, unknown>;
}

export interface JsonApiSingleResponse<T> {
  data: T;
  included?: IncludedResource[];
}

/** ohlcv_list rows: [timestamp_sec, open, high, low, close, volume]. Docs: newest first. */
export type OhlcvRow = [number, number | string, number | string, number | string, number | string, number | string];

export interface OhlcvResponse {
  data: {
    id: string;
    type: string;
    attributes: { ohlcv_list: OhlcvRow[] };
  };
  meta?: {
    base?: { name?: string; symbol?: string; address?: string; coingecko_coin_id?: Nullable<string> };
    quote?: { name?: string; symbol?: string; address?: string; coingecko_coin_id?: Nullable<string> };
  };
}

export interface TokenInfoAttributes {
  address: string;
  name?: string;
  symbol?: string;
  decimals?: number;
  coingecko_coin_id?: Nullable<string>;
  gt_score?: Nullable<number>;
  gt_verified?: Nullable<boolean>;
  gt_score_details?: Nullable<Record<string, number | null>>;
  mint_authority?: Nullable<string>; // docs example: "no" when renounced
  freeze_authority?: Nullable<string>;
  is_honeypot?: Nullable<boolean | "unknown">;
  is_nsfw?: Nullable<boolean>;
  holders?: Nullable<{
    count?: Nullable<number>;
    distribution_percentage?: Nullable<Record<string, string | number | null>>; // solana: top_10, 11_20, 21_40, rest
    last_updated?: Nullable<string>;
  }>;
  developer_address?: Nullable<string>;
  developer_holding_percentage?: Nullable<string | number>;
  [extra: string]: unknown;
}

/** GET /onchain/networks/{network}/tokens/{address}/info */
export type TokenInfoResponse = JsonApiSingleResponse<{ id: string; type: string; attributes: TokenInfoAttributes }>;

/** GET /onchain/networks/{network}/pools/{pool}/info (array of base/quote token objects) */
export type PoolTokenInfoResponse = JsonApiListResponse<{ id: string; type: string; attributes: TokenInfoAttributes }>;

export interface TopHolder {
  rank?: number;
  address: string;
  label?: Nullable<string>;
  amount?: Nullable<string | number>;
  percentage?: Nullable<string | number>;
  value?: Nullable<string | number>;
  average_buy_price_usd?: Nullable<string | number>;
  total_buy_count?: Nullable<number>;
  total_sell_count?: Nullable<number>;
  unrealized_pnl_usd?: Nullable<string | number>;
  realized_pnl_usd?: Nullable<string | number>;
  explorer_url?: Nullable<string>;
}

/** GET /onchain/networks/{network}/tokens/{address}/top_holders (Beta, Analyst+). Solana max 40. */
export interface TopHoldersResponse {
  data: {
    id: string;
    type: string;
    attributes: { last_updated_at?: Nullable<string>; holders: TopHolder[] };
  };
}

export interface TradeAttributes {
  block_number?: number;
  block_timestamp: string;
  tx_hash: string;
  tx_from_address?: string;
  from_token_amount?: Nullable<string | number>;
  to_token_amount?: Nullable<string | number>;
  price_from_in_usd?: Nullable<string | number>;
  price_to_in_usd?: Nullable<string | number>;
  kind: "buy" | "sell" | string;
  volume_in_usd: Nullable<string | number>;
  from_token_address?: string;
  to_token_address?: string;
  is_anomalous?: boolean;
}

/** GET /onchain/networks/{network}/pools/{pool}/trades. Max 300 per page. */
export interface TradesResponse {
  data: Array<{ id: string; type: string; attributes: TradeAttributes }>;
  meta?: { next_cursor?: Nullable<string> };
}

/** GET /onchain/simple/networks/{network}/token_price/{addresses} */
export interface SimpleTokenPriceResponse {
  data: {
    id: string;
    type: string;
    attributes: {
      token_prices: Record<string, string | null>;
      market_cap_usd?: Record<string, string | null>;
      h24_volume_usd?: Record<string, string | null>;
      total_reserve_in_usd?: Record<string, string | null>;
      last_trade_timestamp?: Record<string, string | null>;
    };
  };
}

export interface NetworksResponse {
  data: Array<{ id: string; type: string; attributes: { name: string; coingecko_asset_platform_id?: Nullable<string> } }>;
}
