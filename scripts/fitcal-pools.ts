/**
 * The pools each shipped cost model was fitted or calibrated on -> data/benchmarks/fitcal-pools.json (src/lib/bench/fitcal.ts).
 *
 *   npx tsx scripts/fitcal-pools.ts [--cg-cache=/tmp/quantB/cg-cache,/tmp/tok/cg-cache]
 *
 * - singlePool (IMPACT_CALIBRATION, jupiter-2026-12-07-r2): every pool of data/benchmarks/jupiter-2026-12-07-run2.json in the
 *   train-fit or train-calibration split (runs 1 and 2, whatever their quote status: conservative).
 * - tokenWide (TOKEN_IMPACT_CALIBRATION): the venues of the train and calibration tokens of
 *   data/benchmarks/jupiter-token-2026-12-07.json (committed venue lists).
 * - learnedDepth (LEARNED_DEPTH_CALIBRATION): the venues (the model's venue rules) of the train and calibration tokens of
 *   data/benchmarks/jupiter-depth-2026-12-07.json, from the CoinGecko token -> pools lists the fit read (scratch cache of the
 *   2026-12-07 run; offline, no request). Fails when a list is missing.
 * Pool addresses only (public on-chain identifiers); no reserves or other CoinGecko fields.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { tokenPoolInputs } from "../src/lib/coingecko/token-pools";
import { IMPACT_CALIBRATION, TOKEN_IMPACT_CALIBRATION, tokenVenues } from "../src/lib/core";
import type { FitCalPools } from "../src/lib/bench/fitcal";
import { cachedTokenPools } from "./lib/cg-cache";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=") as [string, string]));
const ROOT = process.cwd();
const B = path.join(ROOT, "data", "benchmarks");
const CG = (args["cg-cache"] ?? "/tmp/quantB/cg-cache,/tmp/tok/cg-cache").split(",");
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const load = async <T>(f: string) => JSON.parse(await readFile(path.join(B, f), "utf8")) as T;
const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();

async function main() {
  const r2 = await load<{ calibration: { version: string }; pools: Array<{ address: string; split: string }> }>("jupiter-2026-12-07-run2.json");
  if (r2.calibration.version !== IMPACT_CALIBRATION.version) throw new Error(`run2 benchmark ${r2.calibration.version} is not the shipped ${IMPACT_CALIBRATION.version}`);
  const single = sorted(r2.pools.filter((p) => p.split === "train-fit" || p.split === "train-cal").map((p) => p.address));

  const tok = await load<{ calibration: { version: string }; tokens: Array<{ split: string; venueList: Array<{ address: string }> }> }>("jupiter-token-2026-12-07.json");
  if (tok.calibration.version !== TOKEN_IMPACT_CALIBRATION.version) throw new Error("token benchmark is not the shipped token-wide calibration");
  const tw = sorted(tok.tokens.filter((t) => t.split !== "test").flatMap((t) => t.venueList.map((v) => v.address)));

  const dep = await load<{ calibration: { version: string; rules: Parameters<typeof tokenVenues>[4] }; tokens: Array<{ mint: string; split: string }> }>("jupiter-depth-2026-12-07.json");
  const fitTokens = dep.tokens.filter((t) => t.split !== "test");
  const ld: string[] = [];
  const missing: string[] = [];
  for (const t of fitTokens) {
    const c = await cachedTokenPools(CG, t.mint);
    if (!c) {
      missing.push(t.mint);
      continue;
    }
    const pools = tokenPoolInputs(c.r, "solana");
    ld.push(...tokenVenues(pools, t.mint, t.mint === SOL ? USDC : SOL, IMPACT_CALIBRATION, { ...dep.calibration.rules, minShareOfDeepest: 0 }).venues.map((v) => v.address));
  }
  if (missing.length) throw new Error(`no cached pool list for ${missing.length} learned-depth fit tokens (pass --cg-cache)`);

  const out: FitCalPools = {
    version: "fitcal-2026-12-08",
    builtOn: "2026-12-08",
    description:
      "Pools whose Jupiter quotes (or whose token's quotes) fitted or calibrated a shipped cost model. A token with any of these pools in its CoinGecko token -> pools list is not a clean held-out token (src/lib/bench/fitcal.ts).",
    sources: {
      singlePool: { description: `${IMPACT_CALIBRATION.version}: pools of the pool benchmark (runs 1 + 2) in the train-fit or train-calibration split (hash of the pool address), any quote status`, pools: single },
      tokenWide: { description: `${TOKEN_IMPACT_CALIBRATION.version}: venues of the ${tok.tokens.filter((t) => t.split !== "test").length} train + calibration tokens of the token benchmark`, pools: tw },
      learnedDepth: { description: `${dep.calibration.version}: venues (venue rules, no relative cutoff) of the ${fitTokens.length} train + calibration tokens of the depth benchmark, from their 2026-12-07 pool lists`, pools: sorted(ld) },
    },
  };
  await writeFile(path.join(B, "fitcal-pools.json"), JSON.stringify(out, null, 1) + "\n");
  const all = new Set([...single, ...tw, ...ld]);
  console.log(`fitcal-pools: singlePool ${single.length}, tokenWide ${tw.length}, learnedDepth ${out.sources.learnedDepth.pools.length}; ${all.size} distinct`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
