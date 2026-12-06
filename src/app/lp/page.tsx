"use client";
import { useState } from "react";
import Link from "next/link";
import { Panel } from "@/components/Attribution";
import ReceiptButton from "@/components/ReceiptButton";
import type { LpResponse } from "@/lib/server/lp";

const usd = (x: number, d = 0) => `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d })}`;
const cls = (x: number) => (x < 0 ? "text-red-400" : "text-emerald-400");

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded border border-zinc-800 p-3">
      <div className="text-xs uppercase text-zinc-500">{label}</div>
      <div className={`mt-1 font-mono text-lg ${tone ?? ""}`}>{value}</div>
      {sub && <div className="mt-1 text-xs text-zinc-500">{sub}</div>}
    </div>
  );
}

/** Volatile side of a pool name like "JUP / SOL" for the hedge link (first non-SOL/stable symbol, else the first). */
function hedgeToken(name: string): string {
  const parts = name.split("/").map((s) => s.trim().toUpperCase());
  return parts.find((s) => !["SOL", "WSOL", "USDC", "USDT"].includes(s)) ?? parts[0] ?? "SOL";
}

export default function Page() {
  const [pool, setPool] = useState("");
  const [position, setPosition] = useState(1000);
  const [days, setDays] = useState(30);
  const [recovery, setRecovery] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [r, setR] = useState<LpResponse | null>(null);

  async function run() {
    setBusy(true);
    setErr(null);
    setR(null);
    try {
      const q = new URLSearchParams({ pool: pool.trim(), positionUsd: String(position), days: String(days), recovery: String(recovery) });
      const res = await fetch(`/api/lp?${q}`);
      const j = await res.json();
      if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
      setR(j);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const h = r?.headline;
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">LP Lab</h1>
      <p className="max-w-3xl text-sm text-zinc-400">
        Is providing liquidity to this Solana pool worth it after impermanent loss and the risk that the pool dies? Live CoinGecko pool data; works for Raydium, Orca and Meteora pools.
      </p>
      <Panel title="Input">
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-72 flex-1">Pool address<input value={pool} onChange={(e) => setPool(e.target.value)} placeholder="Solana pool address" /></label>
          <label>Position (USD)<input type="number" min={1} value={position} onChange={(e) => setPosition(Number(e.target.value) || 1)} className="w-28" /></label>
          <label>Horizon (days)<input type="number" min={1} max={365} value={days} onChange={(e) => setDays(Number(e.target.value) || 30)} className="w-24" /></label>
          <label title="Share of the position recovered if the pool dies">Recovery on death (0-1)<input type="number" min={0} max={1} step={0.05} value={recovery} onChange={(e) => setRecovery(Math.min(1, Math.max(0, Number(e.target.value) || 0)))} className="w-24" /></label>
          <button className="btn" disabled={!pool.trim() || busy} onClick={run}>{busy ? "Computing…" : "Run"}</button>
        </div>
        {err && <p className="mt-3 text-sm text-red-400">{err}</p>}
      </Panel>

      {r && h && (
        <>
          <Panel title={`${r.pool.name} on ${r.pool.dex}`}>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="Pool TVL" value={usd(r.pool.reserveUsd)} sub={`24h volume ${usd(r.pool.volume24hUsd)}`} />
              <Stat label="Fee tier" value={`${r.pool.feePct}%`} sub={r.pool.feeSource === "coingecko" ? "from CoinGecko" : `${r.pool.dex} default (assumed)`} />
              <Stat label="Daily volume used" value={usd(r.volume.usedDailyUsd)} sub={r.volume.basis} />
              <Stat label="Daily volatility" value={`${(r.volatility.dailySigma * 100).toFixed(1)}%`} sub={`${r.volatility.annualizedPct.toFixed(0)}% annualized`} />
              <Stat label="Death p7d / p30d" value={`${(r.death.p7d * 100).toFixed(1)}% / ${(r.death.p30d * 100).toFixed(1)}%`} sub={`${(r.death.atHorizon * 100).toFixed(1)}% over ${h.days}d`} />
            </div>
          </Panel>

          <Panel title={`Expected value of ${usd(r.inputs.positionUsd)} over ${h.days} days`}>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="Expected fees" value={usd(h.feesUsd)} sub={`${h.feeAprPct.toFixed(0)}% APR at current volume`} tone="text-emerald-400" />
              <Stat label="Expected IL" value={usd(h.ilUsd)} sub={`${h.expectedIlPct.toFixed(1)}% if the pool survives`} tone="text-red-400" />
              <Stat label="Expected death loss" value={usd(-h.deathLossUsd)} sub={`${(h.pDeath * 100).toFixed(1)}% x position x (1 - recovery)`} tone="text-red-400" />
              <Stat label="Net EV" value={usd(h.evUsd)} sub={`${h.evPct.toFixed(1)}% of position`} tone={cls(h.evUsd)} />
            </div>
            <p className="mt-3 text-sm text-zinc-300">
              Break-even horizon: {h.breakEvenDays == null ? "never within 365 days" : `${h.breakEvenDays} days`} (fees outgrow expected IL and death loss).
            </p>
            <p className="mt-2 text-sm">
              <Link className="underline text-emerald-400 hover:text-emerald-300" href={`/hedge?token=${encodeURIComponent(hedgeToken(r.pool.name))}&notional=${Math.round(r.inputs.positionUsd / 2)}&days=${r.inputs.days}&lpPositionUsd=${r.inputs.positionUsd}`}>
                Hedge this LP&apos;s price exposure with perps
              </Link>
              <span className="text-xs text-zinc-500"> (about half the position, {usd(r.inputs.positionUsd / 2)}, is long the volatile token)</span>
            </p>
            <div className="mt-3">
              <ReceiptButton
                build={() => ({
                  kind: "riskcard",
                  params: { module: "lp", pool: r.pool.address, positionUsd: r.inputs.positionUsd, days: r.inputs.days, recoveryFrac: r.inputs.recoveryFrac, asOf: r.asOf },
                  dataVersion: `coingecko-live@${r.asOf}`,
                  modelVersion: r.modelVersion,
                  result: { pool: r.pool, death: r.death, volatility: r.volatility, headline: r.headline, horizons: r.horizons },
                })}
              />
            </div>
          </Panel>

          <Panel title="Sensitivity: net EV (USD) by horizon and price ratio">
            <p className="mb-2 text-xs text-zinc-500">Columns: final price ratio of the pair if the pool survives (IL fixed at that ratio). First block uses expected IL from volatility.</p>
            <div className="overflow-x-auto">
              <table className="w-full text-left font-mono text-xs">
                <thead className="text-zinc-500">
                  <tr><th>Horizon</th><th>p(death)</th><th>E[IL] (vol)</th><th>EV (vol)</th>{r.sensitivity.ratios.map((x) => <th key={x}>r = {x}</th>)}</tr>
                </thead>
                <tbody>
                  {r.horizons.map((hz, i) => (
                    <tr key={hz.days} className="border-t border-zinc-800">
                      <td>{hz.days}d</td>
                      <td>{(hz.pDeath * 100).toFixed(1)}%</td>
                      <td>{hz.expectedIlPct.toFixed(1)}%</td>
                      <td className={cls(hz.scenario.evUsd)}>{usd(hz.scenario.evUsd)}</td>
                      {r.sensitivity.evUsd[i].map((v, j) => <td key={j} className={cls(v)}>{usd(v)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="Caveats and assumptions">
            <ul className="list-disc space-y-1 pl-5 text-xs text-amber-300/90">
              {r.caveats.map((c) => <li key={c}>{c}</li>)}
            </ul>
            <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-zinc-400">
              {r.assumptions.map((c) => <li key={c}>{c}</li>)}
            </ul>
            <p className="mt-2 text-xs text-zinc-500">Model {r.modelVersion}.</p>
          </Panel>
        </>
      )}
    </div>
  );
}
