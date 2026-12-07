// Maps raw CoinGecko onchain responses into the shared contracts in src/lib/types.ts.
// Pure functions, no I/O, so they are easy to unit test.

import type { Candle, PoolRecord, SecurityFlags, UnixSec } from "../types";
import type {
  IncludedDex,
  IncludedResource,
  IncludedToken,
  JsonApiPool,
  Nullable,
  OhlcvResponse,
  OhlcvRow,
  TokenInfoAttributes,
} from "./api";

/** Parse a loose number (string, number, null). Returns undefined when not finite. */
export function toNumber(x: unknown): number | undefined {
  if (x === null || x === undefined || x === "") return undefined;
  const n = typeof x === "number" ? x : Number(x);
  return Number.isFinite(n) ? n : undefined;
}

/** "solana_So111..." -> "So111...". Returns the input unchanged when no prefix matches. */
export function stripNetworkPrefix(id: string | undefined | null, network: string): string {
  if (!id) return "";
  const prefix = `${network}_`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

/** ISO timestamp or unix number -> unix seconds. Returns 0 when unparseable. */
export function parseTimestampSec(x: Nullable<string | number>): UnixSec {
  if (x === null || x === undefined || x === "") return 0;
  if (typeof x === "number") return x > 1e12 ? Math.floor(x / 1000) : Math.floor(x);
  if (/^\d+$/.test(x)) return Math.floor(Number(x));
  const ms = Date.parse(x);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

/**
 * Convert one ohlcv_list row into a Candle. Returns undefined for malformed rows
 * (non-finite numbers, non-positive prices) so one bad row cannot poison a series.
 */
export function mapOhlcvRow(row: OhlcvRow): Candle | undefined {
  if (!Array.isArray(row) || row.length < 6) return undefined;
  const t = toNumber(row[0]);
  const o = toNumber(row[1]);
  const h = toNumber(row[2]);
  const l = toNumber(row[3]);
  const c = toNumber(row[4]);
  const v = toNumber(row[5]);
  if (t === undefined || o === undefined || h === undefined || l === undefined || c === undefined) return undefined;
  if (c <= 0 && o <= 0) return undefined;
  return { t: Math.floor(t), o, h, l, c, v: v ?? 0 };
}

/**
 * Parse one OHLCV page into candles sorted ascending by time, de-duplicated by t.
 * The API returns newest-first; we normalise here.
 */
export function parseOhlcvPage(resp: OhlcvResponse): Candle[] {
  const rows = resp?.data?.attributes?.ohlcv_list ?? [];
  const byT = new Map<number, Candle>();
  for (const row of rows) {
    const c = mapOhlcvRow(row);
    if (c && !byT.has(c.t)) byT.set(c.t, c);
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

/** Merge candle series, de-duplicated by t (later argument wins on ties), ascending. */
export function mergeCandles(...series: Candle[][]): Candle[] {
  const byT = new Map<number, Candle>();
  for (const s of series) for (const c of s) byT.set(c.t, c);
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

function tri(x: unknown): boolean | undefined {
  if (x === null || x === undefined) return undefined;
  if (typeof x === "boolean") return x;
  if (typeof x === "string") {
    const s = x.trim().toLowerCase();
    if (s === "no" || s === "none" || s === "false" || s === "renounced") return true;
    if (s === "yes" || s === "true") return false;
  }
  return undefined;
}

/**
 * Token info -> SecurityFlags.
 * mint/freeze: the docs show "no" when the authority is gone, so "no" maps to renounced=true.
 * Any other non-null string means an authority exists -> renounced=false. null -> unknown (undefined).
 * is_honeypot: boolean, or "unknown" -> undefined.
 */
export function mapSecurity(info: TokenInfoAttributes | undefined | null): SecurityFlags | undefined {
  if (!info) return undefined;
  const mint = info.mint_authority;
  const freeze = info.freeze_authority;
  const mintRenounced = mint === null || mint === undefined ? undefined : tri(mint) ?? false;
  const freezeRenounced = freeze === null || freeze === undefined ? undefined : tri(freeze) ?? false;
  const hp = info.is_honeypot;
  const isHoneypot = typeof hp === "boolean" ? hp : undefined;
  const dist = info.holders?.distribution_percentage ?? undefined;
  const top10 = dist ? toNumber(dist["top_10"]) : undefined;
  const holderCount = toNumber(info.holders?.count);

  const out: SecurityFlags = {};
  if (mintRenounced !== undefined) out.mintAuthorityRenounced = mintRenounced;
  if (freezeRenounced !== undefined) out.freezeAuthorityRenounced = freezeRenounced;
  if (isHoneypot !== undefined) out.isHoneypot = isHoneypot;
  if (top10 !== undefined) out.top10HolderPct = top10;
  if (holderCount !== undefined) out.holderCount = Math.round(holderCount);
  return Object.keys(out).length ? out : undefined;
}

/** Index a JSON:API `included` array by resource id. */
export interface IncludedIndex {
  tokens: Map<string, IncludedToken>;
  dexes: Map<string, IncludedDex>;
}

export function indexIncluded(included: IncludedResource[] | undefined): IncludedIndex {
  const tokens = new Map<string, IncludedToken>();
  const dexes = new Map<string, IncludedDex>();
  for (const r of included ?? []) {
    if (r.type === "token") tokens.set(r.id, r as IncludedToken);
    else if (r.type === "dex") dexes.set(r.id, r as IncludedDex);
  }
  return { tokens, dexes };
}

/**
 * Megafilter / new_pools / trending / multi pool object -> PoolRecord (without candles or security).
 * Symbols come from `included` when present, else from the "BASE / QUOTE" pool name.
 */
export function mapPool(
  pool: JsonApiPool,
  network: string,
  included?: IncludedIndex,
): PoolRecord {
  const a = pool.attributes;
  const baseRef = pool.relationships?.base_token?.data?.id;
  const quoteRef = pool.relationships?.quote_token?.data?.id;
  const dexRef = pool.relationships?.dex?.data?.id;
  const nameParts = (a.name ?? "").split("/").map((s) => s.trim());
  const baseInc = baseRef ? included?.tokens.get(baseRef) : undefined;
  const quoteInc = quoteRef ? included?.tokens.get(quoteRef) : undefined;
  const baseAddress = baseInc?.attributes.address ?? stripNetworkPrefix(baseRef, network);
  const quoteAddress = quoteInc?.attributes.address ?? stripNetworkPrefix(quoteRef, network);
  const volume = a.volume_usd && typeof a.volume_usd === "object" ? toNumber(a.volume_usd["h24"]) : undefined;
  const fee = toNumber((a as Record<string, unknown>)["fee_percent"]);

  const rec: PoolRecord = {
    address: a.address,
    name: a.name,
    dex: dexRef ?? "unknown",
    baseToken: { address: baseAddress, symbol: baseInc?.attributes.symbol ?? nameParts[0] ?? "" },
    quoteToken: { address: quoteAddress, symbol: quoteInc?.attributes.symbol ?? nameParts[1] ?? "" },
    createdAt: parseTimestampSec(a.pool_created_at),
    reserveUsd: toNumber(a.reserve_in_usd) ?? 0,
    volume24hUsd: volume ?? 0,
    candles: [],
  };
  if (fee !== undefined) rec.feeTierPct = fee;
  return rec;
}

/** Shallow-validate that a list response has the expected JSON:API envelope. */
export function assertListEnvelope(body: unknown, what: string): asserts body is { data: unknown[] } {
  if (!body || typeof body !== "object" || !Array.isArray((body as { data?: unknown }).data)) {
    throw new Error(`CoinGecko ${what}: unexpected response envelope (no data array)`);
  }
}

/** CoinGecko market fields of a pool (both sides' USD prices, FDV of the base token, 24h activity) for the depth check. */
export interface PoolMarketFields {
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
  /** Fully diluted value / market cap of the BASE token. */
  fdvUsd: number | null;
  mcapUsd: number | null;
  chg24Pct: number | null;
  buys24: number | null;
  sells24: number | null;
}

export function poolMarketFields(pool: JsonApiPool): PoolMarketFields {
  const a = pool.attributes as unknown as Record<string, unknown>;
  const n = (x: unknown) => toNumber(x) ?? null;
  const tx = (a.transactions as Record<string, Record<string, unknown>> | undefined)?.h24 ?? {};
  const chg = (a.price_change_percentage as Record<string, unknown> | undefined) ?? {};
  return {
    basePriceUsd: n(a.base_token_price_usd),
    quotePriceUsd: n(a.quote_token_price_usd),
    fdvUsd: n(a.fdv_usd),
    mcapUsd: n(a.market_cap_usd),
    chg24Pct: n(chg.h24),
    buys24: n(tx.buys),
    sells24: n(tx.sells),
  };
}
