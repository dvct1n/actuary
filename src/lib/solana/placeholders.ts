// PLACEHOLDER generators. Every output is labelled placeholder:true by the API routes.
// Replace with thin adapters over "@/lib/core" and "@/lib/coingecko" (see README of the UI report):
//   riskcard: coingecko.fetchPool(pool) -> core.buildRiskCard(pool, sizeUsd)
//   survival: core.kaplanMeier(core.loadGraveyard()) -> SurvivalPoint[]
//   backtest: core.runBacktest(params, core.loadGraveyard())
import type { BacktestResult, BacktestSummary, RiskCard, SurvivalPoint } from "@/lib/types";

function seed(s: string): () => number {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

export function placeholderSurvival(): SurvivalPoint[] {
  const pts: SurvivalPoint[] = [];
  let s = 1;
  let atRisk = 1000;
  for (let t = 0; t <= 90; t += 3) {
    const events = Math.round(atRisk * 0.02 * Math.exp(-t / 60));
    s *= 1 - events / atRisk;
    pts.push({ t, s, atRisk, events });
    atRisk -= events + 8;
  }
  return pts;
}

export function placeholderRiskCard(pool: string, sizeUsd: number): RiskCard {
  const r = seed(pool);
  const p1d = 0.002 + r() * 0.03;
  const p7d = Math.min(0.9, p1d * (3 + r() * 3));
  const p30d = Math.min(0.97, p7d * (2 + r() * 2));
  const reserveUsd = 20000 + r() * 2_000_000;
  const priceImpactPct = (sizeUsd / reserveUsd) * 100 * 2;
  return {
    pool: { address: pool, name: "PLACEHOLDER / SOL", dex: "n/a", reserveUsd },
    features: {
      ageDays: Math.round(r() * 200), logLiquidityUsd: Math.log(reserveUsd), logVolume24hUsd: Math.log(reserveUsd * 0.4),
      volToLiq: 0.4, top10HolderPct: 50, mintRenounced: 1, freezeRenounced: 1, ret7d: 0, vol7d: 0.1,
    },
    death: { p1d, p7d, p30d },
    slippagePct: priceImpactPct * 0.8,
    priceImpactPct,
    feePct: 0.25,
    maxSizeUsd: Math.round(reserveUsd * 0.01 * (1 - p30d)),
    verdict: p30d > 0.5 ? "block" : p30d > 0.2 ? "caution" : "ok",
    dataVersion: "placeholder",
    modelVersion: "placeholder",
  };
}

function curve(r: () => number, drift: number, vol: number, n = 120): BacktestSummary["equity"] {
  const t0 = Math.floor(Date.now() / 1000) - n * 86400;
  let v = 1;
  return Array.from({ length: n }, (_, i) => {
    v *= 1 + drift + (r() - 0.5) * vol;
    return { t: t0 + i * 86400, v };
  });
}

function summarize(eq: BacktestSummary["equity"], dead: number): BacktestSummary {
  let peak = 0, mdd = 0;
  for (const p of eq) { peak = Math.max(peak, p.v); mdd = Math.max(mdd, (peak - p.v) / peak); }
  return {
    trades: 0, totalReturnPct: (eq[eq.length - 1].v - 1) * 100, maxDrawdownPct: mdd * 100,
    cvar95Pct: 0, winRatePct: 0, deadTradesPct: dead, equity: eq,
  };
}

export function placeholderBacktest(params: Record<string, number | string | boolean>): BacktestResult {
  const r = seed(JSON.stringify(params));
  return {
    params,
    naive: summarize(curve(r, 0.004, 0.04), 0),
    honest: summarize(curve(r, -0.0005, 0.06), 0),
    dataVersion: "placeholder",
  };
}
