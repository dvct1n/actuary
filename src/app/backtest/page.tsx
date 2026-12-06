"use client";
import { useState } from "react";
import type { BacktestResult, BacktestSummary } from "@/lib/types";
import { Panel } from "@/components/Attribution";
import { EquityChart } from "@/components/Charts";

const DEFAULTS = { minReserveUsd: 50000, entryAgeDays: 7, holdDays: 14, tpPct: 50, slPct: 20, survivalFilter: false, survivalThreshold: 0.8 };
const list = (s: string) => s.split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n));

async function run(params: Record<string, number | boolean>) {
  const r = await fetch("/api/backtest", { method: "POST", body: JSON.stringify(params) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as { placeholder?: boolean; result: BacktestResult };
}

function Col({ title, s }: { title: string; s: BacktestSummary }) {
  const rows: [string, string][] = [
    ["Total return", `${s.totalReturnPct.toFixed(1)}%`],
    ["Max drawdown", `${s.maxDrawdownPct.toFixed(1)}%`],
    ["CVaR 95", `${s.cvar95Pct.toFixed(1)}%`],
    ["Win rate", `${s.winRatePct.toFixed(1)}%`],
    ["% trades in dead pools", `${s.deadTradesPct.toFixed(1)}%`],
    ["Trades", String(s.trades)],
  ];
  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold">{title}</h3>
      <table className="w-full text-sm"><tbody>
        {rows.map(([k, v]) => (<tr key={k} className="border-t border-zinc-800"><td className="py-1 text-zinc-400">{k}</td><td className="py-1 text-right font-mono">{v}</td></tr>))}
      </tbody></table>
    </div>
  );
}

export default function BacktestPage() {
  const [p, setP] = useState(DEFAULTS);
  const [sweep, setSweep] = useState({ tp: "30,50,100", sl: "10,20,30", hold: "7,14" });
  const [res, setRes] = useState<{ placeholder?: boolean; result: BacktestResult } | null>(null);
  const [grid, setGrid] = useState<{ k: string; naive: number; honest: number }[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const num = (k: keyof typeof DEFAULTS) => (
    <input type="number" value={Number(p[k])} onChange={(e) => setP({ ...p, [k]: Number(e.target.value) })} />
  );

  async function go() {
    setBusy(true); setErr(null);
    try { setRes(await run({ ...p, tpPct: p.tpPct })); } catch (e) { setErr(String(e)); }
    setBusy(false);
  }
  async function goSweep() {
    setBusy(true); setErr(null);
    try {
      const combos = list(sweep.tp).flatMap((tp) => list(sweep.sl).flatMap((sl) => list(sweep.hold).map((h) => ({ tp, sl, h })))).slice(0, 30);
      const out = [];
      for (const c of combos) {
        const r = await run({ ...p, tpPct: c.tp, slPct: c.sl, holdDays: c.h });
        out.push({ k: `TP ${c.tp}% / SL ${c.sl}% / hold ${c.h}d`, naive: r.result.naive.totalReturnPct, honest: r.result.honest.totalReturnPct });
      }
      setGrid(out);
      setRes(await run(p));
    } catch (e) { setErr(String(e)); }
    setBusy(false);
  }
  const ph = res?.placeholder ?? true;

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Graveyard Backtester</h1>
      <Panel title="Strategy parameters" badge={false}>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <label>Min reserve (USD){num("minReserveUsd")}</label>
          <label>Entry age (days){num("entryAgeDays")}</label>
          <label>Hold (days){num("holdDays")}</label>
          <label>Take profit (%){num("tpPct")}</label>
          <label>Stop loss (%){num("slPct")}</label>
          <label className="flex items-end gap-2 pb-1"><input type="checkbox" className="!w-auto" checked={p.survivalFilter} onChange={(e) => setP({ ...p, survivalFilter: e.target.checked })} />Survival filter</label>
          <label>Min 30d survival{num("survivalThreshold")}</label>
        </div>
        <h3 className="mt-4 text-xs uppercase text-zinc-500">Parameter sweep (comma-separated)</h3>
        <div className="mt-1 grid grid-cols-3 gap-3">
          <label>TP %<input value={sweep.tp} onChange={(e) => setSweep({ ...sweep, tp: e.target.value })} /></label>
          <label>SL %<input value={sweep.sl} onChange={(e) => setSweep({ ...sweep, sl: e.target.value })} /></label>
          <label>Hold days<input value={sweep.hold} onChange={(e) => setSweep({ ...sweep, hold: e.target.value })} /></label>
        </div>
        <div className="mt-4 flex gap-3">
          <button className="btn" disabled={busy} onClick={go}>Run backtest</button>
          <button className="btn-alt" disabled={busy} onClick={goSweep}>Run sweep</button>
        </div>
        {err && <p className="mt-2 text-sm text-red-400">{err}</p>}
      </Panel>

      {res && (
        <Panel title="Naive vs Honest" badge={ph}>
          <div className="grid gap-6 md:grid-cols-2">
            <Col title="Naive (survivors only)" s={res.result.naive} />
            <Col title="Honest (with graveyard + costs)" s={res.result.honest} />
          </div>
          <div className="mt-4">
            <EquityChart series={[
              { name: "Naive", color: "#fbbf24", data: res.result.naive.equity },
              { name: "Honest", color: "#34d399", data: res.result.honest.equity },
            ]} />
          </div>
          <p className="mt-2 font-mono text-xs text-zinc-500">data version: {res.result.dataVersion}</p>
        </Panel>
      )}
      {grid && (
        <Panel title="Sweep results (total return %)" badge={ph}>
          <table className="w-full text-sm">
            <thead><tr className="text-left text-zinc-500"><th>Params</th><th className="text-right">Naive</th><th className="text-right">Honest</th></tr></thead>
            <tbody>{grid.map((g) => (
              <tr key={g.k} className="border-t border-zinc-800"><td className="py-1 font-mono">{g.k}</td><td className="text-right font-mono">{g.naive.toFixed(1)}</td><td className="text-right font-mono">{g.honest.toFixed(1)}</td></tr>
            ))}</tbody>
          </table>
        </Panel>
      )}
    </div>
  );
}
