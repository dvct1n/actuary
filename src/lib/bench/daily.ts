/**
 * Daily out-of-sample benchmark (scripts/jupiter-daily.ts, scripts/jupiter-daily-report.ts): the pure parts.
 *
 * A fixed panel of held-out tokens is re-quoted on Jupiter's best route every day and the FROZEN cost models (single-pool
 * calibrated, token-wide, learned depth and the gated live rule, each with its 90% band) are scored against the quotes.
 * Everything here is deterministic and network-free: the panel's request plan, the per-quote predictions, the aggregate
 * metrics of one day, the merge of several days and the markdown table written into docs/METHODOLOGY.md.
 */
import {
  IMPACT_CALIBRATION,
  LEARNED_DEPTH_CALIBRATION,
  TOKEN_IMPACT_CALIBRATION,
  calibratedCost,
  depthSizeBucket,
  effectiveDepthUsd,
  errStats,
  hash32,
  learnedDepthApplies,
  learnedImpactPct,
  quantile,
  relImpactPct,
  splitImpactPct,
  splitVenues,
  type ImpactCalibration,
  type LearnedDepthCalibration,
  type TokenDepthFeatures,
  type TokenImpactCalibration,
  type TokenVenue,
} from "../core";
import type { FitCalSource } from "./fitcal";

export const DAILY_SIZES_USD = [100, 1000, 10_000, 100_000] as const;
/** Jupiter lite-api requests one daily run may spend (planned quotes + SOL price; retries count too). */
export const DAILY_REQUEST_BUDGET = 900;
export const DAILY_EPS_PCT = 0.02;
/** A best-route $1 round trip that returns less than this share of the input: listed depth not tradable (excluded, counted). */
export const PATHOLOGICAL_ROUND_TRIP = 0.8;

export type TokenClass = "liquid" | "long-tail";
export type ModelKey = "singlePool" | "tokenWide" | "learnedDepth" | "gated";
export const MODEL_KEYS: readonly ModelKey[] = ["singlePool", "tokenWide", "learnedDepth", "gated"];

export interface PanelEntry {
  mint: string;
  symbol: string;
  /** What the token is bought with: SOL, USDC for SOL itself. */
  inputMint: string;
  /** Deepest venue's DEX family and liquid / long-tail class, frozen from the panel's build day (groups stay fixed). */
  family: string;
  class: TokenClass;
  /** "depth-test": a held-out token of the 2026-12-07 depth benchmark; "hash-test": a test-split candidate never quoted. */
  origin: "depth-test" | "hash-test";
  buySizesUsd: number[];
  sellSizesUsd: number[];
  /**
   * Every pool of the token's CoinGecko token -> pools lists on the build day and the first run (addresses only), and whether
   * any of them is in a shipped model's fit / calibration set (src/lib/bench/fitcal.ts): "clean" tokens are the held-out
   * panel; "in-sample" tokens are kept as an in-sample control group, quoted and reported separately, never in the held-out
   * metrics.
   */
  pools: string[];
  heldOut: "clean" | "in-sample";
  /** For in-sample tokens: the models whose fit / calibration set holds one of its pools. */
  inSampleVia?: FitCalSource[];
}

export interface DailyPanel {
  version: string;
  builtOn: string;
  description: string;
  selection: Record<string, unknown>;
  /** Frozen band of the single-pool model at token level (log ratio quantiles), from the depth benchmark's calibration tokens. */
  singlePoolBand: { impact: [number, number]; provenance: string };
  sizesUsd: number[];
  plannedRequests: number;
  /** The fit / calibration pool list (data/benchmarks/fitcal-pools.json) the clean flags were computed against. */
  fitCalVersion: string;
  /** Earlier versions of the panel (records written with them stay valid). */
  previousVersions?: Array<{ version: string; change: string }>;
  entries: PanelEntry[];
}

/** Planned Jupiter quotes of one token: $1 buy and sell references plus the sizes. */
export function plannedQuotes(e: Pick<PanelEntry, "buySizesUsd" | "sellSizesUsd">): number {
  return 2 + e.buySizesUsd.length + e.sellSizesUsd.length;
}

/** Planned requests of a whole run (the SOL price request included). */
export function plannedRequests(entries: Array<Pick<PanelEntry, "buySizesUsd" | "sellSizesUsd">>): number {
  return 1 + entries.reduce((a, e) => a + plannedQuotes(e), 0);
}

/**
 * Sizes quoted for a token: every buy size up to half the total venue reserve, and the sells at every other of those sizes
 * (alternating by a hash of the mint, so each sell size is quoted for about half the panel): ~8 quotes per token.
 */
export function panelSizes(mint: string, totalReserveUsd: number): { buySizesUsd: number[]; sellSizesUsd: number[] } {
  const buy = DAILY_SIZES_USD.filter((s) => s <= 0.5 * totalReserveUsd);
  const parity = hash32(`daily-sell:${mint}`) % 2;
  const sell = buy.filter((_, i) => i % 2 === parity);
  return { buySizesUsd: [...buy], sellSizesUsd: sell };
}

/** Panel sanity: unique mints, sizes from the fixed list, the request plan within the budget. Returns the problems found. */
export function validatePanel(p: DailyPanel): string[] {
  const errs: string[] = [];
  const mints = new Set<string>();
  for (const e of p.entries) {
    if (mints.has(e.mint)) errs.push(`duplicate mint ${e.mint}`);
    mints.add(e.mint);
    for (const s of [...e.buySizesUsd, ...e.sellSizesUsd]) if (!(DAILY_SIZES_USD as readonly number[]).includes(s)) errs.push(`${e.mint}: size ${s}`);
    if (!e.sellSizesUsd.every((s) => e.buySizesUsd.includes(s))) errs.push(`${e.mint}: sell size without a buy`);
    if (e.class !== "liquid" && e.class !== "long-tail") errs.push(`${e.mint}: class ${e.class}`);
    if (e.heldOut !== "clean" && e.heldOut !== "in-sample") errs.push(`${e.mint}: heldOut ${e.heldOut}`);
    if (!Array.isArray(e.pools) || !e.pools.length) errs.push(`${e.mint}: no pools`);
  }
  const planned = plannedRequests(p.entries);
  if (planned !== p.plannedRequests) errs.push(`plannedRequests ${p.plannedRequests} != ${planned}`);
  if (planned > DAILY_REQUEST_BUDGET) errs.push(`planned ${planned} requests > budget ${DAILY_REQUEST_BUDGET}`);
  return errs;
}

// ---------------------------------------------------------------- predictions

export interface Prediction {
  pred: number;
  band: [number, number];
}
export type Predictions = Record<ModelKey, Prediction | null> & { gatedModel: "learnedDepth" | "tokenWide" | "singlePool" };

export function bandAround(pred: number, q: [number, number], eps = DAILY_EPS_PCT): [number, number] {
  return [Math.min(pred, Math.max(0, (pred + eps) * Math.exp(q[0]) - eps)), Math.max(pred, Math.min(100, (pred + eps) * Math.exp(q[1]) - eps))];
}

export interface FrozenModels {
  cal: ImpactCalibration;
  tcal: TokenImpactCalibration;
  ldc: LearnedDepthCalibration;
  singlePoolBand: [number, number];
}

export function frozenModels(singlePoolBand: [number, number]): FrozenModels {
  return { cal: IMPACT_CALIBRATION, tcal: TOKEN_IMPACT_CALIBRATION, ldc: LEARNED_DEPTH_CALIBRATION, singlePoolBand };
}

/**
 * The frozen models' impact (%) of size S relative to the reference size (Jupiter's impact is measured against a $1 quote on
 * the same route), with their bands, the same way scripts/jupiter-depth-benchmark.ts scored its test tokens. Gated = the live
 * Risk Card rule: learned depth where the calibration's gate applies (today's venues), else token-wide, else single-pool.
 */
export function predictAll(f: TokenDepthFeatures, twVenues: TokenVenue[], side: "buy" | "sell", sizeUsd: number, refUsd: number, m: FrozenModels): Predictions {
  const d = f.deepest;
  const sp = (x: number) => calibratedCost(x, d.reserveUsd, d.dex, m.cal, { side, volume24hUsd: d.volume24hUsd }).impactPct / 100;
  const single = relImpactPct(sp(sizeUsd), sp(refUsd));
  const singlePool: Prediction = { pred: single, band: bandAround(single, m.singlePoolBand) };
  let tokenWide: Prediction | null = null;
  if (twVenues.length) {
    const sv = splitVenues(twVenues, m.cal, side, m.tcal.secondaryWeight ?? 1);
    const tw = (x: number) => splitImpactPct(x, sv, m.tcal) / 100;
    const p = relImpactPct(tw(sizeUsd), tw(refUsd));
    const q = (twVenues.length > 1 ? m.tcal.band.byGroup?.multi?.impact : m.tcal.band.byGroup?.single?.impact) ?? m.tcal.band.impact;
    tokenWide = { pred: p, band: bandAround(p, q) };
  }
  const ld = (x: number) => learnedImpactPct(x, f, m.ldc, m.cal, side) / 100;
  const lp = relImpactPct(ld(sizeUsd), ld(refUsd));
  const learnedDepth: Prediction = { pred: lp, band: bandAround(lp, m.ldc.band.bySize?.[depthSizeBucket(sizeUsd)]?.impact ?? m.ldc.band.impact) };
  const gatedModel = learnedDepthApplies(f, m.ldc) ? "learnedDepth" : tokenWide ? "tokenWide" : "singlePool";
  const gated = gatedModel === "learnedDepth" ? learnedDepth : gatedModel === "tokenWide" ? tokenWide : singlePool;
  return { singlePool, tokenWide, learnedDepth, gated, gatedModel };
}

/** Effective depth of the learned model at a $10k buy (USD) and as a multiple of the deepest venue's reserve. */
export function deffAt10k(f: TokenDepthFeatures, ldc: LearnedDepthCalibration = LEARNED_DEPTH_CALIBRATION): { deffUsd: number; multiple: number } {
  const D = effectiveDepthUsd(10_000, f, ldc, "buy");
  return { deffUsd: D, multiple: D / f.deepest.reserveUsd };
}

// ---------------------------------------------------------------- one day's aggregates

/** One scored quote (kept in the scratch folder only; the committed record holds aggregates). */
export interface DailyObs {
  mint: string;
  family: string;
  class: TokenClass;
  side: "buy" | "sell";
  sizeUsd: number;
  measPct: number;
  preds: Predictions;
  /** Clean held-out token today: a clean panel token whose pool list of the day has no fit / calibration pool either. */
  clean: boolean;
}

export interface Metric {
  n: number;
  medAbsErrPp: number | null;
  medAbsLogRatio: number | null;
  /** Median log((Jupiter + eps) / (model + eps)): > 0 = the model under-estimates. */
  medLogRatio: number | null;
  within2x: number | null;
  bandCoverage: number | null;
}
export interface GroupMetrics {
  group: string;
  n: number;
  tokens: number;
  medianJupiterPct: number | null;
  models: Record<ModelKey, Metric>;
}

const r4 = (x: number) => (Number.isFinite(x) ? Number(x.toFixed(4)) : null);
const lr = (pred: number, meas: number, eps = DAILY_EPS_PCT) => Math.log(meas + eps) - Math.log(Math.max(0, pred) + eps);

export function metricOf(rows: Array<{ meas: number; p: Prediction }>): Metric {
  if (!rows.length) return { n: 0, medAbsErrPp: null, medAbsLogRatio: null, medLogRatio: null, within2x: null, bandCoverage: null };
  const s = errStats(rows.map((r) => r.p.pred), rows.map((r) => r.meas), DAILY_EPS_PCT);
  const inBand = rows.filter((r) => r.meas >= r.p.band[0] - 1e-9 && r.meas <= r.p.band[1] + 1e-9).length;
  return {
    n: rows.length,
    medAbsErrPp: r4(s.medAbsErrPp),
    medAbsLogRatio: r4(s.medAbsLogRatio),
    medLogRatio: r4(quantile(rows.map((r) => lr(r.p.pred, r.meas)), 0.5)),
    within2x: r4(s.within2x),
    bandCoverage: r4(inBand / rows.length),
  };
}

export const sizeLabel = (s: number) => `$${s >= 1000 ? `${s / 1000}k` : s}`;

/** The groups of the daily record: all, class, family, size, side, class x size. */
export function dailyGroups(obs: DailyObs[]): Array<[string, (o: DailyObs) => boolean]> {
  const fams = [...new Set(obs.map((o) => o.family))].sort();
  const sizes = [...DAILY_SIZES_USD];
  return [
    ["all", () => true],
    ["liquid", (o) => o.class === "liquid"],
    ["long-tail", (o) => o.class === "long-tail"],
    ...fams.map((f) => [`family:${f}`, (o: DailyObs) => o.family === f] as [string, (o: DailyObs) => boolean]),
    ...sizes.map((s) => [`size:${sizeLabel(s)}`, (o: DailyObs) => o.sizeUsd === s] as [string, (o: DailyObs) => boolean]),
    ["buys", (o) => o.side === "buy"],
    ["sells", (o) => o.side === "sell"],
    ...sizes.flatMap((s) =>
      (["liquid", "long-tail"] as const).map((c) => [`${c} ${sizeLabel(s)}`, (o: DailyObs) => o.class === c && o.sizeUsd === s] as [string, (o: DailyObs) => boolean]),
    ),
  ];
}

export function aggregateDay(obs: DailyObs[]): GroupMetrics[] {
  return dailyGroups(obs).map(([group, g]) => {
    const os = obs.filter(g);
    const models = Object.fromEntries(
      MODEL_KEYS.map((k) => [k, metricOf(os.filter((o) => o.preds[k]).map((o) => ({ meas: o.measPct, p: o.preds[k]! })))]),
    ) as Record<ModelKey, Metric>;
    return { group, n: os.length, tokens: new Set(os.map((o) => o.mint)).size, medianJupiterPct: os.length ? r4(quantile(os.map((o) => o.measPct), 0.5)) : null, models };
  });
}

/** The clean held-out metrics and the in-sample control group's, from one day's observations ("all" first in both). */
export function splitHeldOut(obs: DailyObs[]): { metrics: GroupMetrics[]; metricsInSample: GroupMetrics[]; cleanTokens: number; inSampleTokens: number } {
  const clean = obs.filter((o) => o.clean);
  const inSample = obs.filter((o) => !o.clean);
  return {
    metrics: aggregateDay(clean),
    metricsInSample: aggregateDay(inSample),
    cleanTokens: new Set(clean.map((o) => o.mint)).size,
    inSampleTokens: new Set(inSample.map((o) => o.mint)).size,
  };
}

/** Per-token drift of the effective depth vs the first daily run: log(D_eff today / D_eff day 1). */
export function deffDrift(today: Map<string, number>, day1: Map<string, number>): { tokens: number; medianLogRatio: number | null; medianAbsLogRatio: number | null; p90AbsLogRatio: number | null } {
  const xs: number[] = [];
  for (const [m, d] of today) {
    const b = day1.get(m);
    if (b && d > 0 && b > 0) xs.push(Math.log(d / b));
  }
  if (!xs.length) return { tokens: 0, medianLogRatio: null, medianAbsLogRatio: null, p90AbsLogRatio: null };
  return { tokens: xs.length, medianLogRatio: r4(quantile(xs, 0.5)), medianAbsLogRatio: r4(quantile(xs.map(Math.abs), 0.5)), p90AbsLogRatio: r4(quantile(xs.map(Math.abs), 0.9)) };
}

export interface DailyRecord {
  date: string;
  generatedAt: string;
  panelVersion: string;
  models: { impact: string; tokenWide: string; learnedDepth: string; singlePoolBand: [number, number] };
  solUsd: number;
  runtimeSec: number;
  jupiterRequests: number;
  coingeckoRequests: number;
  coverage: {
    panelTokens: number;
    tokensWithFeatures: number;
    tokensRouted: number;
    tokensScored: number;
    pathologicalTokens: number;
    noVenueTokens: number;
    noRouteTokens: number;
    plannedQuotes: number;
    okQuotes: number;
    scoredQuotes: number;
    /** Tokens where the live gate picked learned depth today, and tokens whose gate changed vs the panel's class. */
    gatedLearned: number;
    classChanged: number;
  };
  /**
   * The clean held-out filter: `metrics` score only clean tokens (no pool of the token in any model's fit / calibration set,
   * on the panel's frozen lists and on the day's list); `metricsInSample` scores the in-sample control tokens. Coverage counts
   * above (tokensScored, scoredQuotes) are the clean tokens'.
   */
  heldOutFilter: {
    fitCalVersion: string;
    cleanPanelTokens: number;
    inSamplePanelTokens: number;
    /** Clean panel tokens whose pool list of the day holds a fit / calibration pool (scored in-sample that day). */
    inSampleToday: number;
    inSampleTokensScored: number;
    inSampleQuotes: number;
    /** Set when the filter was applied after the run, from the run's scratch observations (no new quote). */
    rescored?: string;
  };
  metricsInSample: GroupMetrics[];
  deff: {
    byClass: Record<TokenClass, { tokens: number; medianDeffUsd: number | null; medianMultiple: number | null }>;
    driftVsDay1: ReturnType<typeof deffDrift> & { baselineDate: string | null };
  };
  metrics: GroupMetrics[];
}

// ---------------------------------------------------------------- merge + markdown

export const DAILY_MARKERS = { start: "<!-- daily-benchmark:start -->", end: "<!-- daily-benchmark:end -->" } as const;

/** Pooled metrics over days: per group and model, the n-weighted mean of each day's statistic (medians are not additive). */
export function pooledMetrics(records: DailyRecord[], pick: (r: DailyRecord) => GroupMetrics[] | undefined = (r) => r.metrics): GroupMetrics[] {
  const groups = [...new Set(records.flatMap((r) => (pick(r) ?? []).map((g) => g.group)))];
  return groups.map((group) => {
    const rows = records.map((r) => (pick(r) ?? []).find((g) => g.group === group)).filter((g): g is GroupMetrics => !!g);
    const wmean = (xs: Array<[number | null, number]>) => {
      const ok = xs.filter(([v, w]) => v !== null && w > 0) as Array<[number, number]>;
      const w = ok.reduce((a, [, x]) => a + x, 0);
      return w ? r4(ok.reduce((a, [v, x]) => a + v * x, 0) / w) : null;
    };
    const models = Object.fromEntries(
      MODEL_KEYS.map((k) => {
        const ms = rows.map((g) => g.models[k]);
        const m: Metric = {
          n: ms.reduce((a, x) => a + x.n, 0),
          medAbsErrPp: wmean(ms.map((x) => [x.medAbsErrPp, x.n])),
          medAbsLogRatio: wmean(ms.map((x) => [x.medAbsLogRatio, x.n])),
          medLogRatio: wmean(ms.map((x) => [x.medLogRatio, x.n])),
          within2x: wmean(ms.map((x) => [x.within2x, x.n])),
          bandCoverage: wmean(ms.map((x) => [x.bandCoverage, x.n])),
        };
        return [k, m];
      }),
    ) as Record<ModelKey, Metric>;
    return { group, n: rows.reduce((a, g) => a + g.n, 0), tokens: Math.max(0, ...rows.map((g) => g.tokens)), medianJupiterPct: wmean(rows.map((g) => [g.medianJupiterPct, g.n])), models };
  });
}

const f3 = (x: number | null) => (x === null ? "n/a" : x.toFixed(3));
const f2 = (x: number | null) => (x === null ? "n/a" : x.toFixed(2));
const pc = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
const cell = (m: Metric) => (m.n ? `${f3(m.medAbsErrPp)} / ${f2(m.medAbsLogRatio)} / ${pc(m.within2x)} / ${pc(m.bandCoverage)}` : "n/a");

/** Groups printed in the METHODOLOGY table (the full set stays in the JSON records). */
export const REPORT_GROUPS = ["all", "liquid", "long-tail", "size:$100", "size:$1k", "size:$10k", "size:$100k", "liquid $100k", "long-tail $100k", "buys", "sells"];

export function renderDailyMarkdown(records: DailyRecord[]): string {
  const rs = [...records].sort((a, b) => a.date.localeCompare(b.date));
  if (!rs.length) return "_No daily run yet._";
  const lines: string[] = [];
  lines.push(`Days: ${rs.length} (${rs[0].date} to ${rs[rs.length - 1].date}); panel ${rs[rs.length - 1].panelVersion}. Generated by \`npm run bench:daily\`.`);
  lines.push("");
  lines.push(
    "Held-out metrics use **clean tokens only**: no pool of the token in any shipped model's fit / calibration set (`data/benchmarks/fitcal-pools.json`). The in-sample control tokens are quoted the same way and reported separately below.",
  );
  lines.push("");
  lines.push("Per day (clean held-out quotes). Cells: median |error| pp / median |log ratio| / within 2x / 90% band coverage.");
  lines.push("");
  lines.push("| day | SOL $ | clean tokens scored / clean panel | quotes scored / planned (whole panel) | pathological | gate: learned depth | D_eff drift vs day 1 (median log, median abs) | Jupiter median % | single-pool | token-wide | v3 (all tokens) | gated (v3 if liquid) |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rs) {
    const a = r.metrics.find((g) => g.group === "all")!;
    const d = r.deff.driftVsDay1;
    const h = r.heldOutFilter;
    lines.push(
      `| ${r.date} | ${r.solUsd.toFixed(2)} | ${r.coverage.tokensScored}${h?.rescored ? " ¹" : ""} / ${h ? h.cleanPanelTokens - h.inSampleToday : r.coverage.panelTokens} | ${r.coverage.scoredQuotes} / ${r.coverage.plannedQuotes} | ${r.coverage.pathologicalTokens} | ${r.coverage.gatedLearned} | ${d.tokens ? `${f3(d.medianLogRatio)}, ${f3(d.medianAbsLogRatio)} (${d.tokens} tokens)` : "baseline"} | ${f3(a.medianJupiterPct)} | ${cell(a.models.singlePool)} | ${cell(a.models.tokenWide)} | ${cell(a.models.learnedDepth)} | ${cell(a.models.gated)} |`,
    );
  }
  const withControl = rs.filter((r) => r.metricsInSample?.some((g) => g.group === "all" && g.n > 0));
  if (withControl.length) {
    lines.push("");
    lines.push("In-sample control (panel tokens with a pool in a fit / calibration set; not held-out, shown for transparency).");
    lines.push("");
    lines.push("| day | tokens scored | quotes | Jupiter median % | single-pool | token-wide | v3 (all tokens) | gated (v3 if liquid) |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const r of withControl) {
      const a = r.metricsInSample.find((g) => g.group === "all")!;
      lines.push(`| ${r.date} | ${r.heldOutFilter.inSampleTokensScored} | ${a.n} | ${f3(a.medianJupiterPct)} | ${cell(a.models.singlePool)} | ${cell(a.models.tokenWide)} | ${cell(a.models.learnedDepth)} | ${cell(a.models.gated)} |`);
    }
  }
  if (rs.some((r) => r.heldOutFilter?.rescored)) {
    lines.push("");
    lines.push(`¹ No new quote, no refit: ${rs.filter((r) => r.heldOutFilter?.rescored).map((r) => `${r.date}: ${r.heldOutFilter.rescored}`).join("; ")}.`);
  }
  lines.push("");
  lines.push(`Pooled over ${rs.length} day(s) by group, clean tokens (per-day statistics averaged with quote-count weights; n = quotes over all days).`);
  lines.push("");
  lines.push("| group | n | Jupiter median % | single-pool | token-wide | v3 (all tokens) | gated (v3 if liquid) |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  const pooled = pooledMetrics(rs);
  for (const g of REPORT_GROUPS) {
    const p = pooled.find((x) => x.group === g);
    if (!p) continue;
    lines.push(`| ${g} | ${p.n} | ${f3(p.medianJupiterPct)} | ${cell(p.models.singlePool)} | ${cell(p.models.tokenWide)} | ${cell(p.models.learnedDepth)} | ${cell(p.models.gated)} |`);
  }
  return lines.join("\n");
}

/** Replace the text between the markers (exclusive). Throws when the markers are missing or out of order. */
export function replaceBetweenMarkers(doc: string, body: string): string {
  const i = doc.indexOf(DAILY_MARKERS.start);
  const j = doc.indexOf(DAILY_MARKERS.end);
  if (i < 0 || j < 0 || j < i) throw new Error("daily-benchmark markers missing or out of order");
  return `${doc.slice(0, i + DAILY_MARKERS.start.length)}\n${body.trim()}\n${doc.slice(j)}`;
}
