"use client";
import { useState } from "react";
import type { BacktestResult, BacktestSummary } from "@/lib/types";
import { Panel } from "@/components/Attribution";
import { EquityChart } from "@/components/Charts";
import ReceiptButton from "@/components/ReceiptButton";

// Defaults = the representative setting of scripts/graveyard-story.ts (data/models/story-latest.json).
const DEFAULTS = { minVolume24hUsd: 50000, entryAgeDays: 2, holdDays: 30, tpPct: 0, slPct: 0, survivalFilter: false, survivalThreshold: 0.9 };
const list = (s: string) => s.split(",").map((x) => Number(x.trim())).filter((n) => Number.isFinite(n));

interface TradeRow { name: string; entryT: number; exitT: number; returnPct: number; exitReason: string; poolDied: boolean; poolDeadByEnd?: boolean }
interface RunResp {
  result: BacktestResult;
  baseline?: BacktestResult;
  trades: { naive: { total: number; shown: TradeRow[] }; honest: { total: number; shown: TradeRow[] } };
  dataVersion: string;
  modelVersion: string | null;
  split: { splitT: number; modelVersion: string; trainedOn: number } | null;
  elapsedMs: number;
}
interface SweepResp { results: BacktestResult[]; dataVersion: string; modelVersion: string | null }

async function post<T>(body: unknown): Promise<T> {
  const r = await fetch("/api/backtest", { method: "POST", body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j as T;
}
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const summary = ({ equity: _e, ...rest }: BacktestSummary) => { void _e; return rest; };

function Col({ title, s }: { title: string; s: BacktestSummary }) {
  const rows: [string, string][] = [
    ["Total return", `${s.totalReturnPct.toFixed(1)}%`],
    ["Max drawdown", `${s.maxDrawdownPct.toFixed(1)}%`],
    ["CVaR 95", `${s.cvar95Pct.toFixed(1)}%`],
    ["Win rate", `${s.winRatePct.toFixed(1)}%`],
    ["Trades in pools dead by end of data", `${(s.graveyardTradesPct ?? 0).toFixed(1)}%`],
    ["Trades where the pool died before exit", `${s.deadTradesPct.toFixed(1)}%`],
    ["Average trade", `${(s.avgTradeReturnPct ?? 0).toFixed(1)}%`],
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
  const [res, setRes] = useState<RunResp | null>(null);
  const [grid, setGrid] = useState<SweepResp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const num = (k: keyof typeof DEFAULTS) => (
    <input type="number" value={Number(p[k])} onChange={(e) => setP({ ...p, [k]: Number(e.target.value) })} />
  );

  async function go() {
    setBusy(true); setErr(null);
    try { setRes(await post<RunResp>(p)); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setBusy(false);
  }
  async function goSweep() {
    setBusy(true); setErr(null);
    try {
      setGrid(await post<SweepResp>({ ...p, sweep: { tpPct: list(sweep.tp), slPct: list(sweep.sl), holdDays: list(sweep.hold) } }));
      setRes(await post<RunResp>(p));
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setBusy(false);
  }

  const receipt = () => ({
    kind: "backtest" as const,
    params: res!.result.params,
    dataVersion: res!.dataVersion,
    modelVersion: res!.modelVersion ?? "none (no survival filter)",
    result: { naive: summary(res!.result.naive), honest: summary(res!.result.honest), baseline: res!.baseline && { naive: summary(res!.baseline.naive), honest: summary(res!.baseline.honest) } },
  });
  const sweepReceipt = () => ({
    kind: "backtest" as const,
    params: { ui: p, sweep },
    dataVersion: grid!.dataVersion,
    modelVersion: grid!.modelVersion ?? "none (no survival filter)",
    result: grid!.results.map((r) => ({ params: r.params, naive: summary(r.naive), honest: summary(r.honest) })),
  });

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Graveyard Backtester</h1>
      <Panel title="Strategy parameters">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <label>Min 24h volume at entry (USD){num("minVolume24hUsd")}</label>
          <label>Entry age (days){num("entryAgeDays")}</label>
          <label>Hold (days){num("holdDays")}</label>
          <label>Take profit (%, 0 = off){num("tpPct")}</label>
          <label>Stop loss (%, 0 = off){num("slPct")}</label>
          <label className="flex items-end gap-2 pb-1"><input type="checkbox" className="!w-auto" checked={p.survivalFilter} onChange={(e) => setP({ ...p, survivalFilter: e.target.checked })} />Survival filter</label>
          <label>Min 7d survival (0-1){num("survivalThreshold")}</label>
        </div>
        <p className="mt-2 text-xs text-zinc-500">
          Each trade uses 10% of current equity; honest mode pays the pool fee and constant-product price impact on entry and exit.
          With the survival filter on, the model is trained only on the first 70% of the data timeline and trades start after that
          split (no lookahead), so results cover a shorter window. A same-window unfiltered baseline is shown for comparison.
          Fewer trades also means fewer costs: compare against a random filter of the same size before crediting the model
          (scripts/graveyard-story.ts does).
        </p>
        <h3 className="mt-4 text-xs uppercase text-zinc-500">Parameter sweep (comma-separated, max 36 combinations)</h3>
        <div className="mt-1 grid grid-cols-3 gap-3">
          <label>TP %<input value={sweep.tp} onChange={(e) => setSweep({ ...sweep, tp: e.target.value })} /></label>
          <label>SL %<input value={sweep.sl} onChange={(e) => setSweep({ ...sweep, sl: e.target.value })} /></label>
          <label>Hold days<input value={sweep.hold} onChange={(e) => setSweep({ ...sweep, hold: e.target.value })} /></label>
        </div>
        <div className="mt-4 flex gap-3">
          <button className="btn" disabled={busy} onClick={go}>Run backtest</button>
          <button className="btn-alt" disabled={busy} onClick={goSweep}>Run sweep</button>
        </div>
        {busy && <p className="mt-2 text-sm text-zinc-400">Running…</p>}
        {err && <p className="mt-2 text-sm text-red-400">{err}</p>}
      </Panel>

      {res && (
        <Panel title="Naive vs Honest">
          <div className="grid gap-6 md:grid-cols-2">
            <Col title="Naive (survivors only, no costs)" s={res.result.naive} />
            <Col title="Honest (with graveyard + costs)" s={res.result.honest} />
          </div>
          <div className="mt-4">
            <EquityChart series={[
              { name: "Naive", color: "#fbbf24", data: res.result.naive.equity.map((e) => ({ t: e.t, v: e.v / 10_000 })) },
              { name: "Honest", color: "#34d399", data: res.result.honest.equity.map((e) => ({ t: e.t, v: e.v / 10_000 })) },
            ]} />
          </div>
          {res.baseline && (
            <p className="mt-2 text-xs text-zinc-400">
              Same window without the survival filter: honest {res.baseline.honest.totalReturnPct.toFixed(1)}% over {res.baseline.honest.trades} trades,
              {" "}{(res.baseline.honest.graveyardTradesPct ?? 0).toFixed(1)}% in pools dead by end of data. With the filter: honest {res.result.honest.totalReturnPct.toFixed(1)}% over {res.result.honest.trades} trades.
            </p>
          )}
          {res.split && <p className="mt-1 text-xs text-zinc-500">Model trained on data up to {day(res.split.splitT)} ({res.split.trainedOn} observations); trades start after it.</p>}
          <p className="mt-2 font-mono text-xs text-zinc-500">
            data version: {res.dataVersion}{res.modelVersion ? ` · model: ${res.modelVersion}` : ""} · {res.elapsedMs} ms
          </p>
          <div className="mt-3"><ReceiptButton build={receipt} /></div>
        </Panel>
      )}
      {res && res.trades.honest.shown.length > 0 && (
        <Panel title={`Honest trades (${res.trades.honest.shown.length} of ${res.trades.honest.total} shown)`}>
          <div className="max-h-72 overflow-auto">
            <table className="w-full text-xs">
              <thead><tr className="text-left text-zinc-500"><th>Pool</th><th>Entry</th><th>Exit</th><th>Reason</th><th>Died in trade</th><th>Dead by end</th><th className="text-right">Return %</th></tr></thead>
              <tbody>{[...res.trades.honest.shown].sort((a, b) => a.returnPct - b.returnPct).map((t, i) => (
                <tr key={i} className="border-t border-zinc-800 font-mono"><td>{t.name}</td><td>{day(t.entryT)}</td><td>{day(t.exitT)}</td><td>{t.exitReason}</td><td>{t.poolDied ? "yes" : ""}</td><td>{t.poolDeadByEnd ? "yes" : ""}</td><td className="text-right">{t.returnPct.toFixed(1)}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </Panel>
      )}
      {grid && (
        <Panel title="Sweep results (total return %)">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-zinc-500"><th>Params</th><th className="text-right">Naive</th><th className="text-right">Honest</th><th className="text-right">Trades</th></tr></thead>
            <tbody>{grid.results.map((g, i) => (
              <tr key={i} className="border-t border-zinc-800"><td className="py-1 font-mono">TP {String(g.params.takeProfitPct ?? "off")}% / SL {String(g.params.stopLossPct ?? "off")}% / hold {String(g.params.holdDays)}d</td><td className="text-right font-mono">{g.naive.totalReturnPct.toFixed(1)}</td><td className="text-right font-mono">{g.honest.totalReturnPct.toFixed(1)}</td><td className="text-right font-mono">{g.honest.trades}</td></tr>
            ))}</tbody>
          </table>
          <div className="mt-3"><ReceiptButton build={sweepReceipt} label="Write sweep receipt" /></div>
        </Panel>
      )}
    </div>
  );
}
