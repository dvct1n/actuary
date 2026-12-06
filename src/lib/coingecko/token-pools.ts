// Token -> pools lookup (GET /onchain/networks/{network}/tokens/{address}/pools).
// Kept out of client.ts; uses the client's generic get() so caching/retry/rate-limits apply.
import type { CoinGeckoClient } from "./client";
import type { IncludedResource, JsonApiPool } from "./api";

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
