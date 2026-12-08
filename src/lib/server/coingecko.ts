// Server-side CoinGecko singleton. The API key never leaves the server.
import { CoinGeckoClient } from "@/lib/coingecko";

let client: CoinGeckoClient | null = null;

/**
 * No disk cache (Vercel's filesystem is read-only); repeat visitors are served by the route caches (response-cache.ts).
 * 240 rpm with a burst of 10 (the Analyst plan allows 500 rpm): at the script default of 30 rpm, six different risk
 * cards at once queued for 12-22 s, because each card's requests were spaced 2 s apart. COINGECKO_SERVER_RPM overrides.
 */
export function getClient(): CoinGeckoClient {
  const rpm = Number(process.env.COINGECKO_SERVER_RPM) || 240;
  if (!client) client = new CoinGeckoClient({ cacheDir: null, maxRetries: 2, timeoutMs: 20_000, maxRequestsPerMinute: rpm, burst: 10 });
  return client;
}
