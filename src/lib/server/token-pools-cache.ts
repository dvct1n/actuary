// CoinGecko token -> pools list with a 10-minute in-memory cache (the server client has no disk cache: Vercel's filesystem is
// read-only). Shared by the risk card's token -> pool resolution and the token-wide cost model. Concurrent requests for the
// same token share one fetch.
import { getTokenPools, type TokenPoolsResponse } from "@/lib/coingecko/token-pools";
import { getClient } from "./coingecko";

export const TOKEN_POOLS_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 500;
const cache = new Map<string, { at: number; p: Promise<TokenPoolsResponse> }>();

export function cachedTokenPools(network: string, mint: string, now: () => number = Date.now): Promise<TokenPoolsResponse> {
  const key = `${network}:${mint}`;
  const hit = cache.get(key);
  if (hit && now() - hit.at < TOKEN_POOLS_TTL_MS) return hit.p;
  const p = getTokenPools(getClient(), network, mint, { ttlSec: TOKEN_POOLS_TTL_MS / 1000 });
  cache.set(key, { at: now(), p });
  // Failed fetches are not cached.
  p.catch(() => {
    if (cache.get(key)?.p === p) cache.delete(key);
  });
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  return p;
}
