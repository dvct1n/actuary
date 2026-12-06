/**
 * Precompute everything the API derives from the raw snapshot, so the public repo and the hosted app ship
 * no raw CoinGecko time series (see README, "Data policy"):
 *
 *   data/precomputed/dataset-meta.json      dataVersion, snapshot name, pool counts, universe filters (counts only)
 *   data/precomputed/backtest-grid.json.gz  /api/backtest results over BACKTEST_GRID (src/lib/backtest-grid.ts):
 *       full timeline, filter off             (what the API runs without the survival filter)
 *       out-of-time test window, filter off   (the same-window baseline shown next to a filtered run)
 *       out-of-time test window, filter at each survival threshold
 *     Each run keeps the BacktestResult summaries, equity curves downsampled to <= 150 points and the trimmed
 *     trade list (worst 75 + best 75 per ledger) WITHOUT prices: pool, entry/exit date, return, exit reason, death flags.
 *
 * Results come from the same code path as the live API (src/lib/server/backtest-live.ts), so a grid point returns
 * the same numbers in both modes.
 *
 *   npx tsx scripts/precompute.ts            # needs data/snapshots/<date>.json[.gz] and data/models/survival-latest.json
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { BACKTEST_VERSION, type Trade } from "../src/lib/core";
import type { BacktestResult } from "../src/lib/types";
import { BACKTEST_GRID, PRECOMPUTED_EQUITY_POINTS, downsample, gridKey } from "../src/lib/backtest-grid";
import { MAX_TRADES, liveSingle, type UiParams } from "../src/lib/server/backtest-live";
import { getDataset, getModelFile, getUniverse } from "../src/lib/server/dataset";
import { GRID_FILE, GRID_SCHEMA, type GridFile, type GridRun, type TradeTuple } from "../src/lib/server/precomputed";

const OUT_DIR = path.resolve(process.cwd(), "data/precomputed");

async function main() {
  const t0 = Date.now();
  const ds = await getDataset();
  const uni = await getUniverse();
  const mf = await getModelFile();

  mkdirSync(OUT_DIR, { recursive: true });
  const meta = {
    schema: "actuary.dataset-meta/v1",
    generatedAt: new Date().toISOString(),
    dataVersion: ds.dataVersion,
    snapshot: ds.file,
    pools: ds.pools.length,
    asOf: ds.asOf,
    universe: { pools: uni.pools.length, excluded: uni.excluded },
    manifestCounts: (ds.manifest?.counts as Record<string, number> | undefined) ?? null,
  };
  writeFileSync(path.join(OUT_DIR, "dataset-meta.json"), JSON.stringify(meta, null, 2) + "\n");

  const poolIdx = new Map<string, number>();
  const pools: [string, string][] = [];
  const exitReasons: string[] = [];
  const reasonIdx = (r: string) => {
    let i = exitReasons.indexOf(r);
    if (i < 0) i = exitReasons.push(r) - 1;
    return i;
  };
  const tuple = (t: Trade): TradeTuple => {
    let i = poolIdx.get(t.address);
    if (i === undefined) {
      i = pools.push([t.address, t.name]) - 1;
      poolIdx.set(t.address, i);
    }
    return [i, t.entryT, t.exitT, t.returnPct, reasonIdx(t.exitReason), t.poolDied ? 1 : 0, t.poolDeadByEnd ? 1 : 0];
  };
  const slimResult = (r: BacktestResult): BacktestResult => ({
    ...r,
    naive: { ...r.naive, equity: downsample(r.naive.equity, PRECOMPUTED_EQUITY_POINTS) },
    honest: { ...r.honest, equity: downsample(r.honest.equity, PRECOMPUTED_EQUITY_POINTS) },
  });
  const ledger = (l: { total: number; shown: Trade[] }) => ({ total: l.total, shown: l.shown.map(tuple) });

  const runs: Record<string, GridRun> = {};
  let split: GridFile["split"] | null = null;
  const total = BACKTEST_GRID.entryAgeDays.length * BACKTEST_GRID.minVolume24hUsd.length * BACKTEST_GRID.holdDays.length * BACKTEST_GRID.exits.length;
  let n = 0;
  for (const entryAgeDays of BACKTEST_GRID.entryAgeDays)
    for (const minVolume24hUsd of BACKTEST_GRID.minVolume24hUsd)
      for (const holdDays of BACKTEST_GRID.holdDays)
        for (const exit of BACKTEST_GRID.exits) {
          const ui: UiParams = { entryAgeDays, minVolume24hUsd, holdDays, tpPct: exit.tpPct, slPct: exit.slPct, survivalFilter: false };
          const k = (window: "full" | "test", filter: "off" | number) => gridKey({ entryAgeDays, minVolume24hUsd, holdDays, exit: exit.id, window, filter });

          const off = await liveSingle(ui);
          runs[k("full", "off")] = { result: slimResult(off.result), trades: { naive: ledger(off.trades.naive), honest: ledger(off.trades.honest) } };

          let baseline: string | null = null;
          for (const thr of BACKTEST_GRID.survivalThreshold) {
            const on = await liveSingle({ ...ui, survivalFilter: true, survivalThreshold: thr });
            split ??= on.split;
            runs[k("test", thr)] = { result: slimResult(on.result), trades: { naive: ledger(on.trades.naive), honest: ledger(on.trades.honest) } };
            const b = JSON.stringify(on.baseline);
            if (baseline !== null && b !== baseline) throw new Error(`baseline differs between thresholds at ${k("test", "off")}`);
            baseline = b;
            runs[k("test", "off")] = { result: slimResult(on.baseline!) };
          }
          if (++n % 12 === 0) console.log(`${n}/${total} settings, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
        }

  const file: GridFile = {
    schema: GRID_SCHEMA,
    generatedAt: meta.generatedAt,
    dataVersion: ds.dataVersion,
    modelVersion: mf.model.modelVersion,
    backtestVersion: BACKTEST_VERSION,
    snapshot: ds.file,
    asOf: uni.asOf,
    universe: meta.universe,
    split: split!,
    grid: BACKTEST_GRID,
    equityPoints: PRECOMPUTED_EQUITY_POINTS,
    maxTradesPerLedger: MAX_TRADES,
    pools,
    exitReasons,
    runs,
  };
  const json = JSON.stringify(file);
  const gz = gzipSync(json, { level: 9 });
  writeFileSync(path.join(OUT_DIR, GRID_FILE), gz);
  console.log(
    `wrote data/precomputed/${GRID_FILE}: ${Object.keys(runs).length} runs, ${pools.length} pools referenced, ` +
      `${(json.length / 1e6).toFixed(1)} MB JSON, ${(gz.length / 1e6).toFixed(2)} MB gzipped, ${((Date.now() - t0) / 1000).toFixed(0)} s`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
