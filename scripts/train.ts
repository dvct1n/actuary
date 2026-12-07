/**
 * Train the survival (death-probability) model on a dataset snapshot and write honest evaluation numbers.
 *
 *   npx tsx scripts/train.ts                       # latest data/snapshots/*.json
 *   npx tsx scripts/train.ts --snapshot=data/snapshots/2026-12-06.json
 *   npx tsx scripts/train.ts --synthetic           # SYNTHETIC test data; writes nothing unless --write
 *
 * Options: --split=0.7 (train fraction of the time range) --l2=1 --features=pit|pit+security|legacy|pit-v1features|age-only
 *          --outDir=data/models --write (force writing in --synthetic mode) --quiet
 *
 * Outputs data/models/survival-latest.json (final model trained on all data, plus metadata) and
 * data/models/eval-latest.json (data-quality report, out-of-time metrics, ablations, KM curves).
 *
 * Conventions (all applied here, before the core models see the data):
 * - Candle timestamps are shifted from bar OPEN (CoinGecko) to bar CLOSE (+1 day), so a feature at
 *   time t only uses days that had finished by t. Live callers should do the same.
 * - Pools whose base token is a major (SOL, USDC, ...) are excluded: their candles track the major,
 *   not the risky token, so "death" is undefined for them.
 * - Pools whose first candle is > 30 days after creation ("late start") are excluded: their start
 *   of life is unknown.
 * - Labels are point-in-time (default recipe "pit"): the event is "the pool is declared dead by the app's rule within
 *   h days", judged at each moment on the data known then (core deathTimeline). Observations include silent days.
 * - Liquidity features are masked: without a reserve history the historical TVL is a proxy anchored at the snapshot
 *   reserve, which leaks rugs (LP removed later) into earlier observations. Token security features are masked too:
 *   the snapshot only has the values read at snapshot time.
 * - Every recipe is evaluated on the same point-in-time out-of-time test set (see RECIPES).
 */
import { gunzipSync } from "node:zlib";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Candle, PoolFeatures, PoolRecord, SurvivalPoint, UnixSec } from "../src/lib/types";
import {
  buildScheduledObservations,
  deadSpellAt,
  poolDeathTimeline,
  LIQUIDITY_FEATURES,
  maskObservations,
  POINT_IN_TIME_MASK,
  COINGECKO_DEATH_CONFIG,
  conditionalDeathProb,
  dataVersion as computeDataVersion,
  DAY,
  DEFAULT_DEATH_CONFIG,
  DESIGN_NAMES,
  evaluateModel,
  FEATURE_NAMES,
  isBondingCurveDex,
  kaplanMeier,
  kaplanMeierStratified,
  liquidityBucket,
  medianSurvival,
  poolDeath,
  poolStartT,
  rawCoefficients,
  predictDeath,
  reserveAt,
  survivalAt,
  synthetic,
  toDailyBars,
  trainSurvivalModel,
  truncatePoolsAt,
  auc as aucOf,
  brier as brierOf,
  labelAt,
  HORIZONS,
  type DeathResult,
  type HorizonEvaluation,
  type KMResult,
  type Observation,
  type PoolWithHistory,
  type SurvivalModel,
} from "../src/lib/core";

// ------------------------------------------------------------------ args
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  }),
) as Record<string, string>;
const ROOT = process.cwd();
const SYNTHETIC = args.synthetic === "true";
const SPLIT_FRAC = Number(args.split ?? 0.7);
const L2 = Number(args.l2 ?? 1);
const FEATURE_SET = (args.features ?? "pit") as keyof typeof RECIPES;
const OUT_DIR = path.resolve(ROOT, args.outDir ?? "data/models");
const WRITE = !SYNTHETIC || args.write === "true";
const LATE_START_DAYS = 30;
const DENSE_DAYS = 14;
/** Death definition used for training (core defaults + honest censoring at the last trade). */
const DEATH_CFG = COINGECKO_DEATH_CONFIG;
const MIN_ACTIVE_USD = COINGECKO_DEATH_CONFIG.minActiveVolumeUsd ?? 0; // daily observations for the first two weeks of life, weekly after

const MAJOR_SYMBOLS = new Set(
  ["SOL", "WSOL", "USDC", "USDT", "USDS", "PYUSD", "USDH", "UXD", "JITOSOL", "MSOL", "BSOL", "JUPSOL", "INF", "BTC", "WBTC", "CBBTC", "ETH", "WETH"].map(
    (s) => s.toUpperCase(),
  ),
);
const MAIN_QUOTES = new Set(["SOL", "WSOL", "USDC", "USDT"]);

/** Features added in transform v2 (point-in-time silence / drawdown). */
const PIT_STATE_FEATURES: (keyof PoolFeatures)[] = ["daysSilent", "drawdownFromPeak", "daysSincePeak"];
/**
 * Training recipes: label mode + features masked to a constant (their learned weight is then exactly 0).
 * - legacy: the v1 shipped model ("leakfree"): hindsight-dated deaths, observations only before them, liquidity masked,
 *   snapshot security used, no silence/drawdown features. Kept to report old -> new on the same test set.
 * - pit (shipped, backtest): point-in-time labels and features, liquidity and snapshot security masked.
 * - pit+security: pit with the snapshot security values (candidate live-card model; see eval livecardDecision).
 * - pit-v1features: pit labels with the v1 features only (ablation: what the new features add).
 * - age-only: pit labels, log1p(age) only (baseline).
 */
interface Recipe {
  labels: "hindsight" | "pointInTime";
  masked: (keyof PoolFeatures)[];
}
const RECIPES: Record<string, Recipe> = {
  legacy: { labels: "hindsight", masked: [...LIQUIDITY_FEATURES, ...PIT_STATE_FEATURES] },
  pit: { labels: "pointInTime", masked: [...POINT_IN_TIME_MASK] },
  "pit+security": { labels: "pointInTime", masked: [...LIQUIDITY_FEATURES] },
  "pit-v1features": { labels: "pointInTime", masked: [...POINT_IN_TIME_MASK, ...PIT_STATE_FEATURES] },
  "age-only": { labels: "pointInTime", masked: FEATURE_NAMES.filter((k) => k !== "ageDays") },
};
if (!RECIPES[FEATURE_SET]) throw new Error(`--features must be one of ${Object.keys(RECIPES).join(", ")}`);

// ------------------------------------------------------------------ helpers
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const pct = (x: number, d = 1) => (Number.isFinite(x) ? `${(100 * x).toFixed(d)}%` : "n/a");
const f3 = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "n/a");
/** Round to 6 decimals; NaN stays NaN (serialized as null). */
const r6 = (x: number): number => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : NaN);
function countBy<T>(xs: T[], key: (x: T) => string): Record<string, number> {
  const o: Record<string, number> = {};
  for (const x of xs) o[key(x)] = (o[key(x)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]));
}
function quantiles(xs: number[], qs = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]): Record<string, number> {
  const s = [...xs].sort((a, b) => a - b);
  const out: Record<string, number> = {};
  for (const q of qs) out[`p${Math.round(q * 100)}`] = s.length ? s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))] : NaN;
  return out;
}
const log = (...a: unknown[]) => {
  if (args.quiet !== "true") console.log(...a);
};

// ------------------------------------------------------------------ load
interface Loaded {
  pools: PoolRecord[];
  asOf: UnixSec;
  source: string;
  label: string;
  manifest: Record<string, unknown> | null;
}

function latestSnapshot(): string {
  const dir = path.join(ROOT, "data/snapshots");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json(\.gz)?$/.test(f)).sort() : [];
  if (!files.length) throw new Error("no snapshot in data/snapshots (use --snapshot=... or --synthetic)");
  return path.join(dir, files[files.length - 1]);
}

function load(): Loaded {
  if (SYNTHETIC) {
    const { pools, endT } = synthetic.generateSyntheticPools({ n: Number(args.n ?? 800), seed: 7, days: 400 });
    return { pools, asOf: endT, source: "synthetic", label: synthetic.SYNTHETIC_LABEL, manifest: null };
  }
  const file = path.resolve(ROOT, args.snapshot ?? latestSnapshot());
  const buf = readFileSync(file);
  const pools = JSON.parse((file.endsWith(".gz") ? gunzipSync(buf) : buf).toString("utf8")) as PoolRecord[];
  const manPath = file.replace(/\.json(\.gz)?$/, ".manifest.json");
  const manifest = existsSync(manPath) ? (JSON.parse(readFileSync(manPath, "utf8")) as Record<string, unknown>) : null;
  let asOf: number;
  const gen = manifest?.generatedAt ? Date.parse(String(manifest.generatedAt)) : NaN;
  if (Number.isFinite(gen)) asOf = Math.floor(gen / 1000);
  else {
    let mx = 0;
    for (const p of pools) for (const c of p.candles) mx = Math.max(mx, c.t);
    asOf = mx + DAY;
  }
  return { pools, asOf, source: path.relative(ROOT, file), label: path.basename(file), manifest };
}

// ------------------------------------------------------------------ data quality
interface PoolQuality {
  address: string;
  nCandles: number;
  nBadCandles: number; // non-finite or <= 0 close / negative volume
  minPrice: number;
  maxAbsDailyLogRet: number;
  gapMaxDays: number; // largest gap between consecutive candles
  activeDayFrac: number; // candles / days spanned
  lateStartDays: number; // first candle - createdAt
  candleBeforeCreation: boolean;
  baseIsMajor: boolean;
  quoteMain: boolean;
  bondingCurve: boolean;
  noCreatedAt: boolean;
  maxDailyVolume: number;
}

function poolQuality(p: PoolRecord): PoolQuality {
  const cs = p.candles;
  let bad = 0;
  let minPrice = Infinity;
  for (const c of cs) {
    if (![c.t, c.o, c.h, c.l, c.c, c.v].every(Number.isFinite) || c.c <= 0 || c.v < 0) bad++;
    else minPrice = Math.min(minPrice, c.c);
  }
  const bars = toDailyBars(cs);
  let maxRet = 0;
  let gap = 0;
  for (let i = 1; i < bars.length; i++) {
    maxRet = Math.max(maxRet, Math.abs(Math.log(bars[i].c / bars[i - 1].c)));
    gap = Math.max(gap, (bars[i].t - bars[i - 1].t) / DAY);
  }
  const span = bars.length ? (bars[bars.length - 1].t - bars[0].t) / DAY + 1 : 0;
  const first = bars.length ? bars[0].t : NaN;
  return {
    address: p.address,
    nCandles: cs.length,
    nBadCandles: bad,
    minPrice,
    maxAbsDailyLogRet: maxRet,
    gapMaxDays: gap,
    activeDayFrac: span ? bars.length / span : 0,
    lateStartDays: p.createdAt > 0 && bars.length ? (first - p.createdAt) / DAY : 0,
    candleBeforeCreation: p.createdAt > 0 && bars.length > 0 && first < p.createdAt - DAY,
    baseIsMajor: MAJOR_SYMBOLS.has((p.baseToken?.symbol ?? "").toUpperCase()),
    quoteMain: MAIN_QUOTES.has((p.quoteToken?.symbol ?? "").toUpperCase()),
    bondingCurve: isBondingCurveDex(p.dex),
    noCreatedAt: !(p.createdAt > 0),
    maxDailyVolume: bars.reduce((m, b) => Math.max(m, b.v), 0),
  };
}

/** Clean candles and shift timestamps from bar open to bar close (+1 day for daily bars). */
function prepare(p: PoolRecord): PoolWithHistory {
  const byT = new Map<number, Candle>();
  for (const c of p.candles) {
    if (![c.t, c.c].every(Number.isFinite) || c.c <= 0) continue;
    const o = Number.isFinite(c.o) && c.o > 0 ? c.o : c.c;
    const h = Number.isFinite(c.h) && c.h > 0 ? Math.max(c.h, o, c.c) : Math.max(o, c.c);
    const l = Number.isFinite(c.l) && c.l > 0 ? Math.min(c.l, o, c.c) : Math.min(o, c.c);
    const v = Number.isFinite(c.v) && c.v > 0 ? c.v : 0;
    byT.set(c.t + DAY, { t: c.t + DAY, o, h, l, c: c.c, v });
  }
  const candles = [...byT.values()].sort((a, b) => a.t - b.t);
  return { ...p, candles };
}

// ------------------------------------------------------------------ KM output
function downsampleKM(km: KMResult, maxPoints = 200): (SurvivalPoint & { lower: number; upper: number })[] {
  const tMax = km.points.length ? km.points[km.points.length - 1].t : 0;
  // Grid: every day for the first 60 days (where most deaths happen), then even spacing to tMax.
  const grid: number[] = [];
  const dense = Math.min(60, Math.ceil(tMax));
  for (let d = 0; d <= dense; d++) grid.push(d);
  const rest = maxPoints - grid.length;
  if (tMax > dense && rest > 0) for (let k = 1; k <= rest; k++) grid.push(Math.round((dense + ((tMax - dense) * k) / rest) * 100) / 100);
  const out: (SurvivalPoint & { lower: number; upper: number })[] = [];
  let j = 0;
  let prev = { s: 1, lower: 1, upper: 1, atRisk: km.n };
  for (let g = 0; g < grid.length; g++) {
    const t = grid[g];
    let events = 0;
    let atRiskAtFirst: number | null = null;
    while (j < km.points.length && km.points[j].t <= t) {
      const p = km.points[j];
      if (p.events > 0 && atRiskAtFirst === null) atRiskAtFirst = p.atRisk;
      events += p.events;
      prev = { s: p.s, lower: p.lower, upper: p.upper, atRisk: p.atRisk - p.events - p.censored };
      j++;
    }
    out.push({ t, s: r6(prev.s)!, atRisk: atRiskAtFirst ?? prev.atRisk, events, lower: r6(prev.lower)!, upper: r6(prev.upper)! });
  }
  return out.slice(0, maxPoints);
}

function kmSummary(km: KMResult) {
  return {
    n: km.n,
    events: km.events,
    medianDays: medianSurvival(km),
    S1: r6(survivalAt(km, 1)),
    S7: r6(survivalAt(km, 7)),
    S30: r6(survivalAt(km, 30)),
    S90: r6(survivalAt(km, 90)),
    S365: r6(survivalAt(km, 365)),
  };
}

// ------------------------------------------------------------------ observations
/** Daily observations for the first DENSE_DAYS of each pool's life, weekly afterwards (core buildScheduledObservations). */
function buildObs(pools: PoolWithHistory[], asOf: UnixSec, labels: Recipe["labels"]): Observation[] {
  return buildScheduledObservations(pools, asOf, { deathConfig: DEATH_CFG, labels });
}
const maskObs = maskObservations;

const SILENT_BUCKETS = [
  { name: "0", lo: 0, hi: 0 },
  { name: "1-3", lo: 1, hi: 3 },
  { name: "4-7", lo: 4, hi: 7 },
  { name: "8-13", lo: 8, hi: 13 },
  { name: ">=14", lo: 14, hi: Infinity },
] as const;

/**
 * Calibration by days since the last >= $100 volume day: observed rate of the observations' own labels vs the mean
 * monotonized prediction, per horizon (7 and 30 days).
 */
function silentCalibration(model: SurvivalModel, obs: Observation[]) {
  const rows = SILENT_BUCKETS.map((b) => ({ bucket: b.name, h7: { n: 0, y: 0, p: 0 }, h30: { n: 0, y: 0, p: 0 } }));
  for (const o of obs) {
    const k = SILENT_BUCKETS.findIndex((b) => o.features.daysSilent >= b.lo && o.features.daysSilent <= b.hi);
    const pr = predictDeath(model, o.features);
    for (const [h, acc, p] of [[7, rows[k].h7, pr.p7d], [30, rows[k].h30, pr.p30d]] as const) {
      const y = labelAt(o, h);
      if (y === null) continue;
      acc.n++;
      acc.y += y;
      acc.p += p;
    }
  }
  return rows
    .filter((r) => r.h7.n + r.h30.n > 0)
    .map((r) => ({
      silentDays: r.bucket,
      n7: r.h7.n,
      observed7d: r6(r.h7.y / r.h7.n),
      meanP7d: r6(r.h7.p / r.h7.n),
      n30: r.h30.n,
      observed30d: r6(r.h30.y / r.h30.n),
      meanP30d: r6(r.h30.p / r.h30.n),
    }));
}

/** Age-only baseline: KM of the training pools, conditional death prob P(T <= a+h | T > a). */
function ageBaseline(trainKM: KMResult, obs: Observation[]): { horizon: number; auc: number; brier: number }[] {
  return HORIZONS.map((h) => {
    const ps: number[] = [];
    const ys: number[] = [];
    for (const o of obs) {
      const y = labelAt(o, h);
      if (y === null) continue;
      ps.push(conditionalDeathProb(trainKM, o.features.ageDays, h));
      ys.push(y);
    }
    return { horizon: h, auc: r6(aucOf(ps, ys))!, brier: r6(brierOf(ps, ys))! };
  });
}

/** Equal-count (decile) calibration: informative for rare events where equal-width bins put everything in [0, 0.1). */
function quantileCalibration(model: SurvivalModel, obs: Observation[], bins = 10) {
  const preds = obs.map((o) => predictDeath(model, o.features));
  return HORIZONS.map((h) => {
    const rows: { p: number; y: number }[] = [];
    obs.forEach((o, i) => {
      const y = labelAt(o, h);
      if (y === null) return;
      rows.push({ p: h === 1 ? preds[i].p1d : h === 7 ? preds[i].p7d : preds[i].p30d, y });
    });
    rows.sort((a, b) => a.p - b.p);
    const out: { bin: number; count: number; minPred: number; maxPred: number; meanPred: number; observedRate: number }[] = [];
    for (let b = 0; b < bins; b++) {
      const part = rows.slice(Math.floor((b * rows.length) / bins), Math.floor(((b + 1) * rows.length) / bins));
      if (!part.length) continue;
      out.push({
        bin: b + 1,
        count: part.length,
        minPred: r6(part[0].p),
        maxPred: r6(part[part.length - 1].p),
        meanPred: r6(part.reduce((s, r) => s + r.p, 0) / part.length),
        observedRate: r6(part.reduce((s, r) => s + r.y, 0) / part.length),
      });
    }
    return { horizonDays: h, deciles: out };
  });
}

function coefTable(model: SurvivalModel, obs: Observation[]) {
  const out: Record<string, { design: string; stdCoef: number; rawCoef: number; oddsRatioPerSD: number; mean: number; std: number }[]> = {};
  for (const h of ["1", "7", "30"] as const) {
    const m = model.horizons[h];
    const raw = rawCoefficients(m);
    out[h] = DESIGN_NAMES.map((name, j) => ({
      design: name,
      stdCoef: r6(m.weights[j])!,
      rawCoef: r6(raw[j])!,
      oddsRatioPerSD: r6(Math.exp(m.weights[j]))!,
      mean: r6(m.mean[j])!,
      std: r6(m.std[j])!,
    }))
      .filter((r) => r.stdCoef !== 0)
      .sort((a, b) => Math.abs(b.stdCoef) - Math.abs(a.stdCoef));
    void obs;
  }
  return out;
}

function featureMeans(obs: Observation[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of FEATURE_NAMES) {
    let s = 0;
    for (const o of obs) s += o.features[k];
    out[k] = r6(obs.length ? s / obs.length : NaN)!;
  }
  return out;
}

function evalSummary(ev: HorizonEvaluation[]) {
  return ev.map((e) => ({
    horizonDays: e.horizonDays,
    n: e.n,
    nPos: e.nPos,
    baseRate: r6(e.baseRate),
    auc: r6(e.auc),
    brier: r6(e.brier),
    brierBaseline: r6(e.brierBaseline),
    brierSkill: r6(1 - e.brier / e.brierBaseline),
    calibration: e.calibration.map((c) => ({ ...c, meanPred: r6(c.meanPred), observedRate: r6(c.observedRate) })),
  }));
}

// ------------------------------------------------------------------ main
function main() {
  const t0 = Date.now();
  const L = load();
  log(`\n=== Actuary train: ${L.source}${SYNTHETIC ? "  [SYNTHETIC - NOT REAL DATA]" : ""}`);
  log(`asOf ${new Date(L.asOf * 1000).toISOString()}  pools ${L.pools.length}`);

  // ---------------------------------------------------------------- data quality
  const q = L.pools.map(poolQuality);
  const qBy = new Map(q.map((x) => [x.address, x]));
  const nCandles = q.map((x) => x.nCandles);
  const dupAddresses = L.pools.length - new Set(L.pools.map((p) => p.address)).size;
  const quality = {
    pools: L.pools.length,
    duplicateAddresses: dupAddresses,
    withCandles: q.filter((x) => x.nCandles > 0).length,
    noCandles: q.filter((x) => x.nCandles === 0).length,
    oneCandle: q.filter((x) => x.nCandles === 1).length,
    candleCountQuantiles: quantiles(nCandles),
    candleCountHistogram: countBy(nCandles, (n) => (n === 0 ? "0" : n === 1 ? "1" : n <= 7 ? "2-7" : n <= 30 ? "8-30" : n <= 90 ? "31-90" : n <= 365 ? "91-365" : ">365")),
    badCandles: q.reduce((s, x) => s + x.nBadCandles, 0),
    poolsWithBadCandles: q.filter((x) => x.nBadCandles > 0).length,
    tinyPricePools_lt1e10: q.filter((x) => x.minPrice < 1e-10).length,
    minPrice: Math.min(...q.map((x) => x.minPrice).filter(Number.isFinite)),
    extremeDailyMovePools_gt100x: q.filter((x) => x.maxAbsDailyLogRet > Math.log(100)).length,
    activeDayFracQuantiles: quantiles(q.filter((x) => x.nCandles > 1).map((x) => r6(x.activeDayFrac)!)),
    poolsWithGapOver14d: q.filter((x) => x.gapMaxDays > 14).length,
    lateStartOver7d: q.filter((x) => x.lateStartDays > 7).length,
    lateStartOver30d: q.filter((x) => x.lateStartDays > LATE_START_DAYS).length,
    candleBeforeCreation: q.filter((x) => x.candleBeforeCreation).length,
    noCreatedAt: q.filter((x) => x.noCreatedAt).length,
    baseIsMajor: q.filter((x) => x.baseIsMajor).length,
    quoteNotSolUsdc: q.filter((x) => !x.quoteMain).length,
    bondingCurvePools: q.filter((x) => x.bondingCurve).length,
    byDex: countBy(L.pools, (p) => p.dex || "?"),
    topQuotes: Object.fromEntries(Object.entries(countBy(L.pools, (p) => p.quoteToken?.symbol ?? "?")).slice(0, 12)),
    security: {
      any: L.pools.filter((p) => p.security).length,
      mintKnown: L.pools.filter((p) => p.security?.mintAuthorityRenounced !== undefined).length,
      mintRenounced: L.pools.filter((p) => p.security?.mintAuthorityRenounced === true).length,
      freezeKnown: L.pools.filter((p) => p.security?.freezeAuthorityRenounced !== undefined).length,
      freezeRenounced: L.pools.filter((p) => p.security?.freezeAuthorityRenounced === true).length,
      top10Known: L.pools.filter((p) => typeof p.security?.top10HolderPct === "number").length,
      top10Quantiles: quantiles(L.pools.map((p) => p.security?.top10HolderPct).filter((x): x is number => typeof x === "number")),
    },
    createdAtRange: [iso(Math.min(...L.pools.map((p) => p.createdAt).filter((x) => x > 0))), iso(Math.max(...L.pools.map((p) => p.createdAt)))],
  };

  // ---------------------------------------------------------------- modelling universe
  const excluded: Record<string, number> = { noCandles: 0, baseIsMajor: 0, lateStart: 0, candleBeforeCreation: 0, neverActive: 0, duplicate: 0 };
  const seen = new Set<string>();
  const pools: PoolWithHistory[] = [];
  for (const p of L.pools) {
    const x = qBy.get(p.address)!;
    if (seen.has(p.address)) excluded.duplicate++;
    else if (x.nCandles - x.nBadCandles <= 0) excluded.noCandles++;
    else if (x.baseIsMajor) excluded.baseIsMajor++;
    else if (x.lateStartDays > LATE_START_DAYS) excluded.lateStart++;
    else if (x.candleBeforeCreation) excluded.candleBeforeCreation++;
    else if (!(x.maxDailyVolume >= MIN_ACTIVE_USD)) excluded.neverActive++;
    else {
      seen.add(p.address);
      pools.push(prepare(p));
      continue;
    }
    seen.add(p.address);
  }
  const asOf = L.asOf;

  // ---------------------------------------------------------------- deaths + KM
  const deaths = new Map<string, DeathResult>(pools.map((p) => [p.address, poolDeath(p, { asOf, config: DEATH_CFG })]));
  const ds = [...deaths.values()];
  const died = ds.filter((d) => d.died);
  const deathStats = {
    modelPools: pools.length,
    excluded,
    died: died.length,
    deathRate: r6(died.length / pools.length),
    byCause: countBy(died, (d) => d.cause ?? "?"),
    censored: ds.filter((d) => d.censored).length,
    migratedCurves: ds.filter((d) => d.migrated).length,
    bondingCurveDeathRate: (() => {
      const bc = pools.filter((p) => isBondingCurveDex(p.dex));
      return bc.length ? r6(bc.filter((p) => deaths.get(p.address)!.died).length / bc.length) : null;
    })(),
    deathAgeQuantilesDays: quantiles(died.map((d) => r6(d.durationDays)!)),
    // Pools alive by the rule but with very sparse trading: candidates for "zombie" (dust-trade) pools.
    aliveButSparse: pools.filter((p) => {
      const d = deaths.get(p.address)!;
      const x = qBy.get(p.address)!;
      return !d.died && !d.migrated && x.activeDayFrac < 0.2 && x.nCandles > 1;
    }).length,
    // Point-in-time death state (core deathTimeline, the model's label): how often the rule fires and later stops holding.
    pointInTime: (() => {
      const tls = pools.map((p) => poolDeathTimeline(p, { asOf, config: DEATH_CFG }));
      const ended = (c?: string) => tls.filter((tl) => tl.spells.some((s) => s.toT !== null && (!c || s.cause === c))).length;
      return {
        poolsEverDeclared: tls.filter((tl) => tl.spells.length > 0).length,
        poolsDeadAtAsOf: tls.filter((tl) => deadSpellAt(tl, asOf) !== null).length,
        poolsWithASpellThatEnded: ended(),
        poolsWithACrashSpellThatEnded: ended("crash"),
        poolsWithAnInactivitySpellThatEnded: ended("inactive"),
        spells: tls.reduce((s, tl) => s + tl.spells.length, 0),
        firstDeclarationByCause: countBy(tls.filter((tl) => tl.spells.length), (tl) => tl.spells[0].cause),
        migratedCurves: tls.filter((tl) => tl.migratedT !== null).length,
      };
    })(),
  };

  const samples = pools.map((p) => {
    const d = deaths.get(p.address)!;
    const start = poolStartT(p);
    let ft = start + DAY; // features at age 1 day (end of day 1)
    if (d.deathT !== null) ft = Math.min(ft, d.deathT);
    const bars = p.candles.filter((c) => c.t <= ft);
    const vol1 = bars.reduce((s, c) => s + c.v, 0);
    return {
      durationDays: d.durationDays,
      event: d.died,
      liq: liquidityBucket(reserveAt(p, ft)),
      vol: vol1 < 1_000 ? "a:<$1k" : vol1 < 10_000 ? "b:$1k-10k" : vol1 < 100_000 ? "c:$10k-100k" : "d:>=$100k",
      mint: p.security?.mintAuthorityRenounced === undefined ? "unknown" : p.security.mintAuthorityRenounced ? "renounced" : "not_renounced",
      curve: isBondingCurveDex(p.dex) ? "bonding_curve" : "amm",
      year: iso(start).slice(0, 4),
    };
  });
  const kmAll = kaplanMeier(samples, { ci: "loglog" });
  const strata = {
    liquidityProxyDay1: kaplanMeierStratified(samples, (s) => s.liq, { ci: "loglog" }),
    volumeDay1: kaplanMeierStratified(samples, (s) => s.vol, { ci: "loglog" }),
    mintRenounced: kaplanMeierStratified(samples, (s) => s.mint, { ci: "loglog" }),
    poolType: kaplanMeierStratified(samples, (s) => s.curve, { ci: "loglog" }),
    creationYear: kaplanMeierStratified(samples, (s) => s.year, { ci: "loglog" }),
  };
  const stratSummary = Object.fromEntries(
    Object.entries(strata).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([s, km]) => [s, kmSummary(km)]))]),
  );

  // ---------------------------------------------------------------- time split
  let tMin = Infinity;
  for (const p of pools) if (p.candles.length) tMin = Math.min(tMin, p.candles[0].t);
  const splitT = Math.floor((tMin + (asOf - tMin) * SPLIT_FRAC) / DAY) * DAY;
  const trainPools = truncatePoolsAt(pools, splitT);
  const trainObsBy = {
    hindsight: buildObs(trainPools, splitT, "hindsight"),
    pointInTime: buildObs(trainPools, splitT, "pointInTime"),
  };
  const testObsBy = {
    hindsight: buildObs(pools, asOf, "hindsight").filter((o) => o.t > splitT),
    pointInTime: buildObs(pools, asOf, "pointInTime").filter((o) => o.t > splitT),
  };
  const recipe = RECIPES[FEATURE_SET];
  const trainObsRaw = trainObsBy[recipe.labels];
  // Every recipe is judged on the point-in-time test set (the event a trader can act on).
  const testObsRaw = testObsBy.pointInTime;
  const trainKM = kaplanMeier(
    trainPools.map((p) => {
      const d = poolDeath(p, { asOf: splitT, config: DEATH_CFG });
      return { durationDays: d.durationDays, event: d.died };
    }),
  );

  const ablations: Record<string, ReturnType<typeof evalSummary>> = {};
  const splitModels: Record<string, SurvivalModel> = {};
  let chosen: { model: SurvivalModel; ev: HorizonEvaluation[] } | null = null;
  for (const [name, r] of Object.entries(RECIPES)) {
    const model = trainSurvivalModel(maskObs(trainObsBy[r.labels], r.masked), { l2: L2, trainedUntil: splitT });
    const ev = evaluateModel(model, testObsRaw);
    ablations[name] = evalSummary(ev);
    splitModels[name] = model;
    if (name === FEATURE_SET) chosen = { model, ev };
  }
  // The v1 numbers as published: legacy recipe on the legacy (hindsight) test set, with its KM age baseline.
  const legacyOnLegacyTest = evalSummary(evaluateModel(splitModels.legacy, testObsBy.hindsight));
  const baseline = ageBaseline(trainKM, testObsBy.hindsight);
  // Recent window: security values were read at the snapshot, so they are closest to point-in-time at the end of the data.
  const RECENT_DAYS = 90;
  const recentObs = testObsRaw.filter((o) => o.t > asOf - RECENT_DAYS * DAY);
  const recent = Object.fromEntries(
    ["pit", "pit+security"].map((k) => [k, evalSummary(evaluateModel(splitModels[k], recentObs))]),
  );
  // Pools that traded >= $100 on their last day (daysSilent 0): the silence features cannot carry the prediction here.
  const activeObs = testObsRaw.filter((o) => o.features.daysSilent === 0);
  const activeOnly = Object.fromEntries(
    Object.keys(RECIPES).map((k) => [k, evalSummary(evaluateModel(splitModels[k], activeObs))]),
  );
  const silentBuckets = Object.fromEntries(
    ["legacy", "pit", "pit+security", "pit-v1features"].map((k) => [k, silentCalibration(splitModels[k], testObsRaw)]),
  );

  // ---------------------------------------------------------------- final model on all data
  const masked = recipe.masked;
  const allObs = maskObs(buildObs(pools, asOf, recipe.labels), masked);
  const finalModel = trainSurvivalModel(allObs, { l2: L2, trainedUntil: asOf });
  const dv = computeDataVersion(L.pools);

  const modelFile = {
    schema: "actuary.survival-model/v2",
    label: SYNTHETIC ? synthetic.SYNTHETIC_LABEL : "real",
    modelVersion: finalModel.modelVersion,
    trainedUntil: finalModel.trainedUntil,
    trainedUntilIso: new Date((finalModel.trainedUntil ?? 0) * 1000).toISOString(),
    dataVersion: dv,
    snapshot: L.source,
    featureSet: FEATURE_SET,
    maskedFeatures: masked,
    preprocessing: {
      candleTimestamp: "close (CoinGecko bar open + 1 day); evaluate live features with candles closed by now",
      excluded: "base token is a major (SOL/USDC/...), first candle > 30d after creation, no candles, never a day with >= USD " + MIN_ACTIVE_USD + " volume",
      maskedFeaturesNote: "masked features were set to 0 in training, so their weights are exactly 0",
      observationSchedule: `daily for the first ${DENSE_DAYS} days of a pool's life, weekly after`,
      labels: recipe.labels,
      labelNote:
        recipe.labels === "pointInTime"
          ? "label: the pool is declared dead point-in-time within h days (core deathTimeline: the rule judged on data known at each moment; inactivity fires 14 days after the last >= $100 day, a crash at the close of a >95% drawdown); observations on every scheduled day the pool is not dead point-in-time, silent days included"
          : "label: hindsight death (detectDeath on the full data) within h days; observations only before it",
      deathConfig: { ...DEFAULT_DEATH_CONFIG, ...DEATH_CFG },
    },
    nPools: pools.length,
    nObservations: finalModel.nObservations,
    featureMeans: featureMeans(allObs),
    coefficients: coefTable(finalModel, allObs),
    /** Pass JSON.stringify(model) to core deserializeModel (verifies modelVersion). */
    model: finalModel,
  };

  const evalFile = {
    schema: "actuary.eval/v2",
    label: SYNTHETIC ? synthetic.SYNTHETIC_LABEL : "real",
    generatedAt: new Date().toISOString(),
    snapshot: L.source,
    asOf,
    dataVersion: dv,
    modelVersion: finalModel.modelVersion,
    featureSet: FEATURE_SET,
    dataQuality: quality,
    deaths: deathStats,
    km: {
      overall: { summary: kmSummary(kmAll), points: downsampleKM(kmAll) },
      strata: Object.fromEntries(
        Object.entries(strata).map(([k, v]) => [
          k,
          Object.fromEntries(Object.entries(v).map(([s, km]) => [s, { summary: kmSummary(km), points: downsampleKM(km) }])),
        ]),
      ),
      note: "liquidityProxyDay1 uses the sqrt-price proxy anchored at the snapshot reserve (leaks later rugs); volumeDay1 is leak-free.",
    },
    split: {
      splitT,
      splitIso: iso(splitT),
      trainFrac: SPLIT_FRAC,
      trainPools: trainPools.length,
      trainObservations: trainObsRaw.length,
      testObservations: testObsRaw.length,
      trainObservationsHindsight: trainObsBy.hindsight.length,
      testObservationsHindsight: testObsBy.hindsight.length,
      method:
        "train: pools truncated at splitT, deaths/labels judged with data <= splitT only; test: observations with t > splitT on the full data (point-in-time labels for every recipe)",
    },
    legacyOnHindsightTest: legacyOnLegacyTest,
    livecardDecision:
      "Snapshot security features are not used by any shipped model: pit+security vs pit changes 1d/7d AUC by <= 0.002 and helps only at 30d (see ablations, recentWindow); the values are snapshot-time, so even that gain is not clean evidence. The live Risk Card uses the same point-in-time model as the backtest.",
    silentBucketCalibration: silentBuckets,
    activeOnly: { note: "test observations with daysSilent = 0", observations: activeObs.length, metrics: activeOnly },
    recentWindow: { days: RECENT_DAYS, observations: recentObs.length, metrics: recent },
    outOfSample: evalSummary(chosen!.ev),
    outOfSampleDecileCalibration: quantileCalibration(chosen!.model, testObsRaw),
    /** Age-only baseline on the same (point-in-time) test set: the "age-only" recipe (logistic on log1p(age)). */
    ageOnlyBaseline: ablations["age-only"].map((e) => ({ horizon: e.horizonDays, auc: e.auc, brier: e.brier })),
    /** v1 reference: KM age baseline (hindsight deaths of the training pools) on the hindsight test set. */
    legacyAgeOnlyBaselineKM: baseline,
    ablations,
    trainSplitModelVersion: chosen!.model.modelVersion,
    finalCoefficients: modelFile.coefficients,
  };

  // ---------------------------------------------------------------- print
  log(`\n--- data quality`);
  log(`pools ${quality.pools} | with candles ${quality.withCandles} (${pct(quality.withCandles / quality.pools)}) | 1 candle ${quality.oneCandle} | dup ${dupAddresses}`);
  log(`candle counts ${JSON.stringify(quality.candleCountHistogram)}  quantiles ${JSON.stringify(quality.candleCountQuantiles)}`);
  log(`bad candles ${quality.badCandles} in ${quality.poolsWithBadCandles} pools | min price ${quality.minPrice.toExponential(2)} | <1e-10: ${quality.tinyPricePools_lt1e10} pools | >100x daily moves: ${quality.extremeDailyMovePools_gt100x} pools`);
  log(`active-day fraction quantiles ${JSON.stringify(quality.activeDayFracQuantiles)} | gaps >14d: ${quality.poolsWithGapOver14d} pools`);
  log(`late start >7d ${quality.lateStartOver7d}, >30d ${quality.lateStartOver30d} | candle before creation ${quality.candleBeforeCreation} | base is major ${quality.baseIsMajor} | quote not SOL/USDC/USDT ${quality.quoteNotSolUsdc}`);
  log(`dex ${JSON.stringify(quality.byDex)}`);
  log(`security ${JSON.stringify(quality.security)}`);
  log(`\n--- deaths (asOf ${iso(asOf)}, model universe ${pools.length}, excluded ${JSON.stringify(excluded)})`);
  log(`died ${died.length} (${pct(deathStats.deathRate)}) by cause ${JSON.stringify(deathStats.byCause)} | migrated curves (censored) ${deathStats.migratedCurves} | alive-but-sparse ${deathStats.aliveButSparse}`);
  log(`age at death quantiles (days) ${JSON.stringify(deathStats.deathAgeQuantilesDays)}`);
  log(`point-in-time death state: ${JSON.stringify(deathStats.pointInTime)}`);
  const ks = kmSummary(kmAll);
  log(`KM overall: median ${ks.medianDays?.toFixed(2) ?? "not reached"} d | S(1) ${f3(ks.S1!)} S(7) ${f3(ks.S7!)} S(30) ${f3(ks.S30!)} S(90) ${f3(ks.S90!)} S(365) ${f3(ks.S365!)}`);
  for (const [k, v] of Object.entries(stratSummary)) {
    log(`KM by ${k}:`);
    for (const [s, m] of Object.entries(v))
      log(`   ${s.padEnd(16)} n=${String(m.n).padStart(5)} ev=${String(m.events).padStart(5)} med=${m.medianDays?.toFixed(1) ?? "-"} S1=${f3(m.S1!)} S7=${f3(m.S7!)} S30=${f3(m.S30!)} S90=${f3(m.S90!)}`);
  }
  log(`\n--- out-of-time evaluation (train <= ${iso(splitT)}, test after; features=${FEATURE_SET})`);
  log(`train pools ${trainPools.length}, train obs ${trainObsRaw.length}, test obs ${testObsRaw.length}`);
  for (const [name, ev] of Object.entries(ablations)) {
    log(`  [${name}${name === FEATURE_SET ? " *" : ""}]`);
    for (const e of ev)
      log(`    ${String(e.horizonDays).padStart(2)}d n=${e.n} pos=${e.nPos} base=${pct(e.baseRate!)} AUC=${f3(e.auc!)} Brier=${f3(e.brier!)} vs base ${f3(e.brierBaseline!)} (skill ${pct(e.brierSkill!)})`);
  }
  log(`  [v1 age-only KM baseline, hindsight test set] ${baseline.map((b) => `${b.horizon}d AUC=${f3(b.auc ?? NaN)} Brier=${f3(b.brier ?? NaN)}`).join(" | ")}`);
  log(`  [legacy on the hindsight test set (v1 published)] ` + legacyOnLegacyTest.map((e) => `${e.horizonDays}d AUC=${f3(e.auc!)} Brier=${f3(e.brier!)}`).join(" | "));
  log(`  active only (daysSilent 0, ${activeObs.length} obs):`);
  for (const [k, ev] of Object.entries(activeOnly)) log(`    [${k}] ` + ev.map((e) => `${e.horizonDays}d n=${e.n} pos=${e.nPos} AUC=${f3(e.auc!)} Brier=${f3(e.brier!)} skill ${pct(e.brierSkill!)}`).join(" | "));
  log(`  recent window (last ${RECENT_DAYS}d, ${recentObs.length} obs):`);
  for (const [k, ev] of Object.entries(recent)) log(`    [${k}] ` + ev.map((e) => `${e.horizonDays}d n=${e.n} pos=${e.nPos} AUC=${f3(e.auc!)} Brier=${f3(e.brier!)} skill ${pct(e.brierSkill!)}`).join(" | "));
  log(`  calibration by days silent (observed vs mean predicted, point-in-time labels):`);
  for (const [k, rows] of Object.entries(silentBuckets))
    log(`    [${k}] ` + rows.map((r) => `${r.silentDays}: n=${r.n7} 7d ${pct(r.observed7d!)}/${pct(r.meanP7d!)} 30d ${pct(r.observed30d!)}/${pct(r.meanP30d!)}`).join(" | "));
  log(`  calibration (${FEATURE_SET}):`);
  for (const e of evalFile.outOfSample)
    log(`    ${e.horizonDays}d ` + e.calibration.map((c) => `[${c.lo.toFixed(1)}-${c.hi.toFixed(1)}) n=${c.count} pred=${f3(c.meanPred!)} obs=${f3(c.observedRate!)}`).join("  "));
  log(`  decile calibration (${FEATURE_SET}), mean pred -> observed:`);
  for (const e of evalFile.outOfSampleDecileCalibration)
    log(`    ${String(e.horizonDays).padStart(2)}d ` + e.deciles.map((d) => `${f3(d.meanPred)}->${f3(d.observedRate)}`).join(" "));
  log(`\n--- final model ${finalModel.modelVersion} (all data, ${finalModel.nObservations} obs, trainedUntil ${iso(asOf)})`);
  for (const h of ["1", "7", "30"] as const) {
    const m = finalModel.horizons[h];
    log(`  ${h}d: n=${m.n} pos=${m.nPos} converged=${m.converged} | ` + modelFile.coefficients[h].map((c) => `${c.design} ${c.stdCoef > 0 ? "+" : ""}${c.stdCoef.toFixed(2)}`).join(", "));
  }

  if (WRITE) {
    mkdirSync(OUT_DIR, { recursive: true });
    const suffix = SYNTHETIC ? "synthetic" : "latest";
    writeFileSync(path.join(OUT_DIR, `survival-${suffix}.json`), JSON.stringify(modelFile, null, 1));
    writeFileSync(path.join(OUT_DIR, `eval-${suffix}.json`), JSON.stringify(evalFile));
    log(`\nwrote ${path.relative(ROOT, path.join(OUT_DIR, `survival-${suffix}.json`))} and eval-${suffix}.json`);
  } else log(`\n(synthetic run: nothing written; pass --write to write *-synthetic.json)`);
  log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main();
