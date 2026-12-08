/**
 * Which pools the shipped cost models were fitted or calibrated on (data/benchmarks/fitcal-pools.json, built by
 * scripts/fitcal-pools.ts), and the "clean held-out" test that uses it.
 *
 * The token split (hash of the mint) and the single-pool calibration split (hash of the POOL address) are independent, so
 * a test-split token can still trade in a pool whose Jupiter quotes fitted the single-pool family curves or their band.
 * The token-wide and learned-depth models evaluate those same curves on the token's venues, so such a token is partly
 * in-sample for all three. A token is **clean** when none of the pools in its CoinGecko token -> pools list is in any
 * model's fit / calibration set; held-out tables score clean tokens only and report the rest separately.
 */

export type FitCalSource = "singlePool" | "tokenWide" | "learnedDepth";
export const FIT_CAL_SOURCES: readonly FitCalSource[] = ["singlePool", "tokenWide", "learnedDepth"];

export interface FitCalPools {
  version: string;
  builtOn: string;
  description: string;
  sources: Record<FitCalSource, { description: string; pools: string[] }>;
}

/** Pool address -> the models whose fit / calibration set holds it. */
export function fitCalIndex(f: FitCalPools): Map<string, FitCalSource[]> {
  const out = new Map<string, FitCalSource[]>();
  for (const s of FIT_CAL_SOURCES) for (const p of f.sources[s].pools) out.set(p, [...(out.get(p) ?? []), s]);
  return out;
}

export interface Contamination {
  clean: boolean;
  /** The token's pools that are in a fit / calibration set, with the models that used them. */
  hits: Array<{ pool: string; sources: FitCalSource[] }>;
}

/** A token is clean when none of its pools (every pool of its token -> pools list) is in any fit / calibration set. */
export function contamination(pools: Iterable<string>, index: Map<string, FitCalSource[]>): Contamination {
  const hits: Contamination["hits"] = [];
  for (const p of new Set(pools)) {
    const s = index.get(p);
    if (s) hits.push({ pool: p, sources: s });
  }
  return { clean: hits.length === 0, hits };
}
