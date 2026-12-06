"use client";
import { useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Panel } from "@/components/Attribution";
import ReceiptButton from "@/components/ReceiptButton";
import type { AutopsyResult } from "@/lib/server/autopsy";

const usd = (x: number, d = 2) => `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d })}`;
const pct = (x: number | null, d = 1) => (x == null ? "n/a" : `${x.toFixed(d)}%`);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded border border-zinc-800 p-3">
      <div className="text-xs uppercase text-zinc-500">{label}</div>
      <div className="mt-1 font-mono text-lg">{value}</div>
      {sub && <div className="mt-1 text-xs text-zinc-500">{sub}</div>}
    </div>
  );
}

export default function Page() {
  const { publicKey } = useWallet();
  const [v, setV] = useState("");
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [r, setR] = useState<AutopsyResult | null>(null);

  async function run(addr: string) {
    setBusy(true);
    setErr(null);
    setR(null);
    try {
      const res = await fetch(`/api/autopsy?wallet=${encodeURIComponent(addr.trim())}&days=${days}`);
      const j = await res.json();
      if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
      setR(j);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const s = r?.summary;
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Wallet Autopsy</h1>
      <p className="max-w-3xl text-sm text-zinc-400">
        What did a wallet&apos;s recent Solana swaps cost versus the market, and how much of its capital went into pools that later died? Live CoinGecko onchain data; a request takes 10 to 25 seconds.
      </p>
      <Panel title="Input">
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-72 flex-1">Wallet address<input value={v} onChange={(e) => setV(e.target.value)} placeholder="Solana address" /></label>
          <label>Days (max 30)<input type="number" min={1} max={30} value={days} onChange={(e) => setDays(Number(e.target.value) || 30)} className="w-24" /></label>
          <button className="btn" disabled={!v.trim() || busy} onClick={() => run(v)}>{busy ? "Analyzing…" : "Run"}</button>
          <button
            className="btn-alt"
            disabled={!publicKey || busy}
            title={publicKey ? "" : "Connect a wallet in the header first"}
            onClick={() => {
              const a = publicKey!.toBase58();
              setV(a);
              run(a);
            }}
          >
            Use connected wallet
          </button>
        </div>
        {err && <p className="mt-3 text-sm text-red-400">{err}</p>}
      </Panel>

      {r && s && (
        <>
          <Panel title="Summary">
            <p className="mb-3 text-sm text-amber-300">{r.coverage.note}</p>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="Swaps fetched / analyzed" value={`${r.coverage.fetched} / ${s.swapsAnalyzed}`} sub={`${r.coverage.poolsEvaluated} of ${r.coverage.poolsTotal} pools death-checked`} />
              <Stat label="Analyzed volume" value={usd(s.volumeUsd, 0)} />
              <Stat label="Net cost vs market" value={usd(s.totalCostUsd)} sub={`${s.costBps.toFixed(0)} bps; median ${pct(s.medianCostPct, 2)} per trade`} />
              <Stat label="Adverse / favorable" value={`${usd(s.adverseCostUsd)} / ${usd(s.favorableUsd)}`} sub="trades that cost vs beat the reference" />
              <Stat label="Capital bought" value={usd(s.capitalBoughtUsd, 0)} />
              <Stat label="Into pools that died" value={pct(s.pctCapitalIntoDeadPools)} sub={usd(s.capitalIntoDeadPoolsUsd, 0)} />
              <Stat label="Open position value" value={usd(s.openValueUsd, 0)} sub="window flows, dead pools at 0" />
              <Stat label="Open-weighted p7d" value={pct(s.openWeightedP7d == null ? null : s.openWeightedP7d * 100)} sub="model death prob., 7 days" />
            </div>
            <div className="mt-3">
              <ReceiptButton
                build={() => ({
                  kind: "autopsy",
                  params: { wallet: r.wallet, days: r.days, asOf: r.asOf },
                  dataVersion: `coingecko-live@${r.asOf}`,
                  modelVersion: r.modelVersion,
                  result: { summary: { ...s, worst: s.worst.map((w) => ({ tx: w.txHash, costUsd: w.costUsd, usd: w.usd })) }, coverage: r.coverage },
                })}
              />
            </div>
          </Panel>

          <Panel title="Worst trades vs market">
            {s.worst.length === 0 ? (
              <p className="text-sm text-zinc-400">No priced trades.</p>
            ) : (
              <table className="w-full text-left font-mono text-xs">
                <thead className="text-zinc-500"><tr><th>Time (UTC)</th><th>Side</th><th>Token</th><th>Size</th><th>Exec</th><th>Market</th><th>Cost</th></tr></thead>
                <tbody>
                  {s.worst.map((w) => (
                    <tr key={w.txHash} className="border-t border-zinc-800">
                      <td>{new Date(w.t * 1000).toISOString().slice(0, 16).replace("T", " ")}</td>
                      <td>{w.side}</td>
                      <td>{r.tokens.find((t) => t.token === w.token)?.symbol ?? short(w.token)}</td>
                      <td>{usd(w.usd)}</td>
                      <td>{w.execPriceUsd.toPrecision(4)}</td>
                      <td>{w.refPriceUsd.toPrecision(4)}</td>
                      <td className={w.costUsd > 0 ? "text-red-400" : ""}>{usd(w.costUsd)} ({w.costPct.toFixed(2)}%)</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>

          <Panel title="Per-token exposure">
            <div className="overflow-x-auto">
              <table className="w-full text-left font-mono text-xs">
                <thead className="text-zinc-500"><tr><th>Token</th><th>DEX</th><th>Buys / sells</th><th>Bought</th><th>Sold</th><th>Cost (priced)</th><th>Pool status</th><th>p7d</th><th>p30d</th><th>Open</th></tr></thead>
                <tbody>
                  {r.tokens.slice(0, 40).map((t) => (
                    <tr key={`${t.pool}${t.token}`} className="border-t border-zinc-800">
                      <td title={t.token}>{t.symbol}</td>
                      <td>{t.dex}</td>
                      <td>{t.buys} / {t.sells}</td>
                      <td>{usd(t.boughtUsd, 0)}</td>
                      <td>{usd(t.soldUsd, 0)}</td>
                      <td>{t.costUsd ? usd(t.costUsd) : "-"}</td>
                      <td className={t.died ? "text-red-400" : ""}>{t.died == null ? "not checked" : t.died ? `dead (${t.deathCause})` : "alive"}</td>
                      <td>{t.p7d == null ? "-" : pct(t.p7d * 100)}</td>
                      <td>{t.p30d == null ? "-" : pct(t.p30d * 100)}</td>
                      <td>{t.openValueUsd > 0.5 ? usd(t.openValueUsd, 0) : "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="Method and caveats">
            <ul className="list-disc space-y-1 pl-5 text-xs text-zinc-400">
              {r.caveats.map((c) => <li key={c}>{c}</li>)}
            </ul>
            <p className="mt-2 text-xs text-zinc-500">Source: {r.source}. Model {r.modelVersion}.</p>
          </Panel>
        </>
      )}
    </div>
  );
}
