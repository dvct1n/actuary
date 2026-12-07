// Token -> pools lookup (GET /onchain/networks/{network}/tokens/{address}/pools).
// Kept out of client.ts; uses the client's generic get() so caching/retry/rate-limits apply.
import type { CoinGeckoClient } from "./client";
import type { IncludedResource, JsonApiPool } from "./api";
import { indexIncluded, mapPool, poolMarketFields } from "./mapping";
import type { TokenPoolInput } from "../core/token-impact";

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
    };
  });
}
