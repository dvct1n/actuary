// Pure helpers: normalise CoinGecko wallet trades into swaps and price their execution cost.
// Source endpoint: GET /onchain/networks/solana/wallets/{address}/trades (Analyst+).

export const WSOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
/** Tokens treated as "the money side" of a swap. The other side is the traded token. */
export const QUOTE_TOKENS: ReadonlySet<string> = new Set([WSOL, USDC, USDT]);

/** One trade row as returned by CoinGecko (all numbers arrive as strings). */
export interface RawWalletTrade {
  pool_address?: string;
  pool_dex?: string;
  block_timestamp: string;
  tx_hash: string;
  kind?: string;
  from_token_address: string;
  to_token_address: string;
  from_token_amount?: string | number | null;
  to_token_amount?: string | number | null;
  price_from_in_usd?: string | number | null;
  price_to_in_usd?: string | number | null;
  volume_in_usd?: string | number | null;
  is_anomalous?: boolean;
}

export interface Swap {
  txHash: string;
  t: number; // unix sec
  pool: string;
  dex: string;
  side: "buy" | "sell"; // of `token`
  token: string; // traded (non SOL/stable) token mint
  tokenAmount: number;
  counterToken: string;
  /** USD value of the swap (CoinGecko volume_in_usd, else amount x price). */
  usd: number;
  /** Execution price of `token` in USD implied by the swap. */
  execPriceUsd: number;
}

export type SkipReason = "anomalous" | "major_pair" | "bad_row";

const num = (x: unknown): number => {
  const n = typeof x === "string" ? Number(x) : (x as number);
  return typeof n === "number" && Number.isFinite(n) ? n : NaN;
};

/** Returns a Swap, or a reason why the row cannot be analysed. */
export function normalizeTrade(r: RawWalletTrade): Swap | SkipReason {
  if (r.is_anomalous) return "anomalous";
  const t = Math.floor(Date.parse(r.block_timestamp) / 1000);
  const fromAmt = num(r.from_token_amount);
  const toAmt = num(r.to_token_amount);
  if (!Number.isFinite(t) || !r.pool_address || !(fromAmt > 0) || !(toAmt > 0)) return "bad_row";
  const fromQuote = QUOTE_TOKENS.has(r.from_token_address);
  const toQuote = QUOTE_TOKENS.has(r.to_token_address);
  if (fromQuote && toQuote) return "major_pair";
  // buy: money in -> token out. Anything else is a sell of the from-token.
  const buy = fromQuote || (!toQuote && r.kind === "buy");
  const token = buy ? r.to_token_address : r.from_token_address;
  const counterToken = buy ? r.from_token_address : r.to_token_address;
  const tokenAmount = buy ? toAmt : fromAmt;
  const tokenPx = num(buy ? r.price_to_in_usd : r.price_from_in_usd);
  const counterPx = num(buy ? r.price_from_in_usd : r.price_to_in_usd);
  const counterAmt = buy ? fromAmt : toAmt;
  let usd = num(r.volume_in_usd);
  if (!(usd > 0)) usd = tokenPx > 0 ? tokenPx * tokenAmount : counterPx > 0 ? counterPx * counterAmt : NaN;
  if (!(usd > 0)) return "bad_row";
  const execPriceUsd = tokenPx > 0 ? tokenPx : usd / tokenAmount;
  return { txHash: r.tx_hash, t, pool: r.pool_address, dex: r.pool_dex ?? "unknown", side: buy ? "buy" : "sell", token, tokenAmount, counterToken, usd, execPriceUsd };
}

/**
 * Cost of a swap vs the market reference price, USD. Positive = the wallet lost money.
 * buy : paid more than market  -> tokens * (exec - ref)
 * sell: received less than market -> tokens * (ref - exec)
 * Includes pool fee and price impact (execution price is the realised all-in price).
 */
export function executionCostUsd(side: "buy" | "sell", tokenAmount: number, execPrice: number, refPrice: number): number {
  return side === "buy" ? tokenAmount * (execPrice - refPrice) : tokenAmount * (refPrice - execPrice);
}

/** Cost as % of the reference value of the tokens. */
export function executionCostPct(side: "buy" | "sell", execPrice: number, refPrice: number): number {
  return ((side === "buy" ? execPrice - refPrice : refPrice - execPrice) / refPrice) * 100;
}

/** Costs beyond this are treated as a price-reference mismatch (stale candle, other route), not slippage. */
export const IMPLAUSIBLE_COST_PCT = 25;
