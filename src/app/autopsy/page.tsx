"use client";
import { useState } from "react";
import { ExampleChips } from "@/components/ExampleChips";
import { AUTOPSY_EXAMPLES } from "@/lib/examples";
import { useWallet } from "@solana/wallet-adapter-react";
import { Info, Play, ScanSearch, Skull, TriangleAlert, Wallet } from "lucide-react";
import { Panel } from "@/components/Attribution";
import ReceiptButton from "@/components/ReceiptButton";
import { ActionButton, FormField, MetaLine, PageHeader, Stat, TONE } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { AutopsyResult } from "@/lib/server/autopsy";
import { autopsyDaysError } from "@/lib/validation";

const usd = (x: number, d = 2) => `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d })}`;
const pct = (x: number | null, d = 1) => (x == null ? "n/a" : `${x.toFixed(d)}%`);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export default function Page() {
  const { publicKey } = useWallet();
  const [v, setV] = useState("");
  const [days, setDays] = useState("30");
  const [daysErr, setDaysErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [r, setR] = useState<AutopsyResult | null>(null);

  async function run(addr: string) {
    const de = autopsyDaysError(days);
    setDaysErr(de);
    if (de) return;
    setBusy(true);
    setErr(null);
    setR(null);
    try {
      const res = await fetch(`/api/autopsy?wallet=${encodeURIComponent(addr.trim())}&days=${Number(days)}`);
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
  const useConnected = (
    <Button
      type="button"
      variant="outline"
      size="lg"
      disabled={!publicKey || busy}
      onClick={() => {
        const a = publicKey!.toBase58();
        setV(a);
        run(a);
      }}
    >
      <Wallet aria-hidden />
      Use connected wallet
    </Button>
  );
  return (
    <div className="space-y-6">
      <PageHeader
        icon={ScanSearch}
        title="Wallet Autopsy"
        description="What did a wallet's recent Solana swaps cost versus the market, and how much of its capital went into pools that later died? Live CoinGecko onchain data; a request usually takes 2 to 5 seconds."
      />
      <Panel title="Input" attribution={false}>
        <form
          className="flex flex-wrap items-start gap-3"
          noValidate
          onSubmit={(e) => { e.preventDefault(); if (v.trim() && !busy) run(v); }}
        >
          <FormField id="wallet" label="Wallet address" hint="Any Solana address; only its swaps are read." className="min-w-0 flex-1 basis-72">
            <Input id="wallet" className="num" value={v} onChange={(e) => setV(e.target.value)} placeholder="Solana address" autoComplete="off" spellCheck={false} />
          </FormField>
          <FormField id="days" label="Days (max 30)" className="w-32" error={daysErr}>
            <Input id="days" className="num" type="number" min={1} max={30} value={days} onChange={(e) => setDays(e.target.value)} aria-invalid={!!daysErr} />
          </FormField>
          <div className="flex flex-wrap gap-2 sm:pt-[22px]">
            <ActionButton type="submit" size="lg" busy={busy} busyLabel="Analyzing…" disabled={!v.trim()} icon={Play}>Run</ActionButton>
            {publicKey ? useConnected : (
              <Tooltip>
                <TooltipTrigger asChild><span tabIndex={0} className="inline-flex rounded-lg">{useConnected}</span></TooltipTrigger>
                <TooltipContent>Connect a wallet in the header first</TooltipContent>
              </Tooltip>
            )}
          </div>
        </form>
        <ExampleChips className="mt-3" examples={AUTOPSY_EXAMPLES} disabled={busy} onPick={(e) => { setV(e.address); void run(e.address); }} />
        {err && (
          <Alert variant="destructive" className="mt-3">
            <TriangleAlert aria-hidden />
            <AlertTitle>Autopsy failed</AlertTitle>
            <AlertDescription>{err}</AlertDescription>
          </Alert>
        )}
      </Panel>

      {busy && (
        <div className="space-y-3" aria-busy="true" aria-label="Analyzing wallet">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>
          <Skeleton className="h-64" />
          <p className="text-xs text-muted-foreground">Fetching swaps and pool histories from CoinGecko; this usually takes 2 to 5 seconds.</p>
        </div>
      )}

      {r && s && r.coverage.fetched === 0 && (
        <Panel title="No swaps found in this window" description={`Wallet ${short(r.wallet)} · last ${r.days} days`}>
          <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed p-8 text-center">
            <ScanSearch className="size-8 text-muted-foreground" aria-hidden />
            <p className="text-sm font-medium">CoinGecko lists no DEX swaps for this wallet in the last {r.days} days.</p>
            <p className="max-w-md text-xs text-muted-foreground">
              Check the address, or try a longer window (up to 30 days). Transfers, staking and NFT activity are not swaps and are not analyzed.
            </p>
          </div>
        </Panel>
      )}

      {r && s && r.coverage.fetched > 0 && (
        <>
          <Panel title="Summary" description={`Wallet ${short(r.wallet)} · last ${r.days} days`}>
            <Alert variant="info" className="mb-3">
              <Info aria-hidden />
              <AlertDescription className="text-xs text-foreground/85">{r.coverage.note}</AlertDescription>
            </Alert>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
              <Stat label="Swaps fetched / analyzed" value={`${r.coverage.fetched} / ${s.swapsAnalyzed}`} hint={`${r.coverage.poolsEvaluated} of ${r.coverage.poolsTotal} pools death-checked`} />
              <Stat label="Analyzed volume" value={usd(s.volumeUsd, 0)} />
              <Stat label="Net cost vs market" value={usd(s.totalCostUsd)} hint={`${s.costBps.toFixed(0)} bps; median ${pct(s.medianCostPct, 2)} per trade`} tone={s.totalCostUsd > 0 ? "negative" : "default"} emphasis />
              <Stat label="Adverse / favorable" value={`${usd(s.adverseCostUsd)} / ${usd(s.favorableUsd)}`} hint="trades that cost vs beat the reference" />
              <Stat label="Capital bought" value={usd(s.capitalBoughtUsd, 0)} />
              <Stat
                label="Into pools that died"
                value={r.coverage.poolsEvaluated < r.coverage.poolsTotal
                  ? <>{pct(s.pctCapitalIntoDeadPools)}<span className="ml-1 text-xs font-normal text-muted-foreground">of {r.coverage.poolsEvaluated} checked pools</span></>
                  : pct(s.pctCapitalIntoDeadPools)}
                hint={r.coverage.poolsEvaluated < r.coverage.poolsTotal
                  ? `${usd(s.capitalIntoDeadPoolsUsd, 0)}; ${r.coverage.poolsTotal - r.coverage.poolsEvaluated} of ${r.coverage.poolsTotal} pools not death-checked`
                  : usd(s.capitalIntoDeadPoolsUsd, 0)}
                tone={(s.pctCapitalIntoDeadPools ?? 0) > 0 ? "negative" : "default"} icon={Skull} emphasis />
              <Stat label="Open position value" value={usd(s.openValueUsd, 0)} hint="window flows, dead pools at 0" />
              <Stat label="Open-weighted p7d" value={pct(s.openWeightedP7d == null ? null : s.openWeightedP7d * 100)} hint="model death prob., 7 days" />
            </div>
            <div className="mt-3 flex justify-end">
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

          <Panel title="Worst trades vs market" description="Execution price vs the CoinGecko market price at the same time; positive cost = worse than market.">
            {s.worst.length === 0 ? (
              <p className="text-sm text-muted-foreground">No priced trades.</p>
            ) : (
              <div className="overflow-auto rounded-2xl border">
                <Table className="text-xs">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Time (UTC)</TableHead><TableHead>Side</TableHead><TableHead>Token</TableHead><TableHead className="text-right">Size</TableHead>
                      <TableHead className="text-right">Exec</TableHead><TableHead className="text-right">Market</TableHead><TableHead className="text-right">Cost</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {s.worst.map((w) => (
                      <TableRow key={w.txHash}>
                        <TableCell className="num">{new Date(w.t * 1000).toISOString().slice(0, 16).replace("T", " ")}</TableCell>
                        <TableCell><Badge variant="outline" className="uppercase">{w.side}</Badge></TableCell>
                        <TableCell className="font-medium">{r.tokens.find((t) => t.token === w.token)?.symbol ?? short(w.token)}</TableCell>
                        <TableCell className="num text-right">{usd(w.usd)}</TableCell>
                        <TableCell className="num text-right">{w.execPriceUsd.toPrecision(4)}</TableCell>
                        <TableCell className="num text-right">{w.refPriceUsd.toPrecision(4)}</TableCell>
                        <TableCell className={cn("num text-right font-medium", w.costUsd > 0 ? TONE.negative : "")}>{usd(w.costUsd)} ({w.costPct.toFixed(2)}%)</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </Panel>

          <Panel title="Per-token exposure" description={r.tokens.length > 40 ? `Top 40 of ${r.tokens.length} tokens` : undefined}>
            <div className="max-h-[28rem] overflow-auto rounded-2xl border">
              <Table className="text-xs">
                <TableHeader className="sticky top-0 z-10 bg-card">
                  <TableRow>
                    <TableHead>Token</TableHead><TableHead>DEX</TableHead><TableHead className="text-right">Buys / sells</TableHead><TableHead className="text-right">Bought</TableHead>
                    <TableHead className="text-right">Sold</TableHead><TableHead className="text-right">Cost (priced)</TableHead><TableHead>Pool status</TableHead>
                    <TableHead className="text-right">p7d</TableHead><TableHead className="text-right">p30d</TableHead><TableHead className="text-right">Open</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {r.tokens.slice(0, 40).map((t) => (
                    <TableRow key={`${t.pool}${t.token}`}>
                      <TableCell className="font-medium" title={t.token}>{t.symbol}</TableCell>
                      <TableCell className="text-muted-foreground">{t.dex}</TableCell>
                      <TableCell className="num text-right">{t.buys} / {t.sells}</TableCell>
                      <TableCell className="num text-right">{usd(t.boughtUsd, 0)}</TableCell>
                      <TableCell className="num text-right">{usd(t.soldUsd, 0)}</TableCell>
                      <TableCell className="num text-right">{t.costUsd ? usd(t.costUsd) : "-"}</TableCell>
                      <TableCell>
                        {t.died == null ? <span className="text-muted-foreground">not checked</span>
                          : t.died ? <Badge variant="danger"><Skull aria-hidden />dead ({t.deathCause})</Badge>
                          : <Badge variant="success">alive</Badge>}
                      </TableCell>
                      <TableCell className="num text-right">{t.p7d == null ? "-" : pct(t.p7d * 100)}</TableCell>
                      <TableCell className="num text-right">{t.p30d == null ? "-" : pct(t.p30d * 100)}</TableCell>
                      <TableCell className="num text-right">{t.openValueUsd > 0.5 ? usd(t.openValueUsd, 0) : "-"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </Panel>

          <Panel title="Method and caveats">
            <Alert variant="warning">
              <TriangleAlert aria-hidden />
              <AlertTitle>Read before trusting the numbers</AlertTitle>
              <AlertDescription>
                <ul className="list-disc space-y-1 pl-4 text-xs">{r.caveats.map((c) => <li key={c}>{c}</li>)}</ul>
              </AlertDescription>
            </Alert>
            <MetaLine className="mt-2">Source: {r.source}. Model {r.modelVersion}.</MetaLine>
          </Panel>
        </>
      )}
    </div>
  );
}
