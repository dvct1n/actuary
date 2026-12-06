// Server-only data access. Import ONLY from route handlers / server code (uses node:fs).
// Loads the latest snapshot (data/snapshots), the trained model and the eval report (data/models),
// caching each in module memory. The raw snapshot (CoinGecko OHLCV) is not committed or deployed: without it the
// app serves derived aggregates from data/precomputed (scripts/precompute.ts), see getDataMeta().
import { gunzipSync } from "node:zlib";
import { promises as fs } from "node:fs";
import path from "node:path";
import { COINGECKO_DEATH_CONFIG, DAY, dataVersion as coreDataVersion, deserializeModel, type PoolWithHistory, type SurvivalModel } from "@/lib/core";
import type { Candle, PoolRecord } from "@/lib/types";

// ACTUARY_DATA_DIR overrides the data directory (tests / fixtures).
const DATA = process.env.ACTUARY_DATA_DIR ?? path.join(process.cwd(), "data");
export const SNAPSHOT_DIR = path.join(DATA, "snapshots");
export const MODEL_DIR = path.join(DATA, "models");
export const PRECOMPUTED_DIR = path.join(DATA, "precomputed");

/** Thrown when a data file is missing; routes turn it into a 503 with this message. */
export class DataUnavailableError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = "DataUnavailableError";
  }
}

export interface Dataset {
  pools: PoolRecord[];
  /** Snapshot file name, e.g. "2026-12-06.json". */
  file: string;
  manifest: Record<string, unknown> | null;
  /** Observation time of the snapshot (manifest.generatedAt, else last candle + 1 day). */
  asOf: number;
  /** core dataVersion() of the raw snapshot (same value scripts/train.ts records). */
  dataVersion: string;
}

/** Shape written by scripts/train.ts (data/models/eval-latest.json). Only the parts we read are typed. */
export interface KmCurve {
  summary?: unknown;
  points: { t: number; s: number; atRisk: number; events: number; lower?: number; upper?: number }[];
}
export interface EvalReport {
  km?: { overall?: KmCurve; strata?: Record<string, Record<string, KmCurve>>; note?: string };
  outOfSample?: unknown;
  [k: string]: unknown;
}

/** survival-latest.json: metadata wrapper around the serialized SurvivalModel (`model`). */
export interface ModelFile {
  model: SurvivalModel;
  featureSet?: string;
  maskedFeatures?: string[];
  preprocessing?: unknown;
  [k: string]: unknown;
}

let datasetP: Promise<Dataset> | null = null;
let modelP: Promise<ModelFile> | null = null;
let universeP: Promise<Universe> | null = null;
let evalP: Promise<EvalReport> | null = null;

/** Do not cache failures, so files that appear later are picked up without a restart. */
function memo<T>(get: () => Promise<T> | null, set: (p: Promise<T> | null) => void, load: () => Promise<T>): Promise<T> {
  const cur = get();
  if (cur) return cur;
  const p = load().catch((e) => {
    set(null);
    throw e;
  });
  set(p);
  return p;
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Latest raw snapshot file name in data/snapshots (.json or .json.gz), or null. */
async function latestSnapshotFile(): Promise<string | null> {
  let names: string[] = [];
  try {
    names = await fs.readdir(SNAPSHOT_DIR);
  } catch {
    return null;
  }
  const snaps = names
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.json(\.gz)?$/.test(n))
    .sort((a, b) => a.replace(/\.gz$/, "").localeCompare(b.replace(/\.gz$/, "")) || a.length - b.length);
  return snaps.length ? snaps[snaps.length - 1] : null;
}

/** True when a raw snapshot is on disk (local dev after scripts/build-dataset.ts): routes compute live from it. */
export async function hasRawSnapshot(): Promise<boolean> {
  return (await latestSnapshotFile()) !== null;
}

export function getDataset(): Promise<Dataset> {
  return memo(() => datasetP, (p) => (datasetP = p), async () => {
    const file = await latestSnapshotFile();
    if (!file) {
      throw new DataUnavailableError("No dataset snapshot found in data/snapshots/. Run scripts/build-dataset.ts first.");
    }
    const raw = await fs.readFile(path.join(SNAPSHOT_DIR, file));
    const pools = JSON.parse((file.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8")) as PoolRecord[];
    const man = await readIfExists(path.join(SNAPSHOT_DIR, file.replace(/\.json(\.gz)?$/, ".manifest.json")));
    const manifest = man ? (JSON.parse(man) as Record<string, unknown>) : null;
    const gen = manifest?.generatedAt ? Date.parse(String(manifest.generatedAt)) : NaN;
    let asOf: number;
    if (Number.isFinite(gen)) asOf = Math.floor(gen / 1000);
    else {
      let mx = 0;
      for (const p of pools) for (const c of p.candles) mx = Math.max(mx, c.t);
      asOf = mx + DAY;
    }
    return { pools, file, manifest, asOf, dataVersion: coreDataVersion(pools) };
  });
}

/** The model file (metadata + model). Accepts a bare serialized model too. */
export function getModelFile(): Promise<ModelFile> {
  return memo(() => modelP, (p) => (modelP = p), async () => {
    const txt = await readIfExists(path.join(MODEL_DIR, "survival-latest.json"));
    if (txt === null) {
      throw new DataUnavailableError("No trained model at data/models/survival-latest.json. Run scripts/train.ts first.");
    }
    const j = JSON.parse(txt) as Record<string, unknown>;
    const inner = j.model && typeof j.model === "object" ? j.model : j;
    // deserializeModel verifies the modelVersion hash.
    return { ...(j.model ? j : {}), model: deserializeModel(JSON.stringify(inner)) } as ModelFile;
  });
}

export async function getModel(): Promise<SurvivalModel> {
  return (await getModelFile()).model;
}

// ---- modelling universe (must match scripts/train.ts so backtests and live cards use the same conventions)

const MAJOR_SYMBOLS = new Set(
  ["SOL", "WSOL", "USDC", "USDT", "USDS", "PYUSD", "USDH", "UXD", "JITOSOL", "MSOL", "BSOL", "JUPSOL", "INF", "BTC", "WBTC", "CBBTC", "ETH", "WETH"],
);
const LATE_START_DAYS = 30;

/** Clean candles and shift bar OPEN -> bar CLOSE (+1 day) so features at t only use finished days. */
export function prepareCandles(candles: Candle[], asOf?: number): Candle[] {
  const byT = new Map<number, Candle>();
  for (const c of candles) {
    if (![c.t, c.c].every(Number.isFinite) || c.c <= 0) continue;
    const t = c.t + DAY;
    if (asOf !== undefined && t > asOf) continue; // bar still open at the snapshot time
    const o = Number.isFinite(c.o) && c.o > 0 ? c.o : c.c;
    const h = Number.isFinite(c.h) && c.h > 0 ? Math.max(c.h, o, c.c) : Math.max(o, c.c);
    const l = Number.isFinite(c.l) && c.l > 0 ? Math.min(c.l, o, c.c) : Math.min(o, c.c);
    const v = Number.isFinite(c.v) && c.v > 0 ? c.v : 0;
    byT.set(t, { t, o, h, l, c: c.c, v });
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

export interface Universe {
  pools: PoolWithHistory[];
  asOf: number;
  excluded: Record<string, number>;
}

/** Snapshot -> modelling universe: drop pools with no candles, major base tokens, late starts, candles before creation. */
export function getUniverse(): Promise<Universe> {
  return memo(() => universeP, (p) => (universeP = p), async () => {
    const ds = await getDataset();
    const excluded = { noCandles: 0, baseIsMajor: 0, lateStart: 0, candleBeforeCreation: 0, neverActive: 0, duplicate: 0 };
    const seen = new Set<string>();
    const pools: PoolWithHistory[] = [];
    for (const p of ds.pools) {
      if (seen.has(p.address)) {
        excluded.duplicate++;
        continue;
      }
      seen.add(p.address);
      const candles = prepareCandles(p.candles, ds.asOf);
      if (!candles.length) excluded.noCandles++;
      else if (MAJOR_SYMBOLS.has((p.baseToken?.symbol ?? "").toUpperCase())) excluded.baseIsMajor++;
      else {
        const rec = { ...p, candles };
        // lateStart / candleBeforeCreation are judged on the original (open-time) first candle, like train.ts
        const first = Math.min(...p.candles.filter((c) => Number.isFinite(c.t) && c.c > 0).map((c) => c.t));
        if (p.createdAt > 0 && first - p.createdAt > LATE_START_DAYS * DAY) excluded.lateStart++;
        else if (p.createdAt > 0 && first < p.createdAt - DAY) excluded.candleBeforeCreation++;
        else if (!(Math.max(0, ...p.candles.map((c) => c.v || 0)) >= (COINGECKO_DEATH_CONFIG.minActiveVolumeUsd ?? 0))) excluded.neverActive++;
        else pools.push(rec);
      }
    }
    return { pools, asOf: ds.asOf, excluded };
  });
}

export function getEval(): Promise<EvalReport> {
  return memo(() => evalP, (p) => (evalP = p), async () => {
    const txt = await readIfExists(path.join(MODEL_DIR, "eval-latest.json"));
    if (txt === null) {
      throw new DataUnavailableError("No evaluation report at data/models/eval-latest.json. Run scripts/train.ts first.");
    }
    return JSON.parse(txt) as EvalReport;
  });
}

/** Version of the snapshot (core dataVersion()), from the raw snapshot or the precomputed metadata. */
export async function dataVersion(): Promise<string> {
  return (await getDataMeta()).dataVersion;
}

/** Snapshot metadata without the raw series. Written by scripts/precompute.ts to data/precomputed/dataset-meta.json. */
export interface DataMeta {
  dataVersion: string;
  /** Snapshot file name the numbers come from, e.g. "2026-12-06.json.gz". */
  snapshot: string;
  /** Pools in the snapshot. */
  pools: number;
  asOf: number;
  /** Modelling universe (after getUniverse() filters), when known. */
  universe?: { pools: number; excluded: Record<string, number> };
  source: "snapshot" | "precomputed";
}

let metaP: Promise<DataMeta> | null = null;
/**
 * Raw snapshot present: its metadata (live). Otherwise data/precomputed/dataset-meta.json.
 * Not memoized across the two sources, so dropping a snapshot in later switches to it.
 */
export async function getDataMeta(): Promise<DataMeta> {
  if (await hasRawSnapshot()) {
    const ds = await getDataset();
    return { dataVersion: ds.dataVersion, snapshot: ds.file, pools: ds.pools.length, asOf: ds.asOf, source: "snapshot" };
  }
  return memo(() => metaP, (p) => (metaP = p), async () => {
    const txt = await readIfExists(path.join(PRECOMPUTED_DIR, "dataset-meta.json"));
    if (txt === null) {
      throw new DataUnavailableError(
        "No snapshot in data/snapshots/ and no data/precomputed/dataset-meta.json. Run scripts/build-dataset.ts, train.ts and precompute.ts.",
      );
    }
    const j = JSON.parse(txt) as Omit<DataMeta, "source">;
    return { ...j, source: "precomputed" as const };
  });
}

/** Map errors to a JSON Response body + status. */
export function errorResponse(e: unknown): { status: number; body: { error: string } } {
  if (e instanceof DataUnavailableError) return { status: 503, body: { error: e.message } };
  return { status: 500, body: { error: e instanceof Error ? e.message : String(e) } };
}
