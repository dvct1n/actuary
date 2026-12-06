// Server-side CoinGecko singleton. The API key never leaves the server.
import { CoinGeckoClient } from "@/lib/coingecko";

let client: CoinGeckoClient | null = null;

/** No disk cache (Vercel's filesystem is read-only); short in-request TTLs are not needed either. */
export function getClient(): CoinGeckoClient {
  if (!client) client = new CoinGeckoClient({ cacheDir: null, maxRetries: 2, timeoutMs: 20_000 });
  return client;
}
