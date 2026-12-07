// Token -> pools lookup (GET /onchain/networks/{network}/tokens/{address}/pools).
// Kept out of client.ts; uses the client's generic get() so caching/retry/rate-limits apply.
import type { CoinGeckoClient } from "./client";
import type { IncludedResource, JsonApiPool } from "./api";
import { indexIncluded, mapPool, parseTimestampSec, poolMarketFields, toNumber } from "./mapping";
import type { PoolActivity, TokenPoolInput } from "../core/token-impact";

export interface TokenPoolsResponse {
  data: JsonApiPool[];
  included?: IncludedResource[];
}

/** Pools that trade `token`, ordered by CoinGecko (default: liquidity/volume ranking). */
export function getTokenPools(
  client: CoinGeckoClient,
  network: string,
  token: string,
  opts: { page?: number; ttlSec?: number } = {},
): Promise<TokenPoolsResponse> {
  return client.get<TokenPoolsResponse>(
    `/onchain/networks/${encodeURIComponent(network)}/tokens/${encodeURIComponent(token)}/pools`,
    { include: "base_token,quote_token,dex", page: opts.page ?? 1 },
    { ttlSec: opts.ttlSec ?? 120 },
  );
}

/** The token-wide cost model's inputs (src/lib/core/token-impact.ts) from a token -> pools response. */
export function tokenPoolInputs(r: TokenPoolsResponse, network: string): TokenPoolInput[] {
  const idx = indexIncluded(r.included);
  return (r.data ?? []).map((raw) => {
    const p = mapPool(raw, network, idx);
    const m = poolMarketFields(raw);
    return {
      address: p.address,
      dex: p.dex,
      reserveUsd: p.reserveUsd,
      volume24hUsd: p.volume24hUsd,
      baseMint: p.baseToken.address,
      quoteMint: p.quoteToken.address,
      ...(p.feeTierPct !== undefined ? { feeTierPct: p.feeTierPct } : {}),
      fdvUsd: m.fdvUsd,
      chg24Pct: m.chg24Pct,
      activity: poolActivity(raw, idx),
    };
  });
}

/** Activity fields of one pool of the list (volume 1h / 6h, 24h transactions and traders, age, market cap, CoinGecko listing). */
export function poolActivity(raw: JsonApiPool, idx: ReturnType<typeof indexIncluded>): PoolActivity {
  const a = raw.attributes as unknown as Record<string, unknown>;
  const n = (x: unknown) => toNumber(x) ?? null;
  const vol = (a.volume_usd as Record<string, unknown> | undefined) ?? {};
  const tx = (a.transactions as Record<string, Record<string, unknown>> | undefined)?.h24 ?? {};
  const chg = (a.price_change_percentage as Record<string, unknown> | undefined) ?? {};
  const listed = (id: string | undefined) => {
    const coinId = id ? idx.tokens.get(id)?.attributes?.coingecko_coin_id : undefined;
    return typeof coinId === "string" && coinId.length > 0;
  };
  return {
    volume1hUsd: n(vol.h1),
    volume6hUsd: n(vol.h6),
    buys24: n(tx.buys),
    sells24: n(tx.sells),
    buyers24: n(tx.buyers),
    sellers24: n(tx.sellers),
    createdAt: parseTimestampSec(a.pool_created_at as string | null) || null,
    mcapUsd: n(a.market_cap_usd),
    chg1hPct: n(chg.h1),
    chg6hPct: n(chg.h6),
    basePriceUsd: n(a.base_token_price_usd),
    basePriceNative: n(a.base_token_price_native_currency),
    quotePriceUsd: n(a.quote_token_price_usd),
    quotePriceNative: n(a.quote_token_price_native_currency),
    baseListed: listed(raw.relationships?.base_token?.data?.id),
    quoteListed: listed(raw.relationships?.quote_token?.data?.id),
  };
}
