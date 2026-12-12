"use client";
import { useEffect, useState } from "react";
import { ExampleChips } from "@/components/ExampleChips";
import { EXAMPLE_BANKROLL_USD, EXAMPLE_SIZE_USD, RISK_EXAMPLES } from "@/lib/examples";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { Connection, PublicKey, clusterApiUrl } from "@solana/web3.js";
import { ArrowRightLeft, BadgeCheck, CircleCheck, Copy, Info, Link2, NotebookPen, ShieldAlert, TriangleAlert, Zap } from "lucide-react";
import { toast } from "sonner";
import type { RiskCard } from "@/lib/types";
import { Panel } from "@/components/Attribution";
import RiskCardView, { VerdictBadge } from "@/components/RiskCardView";
import ReceiptButton from "@/components/ReceiptButton";
import { ActionButton, FormField, MetaLine, PageHeader, Stat } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CLUSTER, MAINNET_SWAP_ENABLED, SOL_MINT } from "@/lib/solana/config";
import { executeMainnetSwap, getQuote, getSolUsd, type JupQuote } from "@/lib/solana/jupiter";
import { inputsChanged, paperTradeFrom, type AnalyzedInputs, type PaperTrade, type RiskInputs } from "@/lib/paper-trade";

/** USD amounts sent to the API (and so to Blink links and receipts) are rounded to cents. */
const cents = (x: number) => Math.round(x * 100) / 100;
const usd0 = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const MAX_USD = 1e9;

interface RiskResp {
  card: RiskCard;
  baseToken: { address: string; symbol: string };
  resolvedFrom: "pool" | "token";
  sizeUsd: number;
  bankrollUsd: number;
  kelly: { fraction: number; kellyUsd: number | null; impactCapUsd: number; binding: "kelly" | "impact" };
  assumptions: { note: string; method: string; table: string; kellyMultiplier: number; maxImpactPct: number };
  thresholds: { block: { p7d: number; priceImpactPct: number; costPct?: number }; caution: { p7d: number; priceImpactPct: number; costPct?: number } };
  caveats: string[];
  /** The Jupiter quote the server used for the card (same size); null when Jupiter failed. */
  jupiterQuote?: JupQuote | null;
  /** How the server served the card: fresh, from its 60 s cache, or the last good card when a live source failed. */
  served?: { status: "fresh" | "hit" | "stale"; computedAt: number; staleReason?: string };
}
type Inputs = RiskInputs;
const KEY = "actuary:paper-trades";
type Note = { kind: "success" | "error" | "info"; text: string };

export default function RiskPage() {
  const { publicKey, sendTransaction } = useWallet();
  const { connection } = useConnection();
  const [input, setInput] = useState("");
  // Default $25 on a $1,000 bankroll. The empirical Kelly cap is $0 for pools with no replicated historical edge (CAUTION).
  const [size, setSize] = useState("25");
  const [unit, setUnit] = useState<"SOL" | "USD">("USD");
  const [bankroll, setBankroll] = useState("1000");
  const [card, setCard] = useState<RiskResp | null>(null);
  // What the last successful Analyze evaluated; record / swap / receipt use these, never the live form fields.
  const [analyzed, setAnalyzed] = useState<AnalyzedInputs | null>(null);
  const [quote, setQuote] = useState<JupQuote | null>(null);
  const [busy, setBusy] = useState(false);
  const [fieldErr, setFieldErr] = useState<{ addr?: string; size?: string; bankroll?: string }>({});
  const [err, setErr] = useState<string | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [swapNote, setSwapNote] = useState<Note | null>(null);
  const [override, setOverride] = useState(false);
  const [mode, setMode] = useState<"paper" | "real">("paper");
  const [trades, setTrades] = useState<PaperTrade[]>([]);
  useEffect(() => { try { setTrades(JSON.parse(localStorage.getItem(KEY) ?? "[]")); } catch {} }, []);
  const [blinkMsg, setBlinkMsg] = useState<string | null>(null);
  // /risk?pool=<address>[&sizeUsd=..&bankrollUsd=..] (e.g. a Blink "Open full risk card" link) prefills the form and runs it.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const p = q.get("pool")?.trim();
    if (!p) return;
    const v: Inputs = { input: p, size, unit, bankroll };
    const su = Number(q.get("sizeUsd"));
    if (q.has("sizeUsd") && Number.isFinite(su) && su > 0) { v.size = String(su); v.unit = "USD"; }
    const br = Number(q.get("bankrollUsd"));
    if (q.has("bankrollUsd") && Number.isFinite(br) && br > 0) v.bankroll = String(br);
    setInput(v.input); setSize(v.size); setUnit(v.unit); setBankroll(v.bankroll);
    void analyze(v);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount with the URL's values
  }, []);

  async function analyze(v: Inputs = { input, size, unit, bankroll }) {
    setErr(null); setQuoteErr(null); setSwapNote(null); setFieldErr({}); setCard(null); setAnalyzed(null); setQuote(null); setOverride(false); setBlinkMsg(null);
    let addr: string;
    try { addr = new PublicKey(v.input.trim()).toBase58(); } catch { setFieldErr({ addr: "Not a valid base58 Solana address." }); return; }
    const n = Number(v.size);
    if (!(Number.isFinite(n) && n > 0)) { setFieldErr({ size: "Size must be a number greater than 0." }); return; }
    const bk = Number(v.bankroll);
    if (!(Number.isFinite(bk) && bk > 0)) { setFieldErr({ bankroll: "Bankroll must be a number greater than 0." }); return; }
    if (bk > MAX_USD) { setFieldErr({ bankroll: `Bankroll must be at most ${usd0(MAX_USD)}.` }); return; }
    setBusy(true);
    try {
      const sol = await getSolUsd().catch(() => null);
      const sizeSol = v.unit === "SOL" ? n : sol ? n / sol : NaN;
      if (!Number.isFinite(sizeSol)) throw new Error("SOL/USD price unavailable; enter size in SOL");
      const sizeUsd = cents(v.unit === "USD" ? n : sol ? n * sol : 0);
      if (!(sizeUsd > 0)) throw new Error("SOL/USD price unavailable; enter size in USD");
      if (sizeUsd > MAX_USD) { setFieldErr({ size: `Size must be at most ${usd0(MAX_USD)}.` }); return; }
      const r = await fetch(`/api/riskcard?pool=${addr}&sizeUsd=${sizeUsd}&bankrollUsd=${cents(bk)}`);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? `Risk card request failed (HTTP ${r.status})`);
      const rc = j as RiskResp;
      setCard(rc);
      // The card's cost came from this server-side Jupiter quote: reuse it so the paper trade records exactly what was analyzed.
      // A stale fallback card carries an old quote: fetch a new one instead.
      const sq = rc.jupiterQuote && rc.card.jupiter?.inputSymbol === "SOL" && rc.served?.status !== "stale" ? rc.jupiterQuote : null;
      setAnalyzed({ input: v.input, size: v.size, unit: v.unit, bankroll: v.bankroll, sizeSol: sq ? Number(sq.inAmount) / 1e9 : sizeSol, sizeUsd });
      // Quote against the resolved token mint (the input may have been a pool address). SOL -> SOL is not a swap.
      if (sq) {
        setQuote(sq);
      } else if (rc.card.poolState?.status === "dead") {
        // A dead pool's token usually has no route at all: skip the browser quote instead of logging a failed request.
        setQuoteErr("No Jupiter quote: this pool is dead by the app's death rule, so there is nothing to swap into.");
      } else if (rc.baseToken.address === SOL_MINT) {
        setQuoteErr("No Jupiter quote: this card is for SOL itself, and the swap input is SOL.");
      } else {
        try { setQuote(await getQuote(rc.baseToken.address, sizeSol * 1e9)); } catch { setQuoteErr("Jupiter quote unavailable: Jupiter returned no route for this token and size right now. The risk card above does not depend on it."); }
      }
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  const verdict = card?.card.verdict;
  // Any edit after Analyze (pool, size, unit, bankroll) makes the card, quote and verdict stale: require a new Analyze.
  const stale = !!card && inputsChanged(analyzed, { input, size, unit, bankroll });
  const blocked = (verdict === "block" && !override) || stale;

  function paper() {
    if (!card || !analyzed || blocked) return;
    const t = paperTradeFrom(analyzed, { mint: card.baseToken.address, verdict: card.card.verdict }, quote?.outAmount ?? null, override);
    const next = [t, ...trades].slice(0, 50);
    setTrades(next); localStorage.setItem(KEY, JSON.stringify(next));
    setSwapNote({ kind: "success", text: "Paper trade recorded locally. No transaction was sent." });
    toast.success("Paper trade saved", { description: `${t.solIn.toFixed(4)} SOL ($${analyzed.sizeUsd.toLocaleString("en-US")}) into ${card.baseToken.symbol}, stored in this browser.` });
  }
  async function real() {
    if (!quote || !publicKey || blocked) return;
    try {
      const main = new Connection(clusterApiUrl("mainnet-beta"));
      const sig = await executeMainnetSwap(quote, publicKey.toBase58(), main, (tx, c) => sendTransaction(tx, c));
      setSwapNote({ kind: "success", text: `Swap sent: ${sig}` });
    } catch (e) { setSwapNote({ kind: "error", text: e instanceof Error ? e.message : String(e) }); }
  }
  void connection;

  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000").replace(/\/+$/, "");
  async function copyBlink(kind: "site" | "dial" | "raw") {
    if (!card) return;
    const pool = encodeURIComponent(card.card.pool.address);
    const params = `sizeUsd=${card.sizeUsd}&bankrollUsd=${card.bankrollUsd}`;
    const actionUrl = `${siteUrl}/api/actions/riskcard?pool=${pool}&${params}`;
    // Primary share link is our own page URL: actions.json maps /risk/* to the Action, so Blink clients
    // unfurl it without depending on a third-party host. dial.to is kept as an optional preview.
    const text = kind === "raw" ? actionUrl : kind === "site" ? `${siteUrl}/risk/${pool}?${params}` : `https://dial.to/?action=solana-action:${encodeURIComponent(actionUrl)}`;
    try {
      await navigator.clipboard.writeText(text);
      setBlinkMsg(`Copied: ${text}`);
      toast.success(kind === "raw" ? "Action URL copied to clipboard" : kind === "dial" ? "dial.to preview link copied" : "Blink link copied to clipboard");
    } catch {
      setBlinkMsg(`Copy failed; here it is: ${text}`);
      toast.error("Clipboard unavailable", { description: "The link is shown below the buttons." });
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={ShieldAlert}
        title="Risk Card"
        description="Death probabilities, slippage, fee and a verdict for a Solana token or pool before you swap, with a death-aware size cap."
        actions={
          <span className="inline-flex items-center gap-1.5 rounded-full border border-brand/40 bg-brand/10 px-3 py-1 text-xs font-semibold text-brand" data-testid="jupiter-verified-pill">
            <BadgeCheck className="size-3.5" aria-hidden /> Jupiter-calibrated
          </span>
        }
      />
      <p className="-mt-2 max-w-3xl text-sm text-foreground/80">
        <strong className="font-semibold text-foreground">Know if a pool is dead before you ape in</strong>, priced with a live Jupiter quote when Jupiter answers, checked against the calibrated cost model; with no quote (no route, error, rate limit or timeout) the card says the cost is a model estimate.
      </p>

      <Panel title="Input" attribution={false} description="Pool data, OHLCV and token security are fetched live from CoinGecko on the server.">
        <form
          className="grid items-start gap-3 md:grid-cols-[minmax(0,1fr)_120px_96px_140px_auto]"
          onSubmit={(e) => { e.preventDefault(); if (input && !busy) void analyze(); }}
          noValidate
        >
          <FormField id="addr" label="Token mint or pool address" hint="A token mint resolves to its deepest pool." error={fieldErr.addr}>
            <Input id="addr" className="num" value={input} onChange={(e) => setInput(e.target.value)} placeholder="base58 address" autoComplete="off" spellCheck={false} aria-invalid={!!fieldErr.addr} />
          </FormField>
          <FormField id="size" label="Trade size" error={fieldErr.size}>
            <Input id="size" className="num" type="number" inputMode="decimal" min={0} value={size} onChange={(e) => setSize(e.target.value)} aria-invalid={!!fieldErr.size} />
          </FormField>
          <FormField id="unit" label="Unit">
            <NativeSelect id="unit" className="w-full" value={unit} onChange={(e) => setUnit(e.target.value as "SOL" | "USD")}>
              <NativeSelectOption>SOL</NativeSelectOption>
              <NativeSelectOption>USD</NativeSelectOption>
            </NativeSelect>
          </FormField>
          <FormField id="bankroll" label="Bankroll (USD)" error={fieldErr.bankroll}>
            <Input id="bankroll" className="num" type="number" inputMode="decimal" min={0} value={bankroll} onChange={(e) => setBankroll(e.target.value)} aria-invalid={!!fieldErr.bankroll} />
          </FormField>
          <div className="md:pt-[22px]">
            <ActionButton type="submit" size="lg" className="w-full md:w-auto" busy={busy} disabled={!input} icon={ShieldAlert}>Analyze</ActionButton>
          </div>
        </form>
        <ExampleChips
          className="mt-3"
          examples={RISK_EXAMPLES}
          disabled={busy}
          onPick={(e) => {
            const v: Inputs = { input: e.address, size: String(EXAMPLE_SIZE_USD), unit: "USD", bankroll: String(EXAMPLE_BANKROLL_USD) };
            setInput(v.input); setSize(v.size); setUnit(v.unit); setBankroll(v.bankroll);
            void analyze(v);
          }}
        />
        {err && (
          <Alert variant="destructive" className="mt-3">
            <TriangleAlert aria-hidden />
            <AlertTitle>Could not build the risk card</AlertTitle>
            <AlertDescription>{err}</AlertDescription>
          </Alert>
        )}
        {card?.served?.status === "stale" && (
          <Alert className="mt-3" data-testid="stale-card">
            <TriangleAlert aria-hidden />
            <AlertTitle>Showing the last good risk card</AlertTitle>
            <AlertDescription>
              A live data source failed just now ({card.served.staleReason ?? "live data request failed"}), so this is the card computed at{" "}
              {new Date(card.served.computedAt).toLocaleTimeString()}. Analyze again in a minute for live numbers.
            </AlertDescription>
          </Alert>
        )}
      </Panel>

      {busy && !card && (
        <div className="grid gap-4 lg:grid-cols-5" aria-busy="true" aria-label="Loading risk card">
          <Skeleton className="h-80 lg:col-span-3" />
          <Skeleton className="h-80 lg:col-span-2" />
        </div>
      )}

      {card && (
        <div className="grid items-start gap-4 lg:grid-cols-5">
          <div className="space-y-4 lg:col-span-3">
            <Panel
              title="Risk card"
              description={<>Token <span className="num text-foreground">{card.baseToken.symbol}</span> <span className="num break-all">{card.baseToken.address}</span> (resolved from {card.resolvedFrom})</>}
            >
              <RiskCardView card={card.card}>
                <div className="space-y-1.5 text-muted-foreground">
                  <p>
                    Verdict rules: block if the pool is already dead by the app&apos;s rule (no day with &ge; $100 volume for more than 14 days, or a &gt;95% crash with no recovery unless the pool still trades actively), P(death 7d) &ge; {card.thresholds.block.p7d * 100}%, price impact &gt; {card.thresholds.block.priceImpactPct}% or all-in cost (fee + impact) &gt; {card.thresholds.block.costPct ?? card.thresholds.block.priceImpactPct}%; caution if P(death 7d) &ge; {card.thresholds.caution.p7d * 100}%, impact &gt; {card.thresholds.caution.priceImpactPct}%, all-in cost &gt; {card.thresholds.caution.costPct ?? card.thresholds.caution.priceImpactPct}%, the pool crashed &gt;95% but still trades actively, the pool has been silent for 1 or more full days, or the trade size exceeds the max size.
                  </p>
                </div>
              </RiskCardView>
              {card.caveats.length > 0 && (
                <Alert variant="warning" className="mt-4">
                  <TriangleAlert aria-hidden />
                  <AlertTitle>Caveats</AlertTitle>
                  <AlertDescription>
                    <ul className="list-disc space-y-1 pl-4">{card.caveats.map((c) => <li key={c}>{c}</li>)}</ul>
                  </AlertDescription>
                </Alert>
              )}
              <div className="mt-4 flex flex-wrap gap-2">
                <ReceiptButton disabled={stale} build={() => ({
                  kind: "riskcard",
                  params: { pool: (analyzed?.input ?? card.card.pool.address).trim(), sizeUsd: card.sizeUsd, bankrollUsd: card.bankrollUsd, resolvedPool: card.card.pool.address, baseToken: card.baseToken.address, assumptions: card.assumptions, thresholds: card.thresholds },
                  dataVersion: card.card.dataVersion,
                  modelVersion: card.card.modelVersion,
                  result: { card: card.card, kelly: card.kelly },
                })} />
              </div>
            </Panel>

            <Panel title="Jupiter quote" attribution={false} description={card.card.costSource === "jupiter" ? "The live route the card's verdict and sizing used (Jupiter API)." : "Live route for the trade size, from the Jupiter API."}>
              {quote ? (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <Stat label="You pay" value={`${(Number(quote.inAmount) / 1e9).toLocaleString(undefined, { maximumFractionDigits: 4 })} SOL`} />
                  <Stat
                    label="Price impact"
                    value={`${(card.card.costSource === "jupiter" && card.card.jupiter ? card.card.jupiter.priceImpactPct : Number(quote.priceImpactPct) * 100).toFixed(3)}%`}
                    hint={card.card.costSource === "jupiter" && card.card.jupiter ? `vs a $1 quote; Jupiter field ${card.card.jupiter.jupiterFieldImpactPct.toFixed(3)}%` : "Jupiter's priceImpactPct"}
                  />
                  <Stat label="Route" value={<span className="text-sm">{routeLabels(quote) || "n/a"}</span>} className="col-span-2 sm:col-span-1" />
                  <Stat label={`Out (${card.baseToken.symbol} base units)`} value={Number(quote.outAmount).toLocaleString()} hint="before decimals" className="col-span-2 sm:col-span-1" />
                </div>
              ) : quoteErr ? (
                <Alert variant="warning">
                  <Info aria-hidden />
                  <AlertDescription className="text-foreground/85">{quoteErr}</AlertDescription>
                </Alert>
              ) : (
                <Skeleton className="h-16 w-full" />
              )}
            </Panel>
          </div>

          <div className="space-y-4 lg:col-span-2">
            <Panel title="Sizing" attribution={false} description={`Bankroll ${usd0(card.bankrollUsd)}`}>
              <div className="grid grid-cols-2 gap-2">
                <Stat
                  label="Kelly fraction (empirical)"
                  value={card.kelly.kellyUsd === null ? "n/a" : `${(card.kelly.fraction * 100).toFixed(1)}%`}
                  hint={card.kelly.kellyUsd === null ? "no sizing table for majors" : `= ${usd0(card.kelly.kellyUsd)}`}
                  tone={card.kelly.kellyUsd !== null && card.kelly.fraction === 0 ? "negative" : "default"}
                />
                <Stat label="Impact cap" value={usd0(card.kelly.impactCapUsd)} hint={`price impact <= ${card.assumptions.maxImpactPct}% (${card.card.costSource === "jupiter" && card.card.jupiter?.impactCapUsd != null ? "Jupiter quotes" : "model"})`} />
              </div>
              <p className="mt-3 text-xs text-muted-foreground">
                Sizing: empirical death-aware Kelly {card.kelly.kellyUsd === null ? "n/a" : `${(card.kelly.fraction * 100).toFixed(1)}% = ${usd0(card.kelly.kellyUsd)}`}, impact cap {usd0(card.kelly.impactCapUsd)} (binding: <span className="text-foreground">{card.kelly.binding}</span>).
              </p>
              {card.card.sizing && <p className="mt-2 text-xs text-foreground/85">{card.card.sizing.text}</p>}
              <p className="mt-2 text-xs text-muted-foreground">{card.assumptions.note}</p>
            </Panel>

            <Panel title="Swap" attribution={false} actions={verdict && <VerdictBadge verdict={verdict} />}>
              {stale && (
                <Alert variant="warning" className="mb-3">
                  <TriangleAlert aria-hidden />
                  <AlertDescription className="text-foreground/85">The inputs changed after Analyze. Run Analyze again before recording or swapping: this card was computed for {analyzed ? `${analyzed.size} ${analyzed.unit} on a $${analyzed.bankroll} bankroll` : "other inputs"}.</AlertDescription>
                </Alert>
              )}
              <RadioGroup value={mode} onValueChange={(v) => { setMode(v as "paper" | "real"); setSwapNote(null); }} className="grid gap-2 sm:grid-cols-2" aria-label="Swap mode">
                <Label htmlFor="mode-paper" className="flex items-center gap-2 rounded-2xl border p-2.5 text-sm font-normal has-data-[state=checked]:border-brand/50 has-data-[state=checked]:bg-brand/5">
                  <RadioGroupItem id="mode-paper" value="paper" />Paper trade (default)
                </Label>
                <Label htmlFor="mode-real" className="flex items-center gap-2 rounded-2xl border p-2.5 text-sm font-normal has-data-[state=checked]:border-brand/50 has-data-[state=checked]:bg-brand/5">
                  <RadioGroupItem id="mode-real" value="real" />Real swap
                </Label>
              </RadioGroup>
              {verdict === "block" && (
                <div className="mt-3 flex items-start gap-2 rounded-2xl border border-danger/30 bg-danger/[0.07] p-2.5">
                  <Checkbox id="override" checked={override} onCheckedChange={(c) => setOverride(c === true)} className="mt-0.5" />
                  <Label htmlFor="override" className="text-sm leading-snug font-normal text-danger">Verdict is BLOCK. I explicitly override and accept the death risk.</Label>
                </div>
              )}
              {mode === "paper" ? (
                <Button className="mt-3 w-full" size="lg" disabled={blocked} onClick={paper}><NotebookPen aria-hidden />Record paper trade</Button>
              ) : (
                <div className="mt-3 space-y-2">
                  <Button className="w-full" size="lg" disabled={blocked || !MAINNET_SWAP_ENABLED || CLUSTER !== "mainnet-beta" || !publicKey || !quote} onClick={real}>
                    <ArrowRightLeft aria-hidden />Swap via Jupiter (mainnet)
                  </Button>
                  <p className="text-xs text-muted-foreground">
                    Disabled by default. Jupiter has no devnet liquidity, so real swaps are mainnet-only and require
                    NEXT_PUBLIC_ENABLE_MAINNET_SWAP=true and NEXT_PUBLIC_SOLANA_CLUSTER=mainnet-beta. This build ships for devnet and paper trading.
                  </p>
                </div>
              )}
              {swapNote && (
                <Alert variant={swapNote.kind === "error" ? "destructive" : "success"} className="mt-3">
                  {swapNote.kind === "error" ? <TriangleAlert aria-hidden /> : <CircleCheck aria-hidden />}
                  <AlertDescription className="break-all text-foreground/90">{swapNote.text}</AlertDescription>
                </Alert>
              )}
            </Panel>

            <Panel title="Share as a Solana Blink" attribution={false}>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" onClick={() => copyBlink("site")} data-testid="copy-blink"><Link2 aria-hidden />Copy Blink link</Button>
                <Button variant="ghost" onClick={() => copyBlink("raw")}><Copy aria-hidden />Copy raw action URL</Button>
                <Button asChild variant="outline" data-testid="open-blink-preview">
                  <a href={`/blink?url=${encodeURIComponent(`/risk/${card.card.pool.address}?sizeUsd=${card.sizeUsd}&bankrollUsd=${card.bankrollUsd}`)}`}><Zap aria-hidden />Open in Blink preview</a>
                </Button>
                <Button variant="ghost" onClick={() => copyBlink("dial")}><Copy aria-hidden />dial.to preview (third-party)</Button>
              </div>
              {blinkMsg && <p className="num mt-3 rounded-2xl border bg-surface p-2 text-[11px] break-all text-foreground/90">{blinkMsg}</p>}
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                The Blink shows this card (death probabilities, slippage, verdict) and builds a devnet Memo receipt for the wallet to sign. Base URL: <span className="num text-foreground/90">{siteUrl}</span> (set NEXT_PUBLIC_SITE_URL).
                The Blink link is this site&apos;s own page URL; our actions.json maps it to the Action, so Phantom and Blink-enabled clients unfurl it. Inline rendering on X needs the domain registered with the Blinks directory. Open in Blink preview shows the Blink exactly as a client renders it and lets your wallet sign the devnet receipt, with no third-party site. The dial.to preview is a third-party site and may be unavailable. A localhost URL only works from a browser on this machine.
              </p>
            </Panel>
          </div>
        </div>
      )}

      {trades.length > 0 && (
        <Panel title="Paper trades (local)" attribution={false} description="Stored in this browser only.">
          <div className="max-h-80 overflow-auto rounded-2xl border">
            <Table className="text-xs">
              <TableHeader className="sticky top-0 bg-card">
                <TableRow><TableHead>Time (UTC)</TableHead><TableHead>Mint</TableHead><TableHead className="text-right">SOL in</TableHead><TableHead className="text-right">USD</TableHead><TableHead>Verdict</TableHead><TableHead>Override</TableHead></TableRow>
              </TableHeader>
              <TableBody className="num">
                {trades.map((t) => (
                  <TableRow key={t.at}>
                    <TableCell>{t.at.slice(0, 19).replace("T", " ")}</TableCell>
                    <TableCell title={t.mint}>{t.mint.slice(0, 8)}…</TableCell>
                    <TableCell className="text-right">{t.solIn.toFixed(4)}</TableCell>
                    <TableCell className="text-right">{t.usdIn !== undefined ? `$${t.usdIn.toLocaleString("en-US")}` : "n/a"}</TableCell>
                    <TableCell>{t.verdict === "ok" || t.verdict === "caution" || t.verdict === "block" ? <VerdictBadge verdict={t.verdict} className="h-5 text-[10px]" /> : t.verdict}</TableCell>
                    <TableCell>{t.override ? "yes" : "no"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <MetaLine className="mt-2">{trades.length} paper trade{trades.length === 1 ? "" : "s"} (max 50 kept)</MetaLine>
        </Panel>
      )}
    </div>
  );
}

function routeLabels(q: JupQuote): string {
  const plan = (q.routePlan ?? []) as { swapInfo?: { label?: string } }[];
  return [...new Set(plan.map((r) => r.swapInfo?.label).filter(Boolean))].join(" + ");
}
