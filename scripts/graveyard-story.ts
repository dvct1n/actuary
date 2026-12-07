/**
 * The demo narrative, from real data, without cherry-picking:
 *   "buy new pools that traded >= $V in their last 24h when they are A days old, hold up to H days"
 * swept over a small grid of natural settings. For every setting we run, on the SAME out-of-time window
 * (entries after the survival model's training cut-off, lib/server/split.ts):
 *   naive          survivors only, no costs               (the usual backtest)
 *   honest         graveyard included, AMM costs, death exits
 *   honest+filter  honest, skipping entries whose model p7d > maxP7d (model trained only on data <= splitT)
 * and count how many settings show each pattern:
 *   (i)   naive looks strongly profitable:          naive total return >= +20%
 *   (ii)  the graveyard makes it much worse:        honest <= naive - 25 pp AND >= 30% of honest trades are in pools dead by end of data
 *   (iii) the survival filter helps (per maxP7d):   honest+filter total return > honest total return, with >= 10 filtered trades
 *   (iii*) ...and it beats a PLACEBO filter: the median of 10 random filters that keep the same share of signals
 *         (a filter that just trades less pays less in costs, so "fewer trades" alone must not count as skill)
 * The thresholds above were fixed before looking at the sweep. The representative setting is the most
 * "typical" member of the (i)+(ii) group (closest to its median on naive, honest and filter-delta ranks),
 * NOT the most dramatic one. Everything (every row of the sweep) is written to data/models/story-latest.json.
 *
 *   npx tsx scripts/graveyard-story.ts [--out=data/models/story-latest.json]
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  BACKTEST_VERSION,
  POINT_IN_TIME_MASK,
  HONEST_VARIANT,
  NAIVE_VARIANT,
  preparePools,
  runVariant,
  type BacktestOptions,
  type StrategyParams,
} from "../src/lib/core";
import type { BacktestSummary } from "../src/lib/types";
import { getDataset, getModelFile, getUniverse } from "../src/lib/server/dataset";
import { DEATH_CFG, makeSplit, TRAIN_FRAC } from "../src/lib/server/split";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  }),
) as Record<string, string>;
const OUT = path.resolve(process.cwd(), args.out ?? "data/models/story-latest.json");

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
const MAX_P7D = [0.2, 0.1, 0.05];
const PRIMARY_MAX_P7D = 0.1; // ~ the median p7d of entry signals: "skip the riskier half"
const RULES = { naiveMinPct: 20, gapMinPp: 25, graveyardMinPct: 30, filterMinTrades: 10 };
const PLACEBO_SEEDS = 10;

/** Deterministic uniform [0,1) from a string (FNV-1a + mulberry-style finaliser). */
function hash01(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

type Slim = Omit<BacktestSummary, "equity">;
const slim = (s: BacktestSummary): Slim => {
  const { equity: _e, ...rest } = s;
  void _e;
  const r: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest)) r[k] = typeof v === "number" ? Math.round(v * 100) / 100 : v;
  return r as unknown as Slim;
};

interface Row {
  params: StrategyParams;
  exits: string;
  full: { naive: Slim; honest: Slim };
  test: { naive: Slim; honest: Slim; filtered: Record<string, Slim>; placeboMedianPct: Record<string, number>; placeboBeatenShare: Record<string, number> };
  pattern: { i: boolean; ii: boolean; iii: Record<string, boolean>; iiiVsPlacebo: Record<string, boolean> };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
}

async function main() {
  const t0 = Date.now();
  const ds = await getDataset();
  const u = await getUniverse();
  const mf = await getModelFile();
  const masked = (mf.maskedFeatures as string[] | undefined) ?? [...POINT_IN_TIME_MASK];
  const split = makeSplit(u.pools, u.asOf, masked);
  const pre = preparePools(u.pools, { endT: u.asOf, deathConfig: DEATH_CFG });
  const fullOpts: BacktestOptions = { endT: u.asOf, deathConfig: DEATH_CFG };
  const testOpts: BacktestOptions = { endT: u.asOf, deathConfig: DEATH_CFG, startT: split.splitT };
  console.log(`universe ${u.pools.length} pools; split ${new Date(split.splitT * 1000).toISOString().slice(0, 10)} (model ${split.model.modelVersion}, ${split.model.nObservations} obs)`);

  const rows: Row[] = [];
  for (const A of GRID.entryAgeDays)
    for (const V of GRID.minVolume24hUsd)
      for (const H of GRID.holdDays)
        for (const ex of GRID.exits) {
          const p: StrategyParams = { entryAgeDays: A, minVolume24hUsd: V, holdDays: H };
          if (ex.tp !== undefined) p.takeProfitPct = ex.tp;
          if (ex.sl !== undefined) p.stopLossPct = ex.sl;
          const run = (o: BacktestOptions, v: typeof NAIVE_VARIANT, pp: StrategyParams = p) => slim(runVariant(u.pools, pp, o, v, pre).summary);
          const honestRun = runVariant(u.pools, p, testOpts, HONEST_VARIANT, pre);
          const test = {
            naive: run(testOpts, NAIVE_VARIANT),
            honest: slim(honestRun.summary),
            filtered: {} as Record<string, Slim>,
            placeboMedianPct: {} as Record<string, number>,
            placeboBeatenShare: {} as Record<string, number>,
          };
          for (const m of MAX_P7D) {
            const fr = runVariant(u.pools, { ...p, maxP7d: m }, split.options, HONEST_VARIANT, pre);
            test.filtered[String(m)] = slim(fr.summary);
            // Placebo: keep a random subset of the same signals with the same keep rate (one signal per pool,
            // so subsetting pools subsets signals). Same window, same costs, same portfolio.
            const keep = honestRun.candidates.length ? fr.candidates.length / honestRun.candidates.length : 0;
            const pr: number[] = [];
            for (let seed = 0; seed < PLACEBO_SEEDS; seed++) {
              const sub = u.pools.filter((x) => hash01(x.address + ":" + seed) < keep);
              const subPre = { endT: pre.endT, ctxs: pre.ctxs.filter((c) => hash01(c.pool.address + ":" + seed) < keep) };
              pr.push(runVariant(sub, p, testOpts, HONEST_VARIANT, subPre).summary.totalReturnPct);
            }
            test.placeboMedianPct[String(m)] = Math.round(median(pr) * 100) / 100;
            test.placeboBeatenShare[String(m)] = pr.filter((x) => fr.summary.totalReturnPct > x).length / pr.length;
          }
          const i = test.naive.totalReturnPct >= RULES.naiveMinPct;
          const ii =
            test.honest.totalReturnPct <= test.naive.totalReturnPct - RULES.gapMinPp && (test.honest.graveyardTradesPct ?? 0) >= RULES.graveyardMinPct;
          const iii: Record<string, boolean> = {};
          const iiiVsPlacebo: Record<string, boolean> = {};
          for (const m of MAX_P7D) {
            const f = test.filtered[String(m)];
            iii[String(m)] = f.trades >= RULES.filterMinTrades && f.totalReturnPct > test.honest.totalReturnPct;
            iiiVsPlacebo[String(m)] = iii[String(m)] && f.totalReturnPct > test.placeboMedianPct[String(m)];
          }
          rows.push({
            params: p,
            exits: ex.name,
            full: { naive: run(fullOpts, NAIVE_VARIANT), honest: run(fullOpts, HONEST_VARIANT) },
            test,
            pattern: { i, ii, iii, iiiVsPlacebo },
          });
        }

  // ---- distribution
  const N = rows.length;
  const cnt = (f: (r: Row) => boolean) => rows.filter(f).length;
  const dist: Record<string, number> = {
    settings: N,
    i_naiveProfitable: cnt((r) => r.pattern.i),
    ii_honestMuchWorse: cnt((r) => r.pattern.ii),
    i_and_ii: cnt((r) => r.pattern.i && r.pattern.ii),
    honestPositive: cnt((r) => r.test.honest.totalReturnPct > 0),
    naiveBeatsHonest: cnt((r) => r.test.naive.totalReturnPct > r.test.honest.totalReturnPct),
  };
  for (const m of MAX_P7D) {
    dist[`iii_filterHelps@${m}`] = cnt((r) => r.pattern.iii[String(m)]);
    dist[`i_ii_iii@${m}`] = cnt((r) => r.pattern.i && r.pattern.ii && r.pattern.iii[String(m)]);
    dist[`iiiStar_beatsPlacebo@${m}`] = cnt((r) => r.pattern.iiiVsPlacebo[String(m)]);
    dist[`i_ii_iiiStar@${m}`] = cnt((r) => r.pattern.i && r.pattern.ii && r.pattern.iiiVsPlacebo[String(m)]);
    dist[`filteredPositive@${m}`] = cnt((r) => r.test.filtered[String(m)].totalReturnPct > 0);
    dist[`filterHelpsGivenEnoughTrades_den@${m}`] = cnt((r) => r.test.filtered[String(m)].trades >= RULES.filterMinTrades);
  }
  const k = String(PRIMARY_MAX_P7D);
  const deltas = rows.filter((r) => r.test.filtered[k].trades >= RULES.filterMinTrades).map((r) => r.test.filtered[k].totalReturnPct - r.test.honest.totalReturnPct);
  const summaryStats = {
    medianNaiveTestPct: median(rows.map((r) => r.test.naive.totalReturnPct)),
    medianHonestTestPct: median(rows.map((r) => r.test.honest.totalReturnPct)),
    medianGraveyardSharePct: median(rows.map((r) => r.test.honest.graveyardTradesPct ?? 0)),
    medianFilterDeltaPp: median(deltas),
    filterDeltaPpRange: deltas.length ? [Math.min(...deltas), Math.max(...deltas)] : null,
  };

  // ---- representative pick: the median member of the (i)+(ii) group (or of all rows if that is empty)
  const pool = rows.filter((r) => r.pattern.i && r.pattern.ii);
  const group = pool.length ? pool : rows;
  const rank = (vals: number[]) => {
    const s = [...vals].map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
    const r = new Array<number>(vals.length);
    s.forEach(([, i], j) => (r[i] = vals.length > 1 ? j / (vals.length - 1) : 0.5));
    return r;
  };
  const rn = rank(group.map((r) => r.test.naive.totalReturnPct));
  const rh = rank(group.map((r) => r.test.honest.totalReturnPct));
  const rf = rank(group.map((r) => r.test.filtered[k].totalReturnPct - r.test.honest.totalReturnPct));
  let best = 0;
  let bestD = Infinity;
  group.forEach((_, i) => {
    const d = (rn[i] - 0.5) ** 2 + (rh[i] - 0.5) ** 2 + (rf[i] - 0.5) ** 2;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  const rep = group[best];

  const out = {
    schema: "actuary.graveyard-story/v1",
    generatedAt: new Date().toISOString(),
    backtestVersion: BACKTEST_VERSION,
    dataVersion: ds.dataVersion,
    snapshot: ds.file,
    universePools: u.pools.length,
    split: { splitT: split.splitT, splitIso: new Date(split.splitT * 1000).toISOString(), trainFrac: TRAIN_FRAC, modelVersion: split.model.modelVersion, maskedFeatures: split.maskedFeatures },
    testWindow: { startIso: new Date(split.splitT * 1000).toISOString(), endIso: new Date(u.asOf * 1000).toISOString() },
    sizing: "10% of marked-to-market equity per trade, $10,000 start, cash-limited",
    rules: { ...RULES, maxP7d: MAX_P7D, primaryMaxP7d: PRIMARY_MAX_P7D },
    grid: { ...GRID, exits: GRID.exits.map((e) => e.name) },
    distribution: dist,
    summaryStats,
    representative: {
      how: pool.length
        ? "median member of the settings that satisfy (i) and (ii) (closest to rank 0.5 on naive, honest and filter delta)"
        : "no setting satisfies (i)+(ii); median member of all settings",
      groupSize: group.length,
      ...rep,
    },
    rows,
    elapsedMs: Date.now() - t0,
  };
  writeFileSync(OUT, JSON.stringify(out, null, 1));

  const fmt = (s: Slim) =>
    `ret ${s.totalReturnPct.toFixed(1)}% | maxDD ${s.maxDrawdownPct.toFixed(1)}% | CVaR95 ${s.cvar95Pct.toFixed(1)}% | dead-in-trade ${s.deadTradesPct.toFixed(1)}% | graveyard ${(s.graveyardTradesPct ?? 0).toFixed(1)}% | trades ${s.trades} | avg trade ${(s.avgTradeReturnPct ?? 0).toFixed(1)}%`;
  console.log("\ndistribution:", dist);
  console.log("stats:", summaryStats);
  console.log(`\nrepresentative (${out.representative.how}; group ${group.length}):`, JSON.stringify(rep.params), rep.exits);
  console.log(" test naive   ", fmt(rep.test.naive));
  console.log(" test honest  ", fmt(rep.test.honest));
  for (const m of MAX_P7D)
    console.log(` test filt@${m}`.padEnd(15), fmt(rep.test.filtered[String(m)]), `| placebo median ${rep.test.placeboMedianPct[String(m)]}% (beats ${rep.test.placeboBeatenShare[String(m)] * 100}% of placebos)`);
  console.log(" full naive   ", fmt(rep.full.naive));
  console.log(" full honest  ", fmt(rep.full.honest));
  console.log(`\nwrote ${OUT} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
