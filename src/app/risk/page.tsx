"use client";
import { useEffect, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { Connection, PublicKey, clusterApiUrl } from "@solana/web3.js";
import type { RiskCard } from "@/lib/types";
import { Panel } from "@/components/Attribution";
import RiskCardView from "@/components/RiskCardView";
import { CLUSTER, MAINNET_SWAP_ENABLED } from "@/lib/solana/config";
import { executeMainnetSwap, getQuote, getSolUsd, type JupQuote } from "@/lib/solana/jupiter";

interface PaperTrade { at: string; mint: string; solIn: number; outAmount: string; verdict: string; override: boolean }
const KEY = "actuary:paper-trades";

export default function RiskPage() {
  const { publicKey, sendTransaction } = useWallet();
  const { connection } = useConnection();
  const [input, setInput] = useState("");
  const [size, setSize] = useState("1");
  const [unit, setUnit] = useState<"SOL" | "USD">("SOL");
  const [card, setCard] = useState<{ card: RiskCard; placeholder?: boolean } | null>(null);
  const [quote, setQuote] = useState<JupQuote | null>(null);
  const [solUsd, setSolUsd] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [override, setOverride] = useState(false);
  const [mode, setMode] = useState<"paper" | "real">("paper");
  const [trades, setTrades] = useState<PaperTrade[]>([]);
  useEffect(() => { try { setTrades(JSON.parse(localStorage.getItem(KEY) ?? "[]")); } catch {} }, []);

  async function analyze() {
    setMsg(null); setCard(null); setQuote(null); setOverride(false);
    try {
      const mint = new PublicKey(input.trim()).toBase58();
      const sol = await getSolUsd().catch(() => null);
      setSolUsd(sol);
      const n = Number(size);
      if (!(n > 0)) throw new Error("size must be > 0");
      const sizeSol = unit === "SOL" ? n : sol ? n / sol : NaN;
      if (!Number.isFinite(sizeSol)) throw new Error("SOL/USD price unavailable; enter size in SOL");
      const sizeUsd = unit === "USD" ? n : sol ? n * sol : 0;
      const r = await fetch(`/api/riskcard?pool=${mint}&sizeUsd=${sizeUsd || 1}`);
      if (!r.ok) throw new Error(`riskcard HTTP ${r.status}`);
      setCard(await r.json());
      try { setQuote(await getQuote(mint, sizeSol * 1e9)); } catch (e) { setMsg(`Jupiter quote unavailable: ${e instanceof Error ? e.message : e}`); }
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
  }

  const verdict = card?.card.verdict;
  const blocked = verdict === "block" && !override;
  const sizeSol = unit === "SOL" ? Number(size) : solUsd ? Number(size) / solUsd : 0;

  function paper() {
    if (!card || blocked) return;
    const t: PaperTrade = { at: new Date().toISOString(), mint: input.trim(), solIn: sizeSol, outAmount: quote?.outAmount ?? "n/a", verdict: card.card.verdict, override };
    const next = [t, ...trades].slice(0, 50);
    setTrades(next); localStorage.setItem(KEY, JSON.stringify(next));
    setMsg("Paper trade recorded locally. No transaction was sent.");
  }
  async function real() {
    if (!quote || !publicKey || blocked) return;
    try {
      const main = new Connection(clusterApiUrl("mainnet-beta"));
      const sig = await executeMainnetSwap(quote, publicKey.toBase58(), main, (tx, c) => sendTransaction(tx, c));
      setMsg(`Swap sent: ${sig}`);
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
  }
  void connection;

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Risk Card</h1>
      <Panel title="Input">
        <div className="grid gap-3 md:grid-cols-[1fr_120px_90px_auto]">
          <label>Token mint or pool address<input value={input} onChange={(e) => setInput(e.target.value)} placeholder="base58 address" /></label>
          <label>Trade size<input type="number" value={size} onChange={(e) => setSize(e.target.value)} /></label>
          <label>Unit<select value={unit} onChange={(e) => setUnit(e.target.value as "SOL" | "USD")}><option>SOL</option><option>USD</option></select></label>
          <div className="flex items-end"><button className="btn" onClick={analyze} disabled={!input}>Analyze</button></div>
        </div>
        <p className="mt-2 text-xs text-zinc-500">Pool-address to mint resolution will use CoinGecko once wired; for now the address is treated as the output token mint for the Jupiter quote.</p>
        {msg && <p className="mt-2 text-sm text-amber-400">{msg}</p>}
      </Panel>

      {card && (
        <Panel title="Risk card" badge={card.placeholder}>
          <RiskCardView card={card.card} />
          {quote && (
            <div className="mt-4 rounded border border-zinc-800 p-3 font-mono text-xs text-zinc-300">
              Jupiter quote (live, browser-fetched): in {quote.inAmount} lamports, out {quote.outAmount} raw units, impact {quote.priceImpactPct}%
            </div>
          )}
        </Panel>
      )}

      {card && (
        <Panel title="Swap">
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-2"><input type="radio" className="!w-auto" checked={mode === "paper"} onChange={() => setMode("paper")} />Paper trade (default)</label>
            <label className="flex items-center gap-2"><input type="radio" className="!w-auto" checked={mode === "real"} onChange={() => setMode("real")} />Real swap</label>
          </div>
          {verdict === "block" && (
            <label className="mt-3 flex items-center gap-2 text-red-400"><input type="checkbox" className="!w-auto" checked={override} onChange={(e) => setOverride(e.target.checked)} />Verdict is BLOCK. I explicitly override and accept the death risk.</label>
          )}
          {mode === "paper" ? (
            <button className="btn mt-3" disabled={blocked} onClick={paper}>Record paper trade</button>
          ) : (
            <div className="mt-3">
              <button className="btn" disabled={blocked || !MAINNET_SWAP_ENABLED || CLUSTER !== "mainnet-beta" || !publicKey || !quote} onClick={real}>Swap via Jupiter (mainnet)</button>
              <p className="mt-2 text-xs text-zinc-500">
                Disabled by default. Jupiter has no devnet liquidity, so real swaps are mainnet-only and require
                NEXT_PUBLIC_ENABLE_MAINNET_SWAP=true and NEXT_PUBLIC_SOLANA_CLUSTER=mainnet-beta. This build ships for devnet and paper trading.
              </p>
            </div>
          )}
        </Panel>
      )}

      {trades.length > 0 && (
        <Panel title="Paper trades (local)">
          <table className="w-full text-xs">
            <thead><tr className="text-left text-zinc-500"><th>Time</th><th>Mint</th><th className="text-right">SOL in</th><th>Verdict</th><th>Override</th></tr></thead>
            <tbody>{trades.map((t) => (
              <tr key={t.at} className="border-t border-zinc-800 font-mono"><td>{t.at.slice(0, 19)}</td><td>{t.mint.slice(0, 8)}…</td><td className="text-right">{t.solIn.toFixed(4)}</td><td>{t.verdict}</td><td>{t.override ? "yes" : "no"}</td></tr>
            ))}</tbody>
          </table>
        </Panel>
      )}
    </div>
  );
}
