import { describe, expect, it } from "vitest";
import { tokenPoolInputs, type TokenPoolsResponse } from "../token-pools";

const resp = {
  data: [
    {
      id: "solana_P1",
      type: "pool",
      attributes: {
        address: "P1",
        name: "TOK / SOL",
        reserve_in_usd: "250000",
        base_token_price_usd: "0.5",
        base_token_price_native_currency: "0.008",
        quote_token_price_usd: "62",
        quote_token_price_native_currency: "1",
        fdv_usd: "5000000",
        market_cap_usd: null,
        pool_created_at: "2026-01-15T17:21:27Z",
        price_change_percentage: { h1: "-5.3", h6: "1.2", h24: "-18.4" },
        transactions: { h24: { buys: 4863, sells: 6068, buyers: 1462, sellers: 1463 } },
        volume_usd: { h1: "15031.3", h6: "48039.0", h24: "1702570.5" },
      },
      relationships: {
        base_token: { data: { id: "solana_TOK", type: "token" } },
        quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112", type: "token" } },
        dex: { data: { id: "raydium", type: "dex" } },
      },
    },
  ],
  included: [
    { id: "solana_TOK", type: "token", attributes: { address: "TOK", symbol: "TOK", coingecko_coin_id: null } },
    { id: "solana_So11111111111111111111111111111111111111112", type: "token", attributes: { address: "So11111111111111111111111111111111111111112", symbol: "SOL", coingecko_coin_id: "solana" } },
  ],
} as unknown as TokenPoolsResponse;

describe("tokenPoolInputs activity fields", () => {
  it("parses volume, transactions, traders, age, price changes, prices and the CoinGecko listing", () => {
    const [p] = tokenPoolInputs(resp, "solana");
    expect(p.reserveUsd).toBe(250_000);
    expect(p.activity).toMatchObject({
      volume1hUsd: 15031.3,
      volume6hUsd: 48039.0,
      buys24: 4863,
      sells24: 6068,
      buyers24: 1462,
      sellers24: 1463,
      createdAt: Math.floor(Date.parse("2026-01-15T17:21:27Z") / 1000),
      mcapUsd: null,
      chg1hPct: -5.3,
      chg6hPct: 1.2,
      basePriceUsd: 0.5,
      basePriceNative: 0.008,
      baseListed: false,
      quoteListed: true,
    });
  });
});
