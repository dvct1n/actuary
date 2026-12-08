/**
 * Offline reads of the CoinGecko file cache (src/lib/coingecko/client.ts layout: <dir>/<sha1(url)>.json holding
 * { url, fetchedAt, body }). Used by the benchmark scripts to re-read the token -> pools lists of a past run without any
 * network request. Scratch folders only: the cache holds raw CoinGecko responses and never goes into git.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { COINGECKO_BASE_URL } from "../../src/lib/coingecko/client";
import type { TokenPoolsResponse } from "../../src/lib/coingecko/token-pools";

export const tokenPoolsUrl = (mint: string, network = "solana") =>
  `${COINGECKO_BASE_URL}/onchain/networks/${encodeURIComponent(network)}/tokens/${encodeURIComponent(mint)}/pools?include=base_token%2Cquote_token%2Cdex&page=1`;

/** The cached token -> pools list from the first directory that has it (null when none does). */
export async function cachedTokenPools(dirs: string[], mint: string): Promise<{ r: TokenPoolsResponse; fetchedAtMs: number; dir: string } | null> {
  const url = tokenPoolsUrl(mint);
  const file = `${createHash("sha1").update(url).digest("hex")}.json`;
  for (const dir of dirs) {
    try {
      const c = JSON.parse(await readFile(path.join(dir, file), "utf8")) as { url: string; fetchedAt: number; body: TokenPoolsResponse };
      if (c.url === url && c.body) return { r: c.body, fetchedAtMs: c.fetchedAt, dir };
    } catch {
      /* not in this directory */
    }
  }
  return null;
}

/** Every pool address of a token -> pools list. */
export const poolAddresses = (r: TokenPoolsResponse): string[] => (r.data ?? []).map((p) => (p as { attributes?: { address?: string } }).attributes?.address ?? String((p as { id: string }).id).replace(/^solana_/, ""));

/** Every pool address of the token's cached token -> pools lists, over all the given cache directories (offline). */
export async function cachedPoolAddresses(dirs: string[], mint: string): Promise<string[]> {
  const out = new Set<string>();
  for (const d of dirs) {
    const c = await cachedTokenPools([d], mint);
    if (c) for (const p of poolAddresses(c.r)) out.add(p);
  }
  return [...out].sort();
}
