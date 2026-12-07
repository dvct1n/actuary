/**
 * Statistical rigor for the backtest claims (out-of-time test window, the same data and settings as
 * scripts/graveyard-story.ts). Deterministic: every resample comes from a fixed seed.
 *
 * 1. Representative setting (story-latest.json `representative`): 95% bootstrap intervals for the naive and honest total
 *    returns (the cash-limited portfolio, 10% of equity per trade), for honest - naive, and for filter - placebo median at
 *    each maxP7d (10 placebo filters with the filter's keep rate, re-drawn inside each resample). Two block bootstraps:
 *    by pool (pools drawn with replacement, all of a pool's trades together) and by entry day (calendar days drawn with
 *    replacement, all of that day's entries together).
 *
 * 2. The 192-setting sweep, multiple testing. A per-signal statistic so that one joint bootstrap covers all settings:
 *    g = ln(1 + 0.1 R), R = the signal's return with $1,000 in (10% of the $10,000 start) = its contribution to log growth
 *    at the backtest's sizing. Per setting:
 *      filter vs placebo  d = mean g of the signals the filter keeps - mean g of all signals (a random filter with the same
 *                         keep rate has the second as its expectation, so this is "filter minus placebo" without placebo noise)
 *      honest < naive     d = mean g naive - mean g honest
 *    H0 for every setting: d <= 0. Pools (or entry days) are resampled jointly for all settings, which keeps the strong
 *    dependence between settings. Reported: White's Reality Check and Hansen's SPA p-values (H0: no setting has d > 0),
 *    Romano-Wolf stepdown adjusted p-values per setting (family-wise error control), and the counts of settings
 *    significant at 5% before and after the correction.
 *
 *   npx tsx scripts/stats.ts [--out=data/models/stats-latest.json] [--B=2000]
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  DAY,
  HONEST_VARIANT,
  NAIVE_VARIANT,
  clusterBootstrapWeights,
  costTrade,
  multipleTests,
  percentileCI,
  portfolioFromPaths,
  preparePools,
  runVariant,
  type StrategyParams,
  type TradePath,
} from "../src/lib/core";
import { getDataset, getModelFile, getUniverse } from "../src/lib/server/dataset";
import { DEATH_CFG, makeSplit } from "../src/lib/server/split";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  }),
) as Record<string, string>;
const OUT = path.resolve(process.cwd(), args.out ?? "data/models/stats-latest.json");
const STORY = path.resolve(process.cwd(), "data/models/story-latest.json");
const B_SWEEP = Number(args.B ?? 2000);
const B_REP = Number(args.Brep ?? 1000);
const SEED = 20261207;
const PLACEBO_SEEDS = 10;
const MAX_P7D = [0.2, 0.1, 0.05];
const PRIMARY = 0.1;
const SIGNAL_USD = 1000;
const FRAC = 0.1;
const ALPHA = 0.05;

// Same grid as scripts/graveyard-story.ts.
const GRID = {
  entryAgeDays: [1, 2, 3, 7],
  minVolume24hUsd: [5_000, 20_000, 50_000, 100_000],
  holdDays: [3, 7, 14, 30],
  exits: [
    { name: "none", tp: undefined, sl: undefined },
    { name: "TP100/SL50", tp: 100, sl: 50 },
    { name: "TP50/SL20", tp: 50, sl: 20 },
  ],
};

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}
const r2 = (x: number) => Math.round(x * 100) / 100;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

async function main() {
  const t0 = Date.now();
  const ds = await getDataset();
  const u = await getUniverse();
  const mf = await getModelFile();
  const story = JSON.parse(readFileSync(STORY, "utf8"));
  const split = makeSplit(u.pools, u.asOf, (mf.maskedFeatures as string[] | undefined) ?? undefined);
  if (split.model.modelVersion !== story.split.modelVersion) throw new Error("split model differs from story-latest.json: re-run graveyard-story.ts first");
  const pre = preparePools(u.pools, { endT: u.asOf, deathConfig: DEATH_CFG });
  const testOpts = { endT: u.asOf, deathConfig: DEATH_CFG, startT: split.splitT };

  // ------------------------------------------------------------ 1. representative setting, portfolio level
  const rp = story.representative.params as StrategyParams;
  const repParams: StrategyParams = { ...rp };
  const naiveC = runVariant(u.pools, repParams, testOpts, NAIVE_VARIANT, pre).candidates;
  const honestRun = runVariant(u.pools, { ...repParams, maxP7d: 1 }, split.options, HONEST_VARIANT, pre);
  const honestC = honestRun.candidates;
  const check = {
    naive: portfolioFromPaths(naiveC, pre, repParams, false).summary.totalReturnPct,
    honest: portfolioFromPaths(honestC, pre, repParams, true).summary.totalReturnPct,
  };
  if (Math.abs(check.naive - story.representative.test.naive.totalReturnPct) > 0.01 || Math.abs(check.honest - story.representative.test.honest.totalReturnPct) > 0.01)
    throw new Error(`representative does not reproduce story-latest.json: ${JSON.stringify(check)}`);

  const repBoot = (clusterOf: (p: TradePath) => string, seed: number) => {
    const keys = [...new Set(honestC.map(clusterOf))].sort();
    const idx = new Map(keys.map((k, i) => [k, i]));
    const W = clusterBootstrapWeights(keys.length, B_REP, seed);
    const rep = (paths: TradePath[], w: Int32Array) => {
      const out: TradePath[] = [];
      for (const p of paths) for (let k = 0; k < w[idx.get(clusterOf(p))!]; k++) out.push(p);
      return out;
    };
    const naive: number[] = [];
    const honest: number[] = [];
    const filt: Record<string, number[]> = {};
    const plac: Record<string, number[]> = {};
    for (const m of MAX_P7D) {
      filt[m] = [];
      plac[m] = [];
    }
    let b = 0;
    for (const w of W) {
      const h = rep(honestC, w);
      naive.push(portfolioFromPaths(rep(naiveC, w), pre, repParams, false).summary.totalReturnPct);
      honest.push(portfolioFromPaths(h, pre, repParams, true).summary.totalReturnPct);
      for (const m of MAX_P7D) {
        const kept = h.filter((p) => (p.p7d ?? 1) <= m);
        const keepRate = honestC.filter((p) => (p.p7d ?? 1) <= m).length / honestC.length;
        filt[m].push(portfolioFromPaths(kept, pre, repParams, true).summary.totalReturnPct);
        // Placebo inside the resample: random subsets of the resampled signals with the filter's keep rate.
        const pr: number[] = [];
        for (let s = 0; s < PLACEBO_SEEDS; s++) {
          let st = (seed ^ (b * 7919 + s * 104729)) >>> 0;
          const rnd = () => ((st = (Math.imul(st ^ (st >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 4294967296);
          pr.push(portfolioFromPaths(h.filter(() => rnd() < keepRate), pre, repParams, true).summary.totalReturnPct);
        }
        plac[m].push(median(pr));
      }
      b++;
    }
    const ci = (xs: number[]) => percentileCI(xs).map(r2) as [number, number];
    const out: Record<string, unknown> = {
      clusters: keys.length,
      naiveTotalReturnPct: ci(naive),
      honestTotalReturnPct: ci(honest),
      honestMinusNaivePp: ci(honest.map((x, i) => x - naive[i])),
      shareHonestBelowNaive: naive.filter((x, i) => honest[i] < x).length / naive.length,
    };
    for (const m of MAX_P7D) {
      const d = filt[m].map((x, i) => x - plac[m][i]);
      out[`filterMinusPlaceboPp@${m}`] = { ci95: ci(d), pOneSided: r6((d.filter((x) => x <= 0).length + 1) / (d.length + 1)) };
      out[`filterTotalReturnPct@${m}`] = ci(filt[m]);
    }
    return out;
  };
  const repStats = {
    params: rp,
    exits: story.representative.exits,
    point: {
      naiveTotalReturnPct: r2(check.naive),
      honestTotalReturnPct: r2(check.honest),
      filterTotalReturnPct: Object.fromEntries(MAX_P7D.map((m) => [m, story.representative.test.filtered[String(m)].totalReturnPct])),
      placeboMedianPct: story.representative.test.placeboMedianPct,
    },
    byPool: repBoot((p) => p.address, SEED),
    byEntryDay: repBoot((p) => String(Math.floor(p.entryT / DAY)), SEED + 1),
  };
  console.log("representative", JSON.stringify(repStats, null, 1));

  // ------------------------------------------------------------ 2. sweep, signal level
  interface SettingSig {
    name: string;
    honest: { c: string; d: number; g: number; p7d: number }[];
    naive: { c: string; d: number; g: number }[];
  }
  const g = (p: TradePath, costs: boolean) => Math.log(1 + FRAC * (costTrade(p, SIGNAL_USD, costs).returnPct / 100));
  const settings: SettingSig[] = [];
  for (const A of GRID.entryAgeDays)
    for (const V of GRID.minVolume24hUsd)
      for (const H of GRID.holdDays)
        for (const ex of GRID.exits) {
          const p: StrategyParams = { entryAgeDays: A, minVolume24hUsd: V, holdDays: H };
          if (ex.tp !== undefined) p.takeProfitPct = ex.tp;
          if (ex.sl !== undefined) p.stopLossPct = ex.sl;
          const hc = runVariant(u.pools, { ...p, maxP7d: 1 }, split.options, HONEST_VARIANT, pre).candidates;
          const nc = runVariant(u.pools, p, testOpts, NAIVE_VARIANT, pre).candidates;
          settings.push({
            name: `age${A}|vol${V}|hold${H}|${ex.name}`,
            honest: hc.map((x) => ({ c: x.address, d: Math.floor(x.entryT / DAY), g: g(x, true), p7d: x.p7d ?? 1 })),
            naive: nc.map((x) => ({ c: x.address, d: Math.floor(x.entryT / DAY), g: g(x, false) })),
          });
        }
  console.log(`sweep signals built: ${settings.length} settings in ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  type Key = (x: { c: string; d: number }) => string;
  const runFamily = (key: Key, seed: number) => {
    const ids = new Map<string, number>();
    for (const s of settings) for (const x of [...s.honest, ...s.naive]) if (!ids.has(key(x))) ids.set(key(x), ids.size);
    const W = clusterBootstrapWeights(ids.size, B_SWEEP, seed);
    // Per setting: arrays of (cluster index, g) for each part.
    const part = (xs: { c: string; d: number; g: number }[]) => ({ ci: Int32Array.from(xs.map((x) => ids.get(key(x))!)), g: Float64Array.from(xs.map((x) => x.g)) });
    const mean = (pt: { ci: Int32Array; g: Float64Array }, w: Int32Array | null) => {
      let s = 0;
      let n = 0;
      for (let i = 0; i < pt.g.length; i++) {
        const k = w ? w[pt.ci[i]] : 1;
        s += k * pt.g[i];
        n += k;
      }
      return n ? s / n : NaN;
    };
    const fam = (stat: (w: Int32Array | null, s: number) => number) => {
      const d = settings.map((_, s) => stat(null, s));
      const dStar = W.map((w) => settings.map((_, s) => stat(w, s)));
      // A resample can drop every signal of a small part (NaN): treat as no difference for that replicate.
      for (const row of dStar) for (let s = 0; s < row.length; s++) if (!Number.isFinite(row[s])) row[s] = d[s];
      const mt = multipleTests({ d, dStar, nClusters: ids.size });
      return { d, ...mt };
    };
    const parts = settings.map((s) => ({
      honest: part(s.honest),
      naive: part(s.naive),
      kept: Object.fromEntries(MAX_P7D.map((m) => [m, part(s.honest.filter((x) => x.p7d <= m))])),
    }));
    const gap = fam((w, s) => mean(parts[s].naive, w) - mean(parts[s].honest, w));
    const filters = Object.fromEntries(MAX_P7D.map((m) => [m, fam((w, s) => mean(parts[s].kept[m], w) - mean(parts[s].honest, w))]));
    // All 576 (setting, maxP7d) pairs as one family.
    const all = (() => {
      const d: number[] = [];
      const dStar: number[][] = W.map(() => []);
      for (const m of MAX_P7D) {
        const f = filters[m];
        d.push(...f.d);
      }
      W.forEach((w, b) => {
        for (const m of MAX_P7D)
          for (let s = 0; s < settings.length; s++) {
            const v = mean(parts[s].kept[m], w) - mean(parts[s].honest, w);
            dStar[b].push(Number.isFinite(v) ? v : filters[m].d[s]);
          }
      });
      return multipleTests({ d, dStar, nClusters: ids.size });
    })();
    const summarize = (f: { d: number[]; rawP: number[]; romanoWolfP: number[]; whiteRcP: number; hansenSpaP: number }) => ({
      settingsWithPositiveD: f.d.filter((x) => x > 0).length,
      significantRawAt5pct: f.rawP.filter((p) => p < ALPHA).length,
      significantRomanoWolfAt5pct: f.romanoWolfP.filter((p) => p < ALPHA).length,
      whiteRealityCheckP: r6(f.whiteRcP),
      hansenSpaP: r6(f.hansenSpaP),
      minRomanoWolfP: r6(Math.min(...f.romanoWolfP)),
      medianD: r6(median(f.d)),
    });
    return {
      clusters: ids.size,
      honestBelowNaive: summarize(gap),
      filterBeatsPlacebo: Object.fromEntries(MAX_P7D.map((m) => [m, summarize(filters[m])])),
      filterBeatsPlaceboAll576: {
        significantRawAt5pct: all.rawP.filter((p) => p < ALPHA).length,
        significantRomanoWolfAt5pct: all.romanoWolfP.filter((p) => p < ALPHA).length,
        whiteRealityCheckP: r6(all.whiteRcP),
        hansenSpaP: r6(all.hansenSpaP),
      },
      perSetting: settings.map((s, i) => ({
        setting: s.name,
        nHonest: s.honest.length,
        nNaive: s.naive.length,
        gap: { d: r6(gap.d[i]), rawP: r6(gap.rawP[i]), rwP: r6(gap.romanoWolfP[i]) },
        ...Object.fromEntries(
          MAX_P7D.map((m) => [`filter@${m}`, { kept: parts[i].kept[m].g.length, d: r6(filters[m].d[i]), rawP: r6(filters[m].rawP[i]), rwP: r6(filters[m].romanoWolfP[i]) }]),
        ),
      })),
    };
  };
  const byPool = runFamily((x) => x.c, SEED + 2);
  console.log("sweep by pool", JSON.stringify({ ...byPool, perSetting: undefined }, null, 1));
  const byDay = runFamily((x) => String(x.d), SEED + 3);
  console.log("sweep by entry day", JSON.stringify({ ...byDay, perSetting: undefined }, null, 1));

  const out = {
    schema: "actuary.backtest-stats/v1",
    generatedAt: new Date().toISOString(),
    dataVersion: ds.dataVersion,
    snapshot: ds.file,
    backtestVersion: story.backtestVersion,
    splitIso: story.split.splitIso,
    modelVersion: split.model.modelVersion,
    seed: SEED,
    representative: { ...repStats, bootstrap: { B: B_REP, level: 0.95, placeboSeeds: PLACEBO_SEEDS, statistic: "portfolio total return % (10% of equity per trade, cash-limited)" } },
    sweep: {
      settings: settings.length,
      primaryMaxP7d: PRIMARY,
      statistic: `per-signal g = ln(1 + ${FRAC} R), R after costs with $${SIGNAL_USD} in; filter d = mean g kept - mean g all (the placebo's expectation); gap d = mean g naive - mean g honest`,
      bootstrap: { B: B_SWEEP, alpha: ALPHA },
      byPool,
      byEntryDay: { ...byDay, perSetting: undefined },
    },
    elapsedMs: Date.now() - t0,
  };
  writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(`wrote ${OUT} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
