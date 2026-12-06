// Server-only data access. Import ONLY from route handlers / server code (uses node:fs).
// Loads the latest snapshot (data/snapshots), the trained model and the eval report (data/models),
// caching each in module memory.
import { promises as fs } from "node:fs";
import path from "node:path";
import { dataVersion as coreDataVersion, deserializeModel, type SurvivalModel } from "@/lib/core";
import type { PoolRecord, SurvivalPoint } from "@/lib/types";

// ACTUARY_DATA_DIR overrides the data directory (tests / fixtures).
const DATA = process.env.ACTUARY_DATA_DIR ?? path.join(process.cwd(), "data");
export const SNAPSHOT_DIR = path.join(DATA, "snapshots");
export const MODEL_DIR = path.join(DATA, "models");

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
  dataVersion: string;
}

/** Shape written by scripts/train.ts (data/models/eval-latest.json). Loosely typed on purpose. */
export interface EvalReport {
  overall?: SurvivalPoint[];
  strata?: Record<string, SurvivalPoint[]>;
  metrics?: unknown;
  [k: string]: unknown;
}

let datasetP: Promise<Dataset> | null = null;
let modelP: Promise<SurvivalModel> | null = null;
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

export function getDataset(): Promise<Dataset> {
  return memo(() => datasetP, (p) => (datasetP = p), async () => {
    let names: string[] = [];
    try {
      names = await fs.readdir(SNAPSHOT_DIR);
    } catch {
      /* handled below */
    }
    const snaps = names.filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort();
    if (!snaps.length) {
      throw new DataUnavailableError("No dataset snapshot found in data/snapshots/. Run scripts/build-dataset.ts first.");
    }
    const file = snaps[snaps.length - 1];
    const pools = JSON.parse(await fs.readFile(path.join(SNAPSHOT_DIR, file), "utf8")) as PoolRecord[];
    const man = await readIfExists(path.join(SNAPSHOT_DIR, file.replace(/\.json$/, ".manifest.json")));
    return {
      pools,
      file,
      manifest: man ? (JSON.parse(man) as Record<string, unknown>) : null,
      dataVersion: coreDataVersion(pools),
    };
  });
}

export function getModel(): Promise<SurvivalModel> {
  return memo(() => modelP, (p) => (modelP = p), async () => {
    const txt = await readIfExists(path.join(MODEL_DIR, "survival-latest.json"));
    if (txt === null) {
      throw new DataUnavailableError("No trained model at data/models/survival-latest.json. Run scripts/train.ts first.");
    }
    return deserializeModel(txt);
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

/** Version of the loaded snapshot (core dataVersion()). */
export async function dataVersion(): Promise<string> {
  return (await getDataset()).dataVersion;
}

/** Map errors to a JSON Response body + status. */
export function errorResponse(e: unknown): { status: number; body: { error: string } } {
  if (e instanceof DataUnavailableError) return { status: 503, body: { error: e.message } };
  return { status: 500, body: { error: e instanceof Error ? e.message : String(e) } };
}
