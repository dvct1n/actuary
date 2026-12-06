"use client";
import { useEffect, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { Connection, PublicKey, clusterApiUrl } from "@solana/web3.js";
import type { RiskCard } from "@/lib/types";
import { Panel } from "@/components/Attribution";
import RiskCardView from "@/components/RiskCardView";
import ReceiptButton from "@/components/ReceiptButton";
import { CLUSTER, MAINNET_SWAP_ENABLED } from "@/lib/solana/config";
import { executeMainnetSwap, getQuote, getSolUsd, type JupQuote } from "@/lib/solana/jupiter";

interface RiskResp {
  card: RiskCard;
  baseToken: { address: string; symbol: string };
  resolvedFrom: "pool" | "token";
  sizeUsd: number;
  bankrollUsd: number;
  kelly: { fraction: number; kellyUsd: number; impactCapUsd: number; binding: "kelly" | "impact" };
  assumptions: { note: string; winProbGivenSurvival: number; payoffB: number; kellyMultiplier: number; maxImpactPct: number };
  thresholds: { block: { p7d: number; priceImpactPct: number }; caution: { p7d: number; priceImpactPct: number } };
  caveats: string[];
}
interface PaperTrade { at: string; mint: string; solIn: number; outAmount: string; verdict: string; override: boolean }
const KEY = "actuary:paper-trades";

export default function RiskPage() {
  const { publicKey, sendTransaction } = useWallet();
  const { connection } = useConnection();
  const [input, setInput] = useState("");
  const [size, setSize] = useState("1");
  const [unit, setUnit] = useState<"SOL" | "USD">("SOL");
  const [bankroll, setBankroll] = useState("1000");
  const [card, setCard] = useState<RiskResp | null>(null);
  const [quote, setQuote] = useState<JupQuote | null>(null);
  const [solUsd, setSolUsd] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [override, setOverride] = useState(false);
  const [mode, setMode] = useState<"paper" | "real">("paper");
  const [trades, setTrades] = useState<PaperTrade[]>([]);
  useEffect(() => { try { setTrades(JSON.parse(localStorage.getItem(KEY) ?? "[]")); } catch {} }, []);
  // /risk?pool=<address> (from a Blink "Open full risk card" link) prefills the input.
  useEffect(() => { const p = new URLSearchParams(window.location.search).get("pool"); if (p) setInput(p); }, []);
  const [blinkMsg, setBlinkMsg] = useState<string | null>(null);

  async function analyze() {
    setMsg(null); setCard(null); setQuote(null); setOverride(false);
    try {
      const addr = new PublicKey(input.trim()).toBase58();
      const sol = await getSolUsd().catch(() => null);
      setSolUsd(sol);
      const n = Number(size);
      if (!(n > 0)) throw new Error("size must be > 0");
      const sizeSol = unit === "SOL" ? n : sol ? n / sol : NaN;
      if (!Number.isFinite(sizeSol)) throw new Error("SOL/USD price unavailable; enter size in SOL");
      const sizeUsd = unit === "USD" ? n : sol ? n * sol : 0;
      if (!(sizeUsd > 0)) throw new Error("SOL/USD price unavailable; enter size in USD");
      const r = await fetch(`/api/riskcard?pool=${addr}&sizeUsd=${sizeUsd}&bankrollUsd=${Number(bankroll) || 1000}`);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? `riskcard HTTP ${r.status}`);
      const rc = j as RiskResp;
      setCard(rc);
      // Quote against the resolved token mint (the input may have been a pool address).
      try { setQuote(await getQuote(rc.baseToken.address, sizeSol * 1e9)); } catch (e) { setMsg(`Jupiter quote unavailable: ${e instanceof Error ? e.message : e}`); }
    } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
  }

  const verdict = card?.card.verdict;
  const mintOf = card?.baseToken.address ?? input.trim();
  const blocked = verdict === "block" && !override;
  const sizeSol = unit === "SOL" ? Number(size) : solUsd ? Number(size) / solUsd : 0;

  function paper() {
    if (!card || blocked) return;
    const t: PaperTrade = { at: new Date().toISOString(), mint: mintOf, solIn: sizeSol, outAmount: quote?.outAmount ?? "n/a", verdict: card.card.verdict, override };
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

  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000").replace(/\/+$/, "");
  async function copyBlink(kind: "dial" | "raw") {
    if (!card) return;
    const actionUrl = `${siteUrl}/api/actions/riskcard?pool=${encodeURIComponent(card.card.pool.address)}&sizeUsd=${card.sizeUsd}&bankrollUsd=${card.bankrollUsd}`;
    const text = kind === "raw" ? actionUrl : `https://dial.to/?action=solana-action:${encodeURIComponent(actionUrl)}`;
    try { await navigator.clipboard.writeText(text); setBlinkMsg(`Copied: ${text}`); } catch { setBlinkMsg(`Copy failed; here it is: ${text}`); }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Risk Card</h1>
      <Panel title="Input">
        <div className="grid gap-3 md:grid-cols-[1fr_120px_90px_120px_auto]">
          <label>Token mint or pool address<input value={input} onChange={(e) => setInput(e.target.value)} placeholder="base58 address" /></label>
          <label>Trade size<input type="number" value={size} onChange={(e) => setSize(e.target.value)} /></label>
          <label>Unit<select value={unit} onChange={(e) => setUnit(e.target.value as "SOL" | "USD")}><option>SOL</option><option>USD</option></select></label>
          <label>Bankroll (USD)<input type="number" value={bankroll} onChange={(e) => setBankroll(e.target.value)} /></label>
          <div className="flex items-end"><button className="btn" onClick={analyze} disabled={!input}>Analyze</button></div>
        </div>
        <p className="mt-2 text-xs text-zinc-500">Accepts a Solana token mint (resolved to its deepest pool) or a pool address. Pool data, OHLCV and token security are fetched live from CoinGecko on the server.</p>
        {msg && <p className="mt-2 text-sm text-amber-400">{msg}</p>}
      </Panel>

      {card && (
        <Panel title="Risk card">
          <RiskCardView card={card.card} />
          <div className="mt-4 space-y-1 text-xs text-zinc-400">
            <p>Token: <span className="font-mono">{card.baseToken.symbol}</span> <span className="font-mono">{card.baseToken.address}</span> (resolved from {card.resolvedFrom})</p>
            <p>Sizing: bankroll ${card.bankrollUsd.toLocaleString()}, death-aware Kelly {(card.kelly.fraction * 100).toFixed(1)}% = ${card.kelly.kellyUsd.toFixed(0)}, impact cap ${card.kelly.impactCapUsd.toFixed(0)} (binding: {card.kelly.binding}).</p>
            <p>{card.assumptions.note}</p>
            <p>Verdict: block if P(death 7d) &ge; {card.thresholds.block.p7d * 100}% or price impact &gt; {card.thresholds.block.priceImpactPct}%; caution if P(death 7d) &ge; {card.thresholds.caution.p7d * 100}% or impact &gt; {card.thresholds.caution.priceImpactPct}%, or the trade size exceeds the max size.</p>
            {card.caveats.map((c) => <p key={c} className="text-amber-500/80">{c}</p>)}
          </div>
          <div className="mt-3">
            <ReceiptButton build={() => ({
              kind: "riskcard",
              params: { pool: input.trim(), sizeUsd: card.sizeUsd, bankrollUsd: card.bankrollUsd, resolvedPool: card.card.pool.address, baseToken: card.baseToken.address, assumptions: card.assumptions, thresholds: card.thresholds },
              dataVersion: card.card.dataVersion,
              modelVersion: card.card.modelVersion,
              result: { card: card.card, kelly: card.kelly },
            })} />
          </div>
          <div className="mt-4 rounded border border-zinc-800 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs uppercase text-zinc-500">Solana Blink</span>
              <button className="btn-alt" onClick={() => copyBlink("dial")}>Share as Blink (dial.to link)</button>
              <button className="btn-alt" onClick={() => copyBlink("raw")}>Copy raw action URL</button>
            </div>
            {blinkMsg && <p className="mt-2 break-all font-mono text-xs text-zinc-300">{blinkMsg}</p>}
            <p className="mt-2 text-xs text-zinc-500">
              The Blink shows this card (death probabilities, slippage, verdict) and builds a devnet Memo receipt for the wallet to sign. Base URL: <span className="font-mono">{siteUrl}</span> (set NEXT_PUBLIC_SITE_URL).
              Blinks only render inline on X for domains registered with the Blinks directory and served over HTTPS; dial.to works for testing, and a localhost URL only works from a browser on this machine.
            </p>
          </div>
          {quote && (
            <div className="mt-4 rounded border border-zinc-800 p-3 font-mono text-xs text-zinc-300">
              Jupiter quote (live): {(Number(quote.inAmount) / 1e9).toLocaleString(undefined, { maximumFractionDigits: 4 })} SOL &rarr; {Number(quote.outAmount).toLocaleString()} base units of {card.baseToken.symbol} (before decimals), price impact {(Number(quote.priceImpactPct) * 100).toFixed(3)}%, route: {routeLabels(quote) || "n/a"}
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

function routeLabels(q: JupQuote): string {
  const plan = (q.routePlan ?? []) as { swapInfo?: { label?: string } }[];
  return [...new Set(plan.map((r) => r.swapInfo?.label).filter(Boolean))].join(" + ");
}
