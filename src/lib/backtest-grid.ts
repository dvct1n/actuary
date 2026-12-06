// Parameter grid of the precomputed backtester (data/precomputed/backtest-grid.json.gz).
// Shared by scripts/precompute.ts (writes it), the API (snaps requests to it) and the UI (offers only these values).
// No server-only imports: the backtest page imports it too.

export interface GridExit {
  id: string;
  label: string;
  /** 0 = off (same convention as the API's tpPct / slPct). */
  tpPct: number;
  slPct: number;
}

export const BACKTEST_GRID = {
  entryAgeDays: [1, 2, 3, 7],
  minVolume24hUsd: [5_000, 20_000, 50_000, 100_000],
  holdDays: [3, 7, 14, 30],
  exits: [
    { id: "none", label: "No TP / SL (time exit)", tpPct: 0, slPct: 0 },
    { id: "tp100_sl50", label: "TP 100% / SL 50%", tpPct: 100, slPct: 50 },
    { id: "tp50_sl20", label: "TP 50% / SL 20%", tpPct: 50, slPct: 20 },
  ] as GridExit[],
  /** Minimum 7-day survival probability when the survival filter is on. */
  survivalThreshold: [0.9, 0.95],
} as const;

/** Max points per equity curve in the precomputed file. */
export const PRECOMPUTED_EQUITY_POINTS = 150;

export const PRECOMPUTED_NOTE =
  "Precomputed grid; run locally with your own CoinGecko key for arbitrary parameters.";

/** Grid point key. window "full" = whole timeline; "test" = out-of-time window after the model split. */
export function gridKey(p: { entryAgeDays: number; minVolume24hUsd: number; holdDays: number; exit: string; window: "full" | "test"; filter: "off" | number }): string {
  return `a${p.entryAgeDays}|v${p.minVolume24hUsd}|h${p.holdDays}|${p.exit}|${p.window}|${p.filter === "off" ? "off" : `s${p.filter}`}`;
}

/** Nearest grid value (ties go to the smaller value). */
export function nearest(values: readonly number[], x: number): number {
  let best = values[0];
  for (const v of values) if (Math.abs(v - x) < Math.abs(best - x)) best = v;
  return best;
}

/** Nearest exit rule by (tp, sl) distance, with 0 meaning off. */
export function nearestExit(tpPct: number, slPct: number): GridExit {
  const tp = tpPct > 0 ? tpPct : 0;
  const sl = slPct > 0 ? slPct : 0;
  let best = BACKTEST_GRID.exits[0];
  let bd = Infinity;
  for (const e of BACKTEST_GRID.exits) {
    const d = (e.tpPct - tp) ** 2 + (e.slPct - sl) ** 2;
    if (d < bd) {
      bd = d;
      best = e;
    }
  }
  return best;
}

/** Evenly spaced subsample that keeps the first and last point. */
export function downsample<T>(xs: T[], max = PRECOMPUTED_EQUITY_POINTS): T[] {
  if (xs.length <= max) return xs;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(xs[Math.round((i * (xs.length - 1)) / (max - 1))]);
  return out;
}

/** Exit-rule label for a result's params (takeProfitPct / stopLossPct absent or <= 0 = off). */
export function exitRuleLabel(params: Record<string, unknown>): string {
  const on = (x: unknown): x is number => typeof x === "number" && x > 0;
  const tp = params.takeProfitPct;
  const sl = params.stopLossPct;
  if (!on(tp) && !on(sl)) return "No TP/SL";
  return `${on(tp) ? `TP ${tp}%` : "no TP"} / ${on(sl) ? `SL ${sl}%` : "no SL"}`;
}
