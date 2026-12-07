/**
 * Data-driven sizing for the Risk Card: an empirical, death-aware Kelly fraction per bucket of observable features.
 *
 * Samples ("would-be trades"): for every pool in the universe and every entry age 1, 8, 15, ... 365 days (non-overlapping
 * 7-day holds), buy at the first daily close at that age and hold 7 days (the card's horizon), exactly as the honest
 * backtest does it (src/lib/core/backtest.ts, HONEST_VARIANT): calibrated entry and exit costs at COST_SIZE_USD, forced exit
 * when the app's death rule fires point-in-time. Pools already dead at entry are left out (the card BLOCKs them).
 * Each sample has its return after costs, whether the pool was declared dead during the hold, and its bucket
 * (age x 24h volume x model P(death 7d) at entry; buckets in core/sizing.ts, fixed before looking at returns).
 *
 * Kelly per bucket: f* = argmax mean ln(1 + f R) over the bucket's samples (death outcomes included), the bucket shrunk
 * toward the pooled distribution with K pseudo-observations, then half-Kelly. A bucket whose shrunk mean return is <= 0
 * gets 0.
 *
 * Out-of-time check: the table is fitted on training-window samples (entry and full hold <= splitT, p7d from the split
 * model, lib/server/split.ts) and applied to test-window samples (entries >= splitT, p7d from the same split model).
 * Compared rules: the new table, the old illustrative rule (half Kelly with p = 0.55, b = 1, d = p7d), the pooled Kelly
 * (no buckets) and fixed fractions. Metric: mean ln(1 + f R) per signal, with a pool-cluster bootstrap 95% interval.
 *
 * Deployed table (what the card reads, src/lib/core/sizing-table.ts): a bucket gets a fraction only if its edge test passes in
 * the training window (alpha 0.1) AND again in the later window at alpha / (buckets carried over); the fraction is the smaller
 * of the two windows' half-Kelly fractions. Everything else gets 0: no positive edge found historically.
 *
 *   npx tsx scripts/sizing.ts [--out=data/models/sizing-latest.json] [--write-table=1]
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  DAY,
  HONEST_VARIANT,
  buildSizingTable,
  clusterBootstrapWeights,
  computeFeatures,
  costTrade,
  deadSpellAt,
  deathAwareKelly,
  empiricalKelly,
  percentileCI,
  predictDeath,
  preparePools,
  runVariant,
  replicateSizing,
  sizingFor,
  type PoolCtx,
  type SizingTable,
} from "../src/lib/core";
import { getDataset, getModelFile, getUniverse } from "../src/lib/server/dataset";
import { DEATH_CFG, makeSplit } from "../src/lib/server/split";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  }),
) as Record<string, string>;
const OUT = path.resolve(process.cwd(), args.out ?? "data/models/sizing-latest.json");
const WRITE_TABLE = args["write-table"] === "1" || args["write-table"] === "true";

// Pre-declared settings (fixed before the out-of-time evaluation was run).
const HOLD_DAYS = 7;
const AGES = Array.from({ length: 53 }, (_, k) => 1 + 7 * k); // 1, 8, ..., 365
const COST_SIZE_USD = 25; // the card's default size: costs at the low end of what a card user pays
const SENSITIVITY_COST_SIZE_USD = 1000;
const SHRINK_K = 100;
const MULTIPLIER = 0.5;
const CAP = 1;
const B = 2000;
const SEED = 20261207;
/**
 * Edge test (added after the first run showed that the top 50 of 24,354 training samples carry the whole training-window
 * mean): a bucket gets a fraction only if its own mean return is > 0 with 90% one-sided confidence (pool-cluster bootstrap).
 */
const EDGE_TEST = { alpha: 0.1, B: 1000, seed: SEED };
const OLD = { p: 0.55, b: 1, multiplier: 0.5 };
const FIXED = [0.01, 0.025, 0.1];

interface Outcome {
  address: string;
  cluster: string;
  entryT: number;
  ageDays: number;
  volume24hUsd: number;
  p7d: number;
  r: number;
  rAtSensitivity: number;
  died: boolean;
}

async function main() {
  const t0 = Date.now();
  const ds = await getDataset();
  const u = await getUniverse();
  const mf = await getModelFile();
  const masked = (mf.maskedFeatures as string[] | undefined) ?? undefined;
  const split = makeSplit(u.pools, u.asOf, masked);
  const pre = preparePools(u.pools, { endT: u.asOf, deathConfig: DEATH_CFG });
  const ctxBy = new Map(pre.ctxs.map((c) => [c.pool.address, c as PoolCtx]));
  console.log(`universe ${u.pools.length} pools; split ${new Date(split.splitT * 1000).toISOString().slice(0, 10)}`);

  const outcomes: Outcome[] = [];
  let deadAtEntry = 0;
  for (const A of AGES) {
    // The split model scores every signal (maxP7d 1 keeps all); allowLookahead only so that training-window signals get
    // a score too (their returns are never used to fit that model; see the caveat in docs/METHODOLOGY.md).
    const run = runVariant(
      u.pools,
      { entryAgeDays: A, holdDays: HOLD_DAYS, maxP7d: 1 },
      { model: split.model, startT: 0, endT: u.asOf, deathConfig: DEATH_CFG, allowLookahead: true },
      HONEST_VARIANT,
      pre,
    );
    for (const p of run.candidates) {
      if (p.entryT + HOLD_DAYS * DAY > u.asOf) continue; // incomplete hold
      const ctx = ctxBy.get(p.address)!;
      if (deadSpellAt(ctx.timeline, p.entryT)) {
        deadAtEntry++;
        continue;
      }
      const f = computeFeatures(ctx.pool, p.entryT);
      outcomes.push({
        address: p.address,
        cluster: p.address,
        entryT: p.entryT,
        ageDays: f.ageDays,
        volume24hUsd: Math.expm1(f.logVolume24hUsd),
        p7d: p.p7d ?? predictDeath(split.model, f).p7d,
        r: costTrade(p, COST_SIZE_USD, true).returnPct / 100,
        rAtSensitivity: costTrade(p, SENSITIVITY_COST_SIZE_USD, true).returnPct / 100,
        died: p.poolDied,
      });
    }
  }
  const train = outcomes.filter((o) => o.entryT + HOLD_DAYS * DAY <= split.splitT);
  const test = outcomes.filter((o) => o.entryT >= split.splitT);
  console.log(`samples ${outcomes.length} (train ${train.length}, test ${test.length}); dead at entry skipped ${deadAtEntry}`);

  const meta = (version: string, description: string, costSizeUsd = COST_SIZE_USD, edgeTest = true) => ({
    version,
    description,
    horizonDays: HOLD_DAYS,
    costSizeUsd,
    k: SHRINK_K,
    multiplier: MULTIPLIER,
    cap: CAP,
    ...(edgeTest ? { edgeTest: EDGE_TEST } : {}),
  });
  const trainDesc = `training window (entries and holds up to ${new Date(split.splitT * 1000).toISOString().slice(0, 10)}), split-model p7d`;
  const trainTable = buildSizingTable(train, meta("sizing-train", trainDesc));
  const trainTablePlain = buildSizingTable(train, meta("sizing-train-plain", trainDesc + ", no edge test", COST_SIZE_USD, false));
  const trainTableSens = buildSizingTable(
    train.map((o) => ({ ...o, r: o.rAtSensitivity })),
    meta("sizing-train-1000", "training window, costs at $1,000", SENSITIVITY_COST_SIZE_USD),
  );
  const pooledTrain = empiricalKelly(train.map((o) => ({ r: o.r })), { multiplier: MULTIPLIER, cap: CAP });

  // ---- out-of-time evaluation
  const addrs = [...new Set(test.map((o) => o.address))].sort();
  const cid = new Map(addrs.map((a, i) => [a, i]));
  const rules: Record<string, (o: Outcome) => number> = {
    empiricalBucketKelly: (o) => sizingFor(trainTable, o).stats.fraction,
    empiricalBucketKellyNoEdgeTest: (o) => sizingFor(trainTablePlain, o).stats.fraction,
    oldIllustrativeKelly: (o) => deathAwareKelly({ p: OLD.p, b: OLD.b, d: o.p7d, multiplier: OLD.multiplier }).fraction,
    pooledEmpiricalKelly: () => pooledTrain.fraction,
  };
  for (const f of FIXED) rules[`fixed${(f * 100).toFixed(1)}%`] = () => f;
  const evalRule = (fr: (o: Outcome) => number) => {
    const g = test.map((o) => Math.log(1 + fr(o) * o.r));
    const fs = test.map(fr);
    return { g, fs };
  };
  const weights = clusterBootstrapWeights(addrs.length, B, SEED);
  const meanW = (g: number[], w: Int32Array | null) => {
    let s = 0;
    let n = 0;
    for (let i = 0; i < test.length; i++) {
      const m = w ? w[cid.get(test[i].address)!] : 1;
      s += m * g[i];
      n += m;
    }
    return n ? s / n : 0;
  };
  const oot: Record<string, unknown> = {};
  const gs: Record<string, number[]> = {};
  for (const [name, fr] of Object.entries(rules)) {
    const { g, fs } = evalRule(fr);
    gs[name] = g;
    const boot = weights.map((w) => meanW(g, w));
    oot[name] = {
      meanLogGrowthPerSignal: meanW(g, null),
      ci95: percentileCI(boot),
      sumLogGrowth: g.reduce((a, b) => a + b, 0),
      meanFraction: fs.reduce((a, b) => a + b, 0) / fs.length,
      shareOfSignalsSized: fs.filter((f) => f > 0).length / fs.length,
    };
  }
  const diff = (a: string, b: string) => {
    const g = gs[a].map((x, i) => x - gs[b][i]);
    const boot = weights.map((w) => meanW(g, w));
    return { mean: meanW(g, null), ci95: percentileCI(boot), pOneSidedLeq0: (boot.filter((x) => x <= 0).length + 1) / (B + 1) };
  };
  const comparisons = {
    "empiricalBucketKelly - oldIllustrativeKelly": diff("empiricalBucketKelly", "oldIllustrativeKelly"),
    "empiricalBucketKelly - fixed2.5%": diff("empiricalBucketKelly", "fixed2.5%"),
    "empiricalBucketKelly - pooledEmpiricalKelly": diff("empiricalBucketKelly", "pooledEmpiricalKelly"),
    "empiricalBucketKellyNoEdgeTest - oldIllustrativeKelly": diff("empiricalBucketKellyNoEdgeTest", "oldIllustrativeKelly"),
    "empiricalBucketKellyNoEdgeTest - fixed1.0%": diff("empiricalBucketKellyNoEdgeTest", "fixed1.0%"),
  };
  const testTable = buildSizingTable(test, meta("sizing-test", "later window (entries after the split), split-model p7d: used only to re-test the training edges"));
  // How fragile the training mean is: share carried by the largest returns, and per-year means.
  const sortedTrain = train.map((o) => o.r).sort((a, b) => b - a);
  const totTrain = sortedTrain.reduce((a, b) => a + b, 0);
  const tail = Object.fromEntries(
    [0, 10, 50, 100].map((k) => [`meanWithoutTop${k}`, (totTrain - sortedTrain.slice(0, k).reduce((a, b) => a + b, 0)) / (sortedTrain.length - k)]),
  );
  const byYear: Record<string, { n: number; mean: number; median: number }> = {};
  for (const y of [...new Set(outcomes.map((o) => new Date(o.entryT * 1000).getUTCFullYear()))].sort()) {
    const rs = outcomes.filter((o) => new Date(o.entryT * 1000).getUTCFullYear() === y).map((o) => o.r).sort((a, b) => a - b);
    byYear[String(y)] = { n: rs.length, mean: rs.reduce((a, b) => a + b, 0) / rs.length, median: rs[rs.length >> 1] };
  }

  // ---- deployed table: a bucket is sized only if its edge held in the training window AND in the later window
  const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
  const snap = ds.file.split(".")[0];
  const deployed = replicateSizing(trainTable, testTable, {
    version: `replicated-kelly-${snap}`,
    description:
      `${outcomes.length.toLocaleString("en-US")} would-be 7-day trades in ${new Set(outcomes.map((o) => o.address)).size.toLocaleString("en-US")} pools ` +
      `(an entry every 7 days of pool age), returns after calibrated costs at $${COST_SIZE_USD} with point-in-time death exits; ` +
      `bucket edge tested before ${iso(split.splitT)} and re-tested after it`,
    alpha: EDGE_TEST.alpha,
    trainToIso: iso(split.splitT),
    testFromIso: iso(split.splitT),
    testToIso: iso(u.asOf),
  });
  const statusCount: Record<string, number> = { replicated: 0, "not-replicated": 0, "no-edge": 0 };
  for (const b of Object.values(deployed.buckets)) statusCount[b.status]++;

  const summarize = (t: SizingTable) =>
    Object.entries(t.buckets)
      .filter(([, s]) => s.n > 0)
      .map(([k, s]) => ({ bucket: k, n: s.n, died: s.nDied, mean: s.meanReturn, edge: s.edge, pEdge: s.edgePValue, untested: s.fractionUntested, fraction: s.fraction }));
  const positive = (t: SizingTable) => Object.entries(t.buckets).filter(([, s]) => s.fraction > 0).map(([k]) => k);

  const out = {
    schema: "actuary.sizing/v1",
    generatedAt: new Date().toISOString(),
    dataVersion: ds.dataVersion,
    snapshot: ds.file,
    split: { splitIso: new Date(split.splitT * 1000).toISOString(), modelVersion: split.model.modelVersion },
    settings: { edgeTest: EDGE_TEST, holdDays: HOLD_DAYS, ages: `1, 8, ..., ${AGES[AGES.length - 1]}`, costSizeUsd: COST_SIZE_USD, shrinkK: SHRINK_K, multiplier: MULTIPLIER, cap: CAP, bootstrap: { B, seed: SEED, cluster: "pool" }, oldRule: OLD },
    samples: { all: outcomes.length, train: train.length, test: test.length, deadAtEntrySkipped: deadAtEntry, testPools: addrs.length },
    pooled: {
      train: { ...trainTable.pooled, kelly: pooledTrain },
      test: testTable.pooled,
      trainAt1000: trainTableSens.pooled,
    },
    fragility: { trainTopReturns: sortedTrain.slice(0, 5), ...tail, byEntryYear: byYear },
    positiveEdgeBuckets: { train: positive(trainTable), trainNoEdgeTest: positive(trainTablePlain), trainAt1000: positive(trainTableSens), test: positive(testTable), deployed: Object.entries(deployed.buckets).filter(([, b]) => b.fraction > 0).map(([k]) => k) },
    deployedStatus: statusCount,
    deployedAlphaTest: deployed.alphaTest,
    outOfTime: { metric: "mean ln(1 + f R) per test signal (R after costs at $25); pool-cluster bootstrap 95% CI", rules: oot, comparisons },
    tables: { train: trainTable, trainNoEdgeTest: trainTablePlain, test: testTable, deployed },
    bucketSummary: { train: summarize(trainTable), test: summarize(testTable) },
    elapsedMs: Date.now() - t0,
  };
  writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log("pooled train", trainTable.pooled, "kelly", pooledTrain);
  console.log("pooled test", testTable.pooled);
  console.log("positive buckets", out.positiveEdgeBuckets);
  console.table(summarize(trainTable));
  console.log("fragility", JSON.stringify(out.fragility));
  console.log("OOT", JSON.stringify(oot, null, 1));
  console.log("comparisons", JSON.stringify(comparisons, null, 1));
  console.log("deployed", statusCount, "alphaTest", deployed.alphaTest);
  console.table(Object.entries(deployed.buckets).filter(([, b]) => b.status !== "no-edge").map(([k, b]) => ({ k, status: b.status, pTrain: b.train.edgePValue, pTest: b.test.edgePValue, f: b.fraction })));

  if (WRITE_TABLE) {
    const f = path.join(process.cwd(), "src/lib/core/sizing-table.ts");
    writeFileSync(
      f,
      `// GENERATED by scripts/sizing.ts --write-table=1 from the ${ds.file} snapshot. Do not edit by hand; re-run the script.\n` +
        `// Empirical death-aware Kelly per bucket (see docs/METHODOLOGY.md, "Sizing"). Fraction 0 = no positive edge found historically.\n` +
        `import type { ReplicatedSizingTable } from "./sizing";\n\n` +
        `export const SIZING_TABLE: ReplicatedSizingTable = ${JSON.stringify(deployed, (_k, v) => (typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v), 2)};\n`,
    );
    console.log("wrote", f);
  }
  console.log(`wrote ${OUT} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
