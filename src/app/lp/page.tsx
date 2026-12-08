"use client";
import { useState } from "react";
import { ExampleChips } from "@/components/ExampleChips";
import { LP_EXAMPLES } from "@/lib/examples";
import Link from "next/link";
import { ArrowRight, Droplets, Info, Play, TriangleAlert } from "lucide-react";
import { Panel } from "@/components/Attribution";
import ReceiptButton from "@/components/ReceiptButton";
import { ActionButton, FormField, MetaLine, PageHeader, Stat, TONE, signTone } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import type { LpResponse } from "@/lib/server/lp";
import { BREAK_EVEN_STEP_DAYS } from "@/lib/lp/math";
import { validateLpInputs, type LpFieldErrors } from "@/lib/validation";

const usd = (x: number, d = 0) => `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d })}`;

/** Volatile side of a pool name like "JUP / SOL" for the hedge link (first non-SOL/stable symbol, else the first). */
function hedgeToken(name: string): string {
  const parts = name.split("/").map((s) => s.trim().toUpperCase());
  return parts.find((s) => !["SOL", "WSOL", "USDC", "USDT"].includes(s)) ?? parts[0] ?? "SOL";
}

/** Above this share of pool TVL the "small LP" assumptions (fee share, no own price impact) break down. */
const LARGE_POSITION_FRAC = 0.1;

export default function Page() {
  const [pool, setPool] = useState("");
  const [position, setPosition] = useState("1000");
  const [days, setDays] = useState("30");
  const [recovery, setRecovery] = useState("0");
  const [fieldErr, setFieldErr] = useState<LpFieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [r, setR] = useState<LpResponse | null>(null);

  async function run(poolAddr: string = pool) {
    const v = validateLpInputs(position, days, recovery);
    setFieldErr(v.errs);
    if (!v.ok) return;
    setBusy(true);
    setErr(null);
    setR(null);
    try {
      const q = new URLSearchParams({ pool: poolAddr.trim(), positionUsd: String(Number(position)), days: String(Number(days)), recovery: String(Number(recovery)) });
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
      <PageHeader
        icon={Droplets}
        title="LP Lab"
        description="Is providing liquidity to this Solana pool worth it after impermanent loss and the risk that the pool dies? Live CoinGecko pool data; works for Raydium, Orca and Meteora pools."
      />
      <Panel title="Input" attribution={false}>
        <form className="flex flex-wrap items-start gap-3" noValidate onSubmit={(e) => { e.preventDefault(); if (pool.trim() && !busy) void run(); }}>
          <FormField id="pool" label="Pool address" className="min-w-0 flex-1 basis-72">
            <Input id="pool" className="num" value={pool} onChange={(e) => setPool(e.target.value)} placeholder="Solana pool address" autoComplete="off" spellCheck={false} />
          </FormField>
          <FormField id="position" label="Position (USD)" className="w-36" error={fieldErr.position}>
            <Input id="position" className="num" type="number" min={1} value={position} onChange={(e) => setPosition(e.target.value)} aria-invalid={!!fieldErr.position} />
          </FormField>
          <FormField id="horizon" label="Horizon (days)" className="w-32" error={fieldErr.days}>
            <Input id="horizon" className="num" type="number" min={1} max={365} value={days} onChange={(e) => setDays(e.target.value)} aria-invalid={!!fieldErr.days} />
          </FormField>
          <FormField id="recovery" label="Recovery on death (0-1)" hint="Share recovered if the pool dies" className="w-44" error={fieldErr.recovery}>
            <Input id="recovery" className="num" type="number" min={0} max={1} step={0.05} value={recovery} onChange={(e) => setRecovery(e.target.value)} aria-invalid={!!fieldErr.recovery} />
          </FormField>
          <div className="sm:pt-[22px]">
            <ActionButton type="submit" size="lg" busy={busy} busyLabel="Computing…" disabled={!pool.trim()} icon={Play}>Run</ActionButton>
          </div>
        </form>
        <ExampleChips className="mt-3" examples={LP_EXAMPLES} disabled={busy} onPick={(e) => { setPool(e.address); void run(e.address); }} />
        {err && (
          <Alert variant="destructive" className="mt-3">
            <TriangleAlert aria-hidden />
            <AlertTitle>LP analysis failed</AlertTitle>
            <AlertDescription>{err}</AlertDescription>
          </Alert>
        )}
      </Panel>

      {busy && (
        <div className="space-y-3" aria-busy="true" aria-label="Computing LP expected value">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-20" />)}</div>
          <Skeleton className="h-44" />
        </div>
      )}

      {r && h && (
        <>
          {r.pool.concentrated && (
            <Alert variant="warning">
              <TriangleAlert aria-hidden />
              <AlertTitle>Concentrated-liquidity pool: numbers assume a full-range position</AlertTitle>
              <AlertDescription className="text-xs">{r.caveats[0]}</AlertDescription>
            </Alert>
          )}

          <Panel
            title={`${r.pool.name} on ${r.pool.dex}`}
            actions={r.pool.concentrated ? <Badge variant="warning">CLMM</Badge> : <Badge variant="outline">constant product</Badge>}
          >
            <div className="grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-5">
              <Stat label="Pool TVL" value={usd(r.pool.reserveUsd)} hint={`24h volume ${usd(r.pool.volume24hUsd)}`} />
              <Stat label="Fee tier" value={`${r.pool.feePct}%`} hint={r.pool.feeSource === "coingecko" ? "from CoinGecko" : r.pool.feeSource === "jupiter-measured" ? "taker fee measured via Jupiter" : `${r.pool.dex} default (assumed)`} />
              <Stat label="Daily volume used" value={usd(r.volume.usedDailyUsd)} hint={r.volume.basis} />
              <Stat label="Daily volatility" value={`${(r.volatility.dailySigma * 100).toFixed(1)}%`} hint={`${r.volatility.annualizedPct.toFixed(0)}% annualized`} />
              <Stat label="Death p7d / p30d" value={`${(r.death.p7d * 100).toFixed(1)}% / ${(r.death.p30d * 100).toFixed(1)}%`} hint={`${(r.death.atHorizon * 100).toFixed(1)}% over ${h.days}d`} className="col-span-2 md:col-span-1" />
            </div>
          </Panel>

          {r.inputs.positionUsd > LARGE_POSITION_FRAC * r.pool.reserveUsd && (
            <Alert variant="warning">
              <TriangleAlert aria-hidden />
              <AlertTitle>Position is {r.pool.reserveUsd > 0 ? `${((r.inputs.positionUsd / r.pool.reserveUsd) * 100).toFixed(0)}% of` : "larger than"} the pool&apos;s TVL</AlertTitle>
              <AlertDescription className="text-xs">
                The lab assumes a small LP (more than {LARGE_POSITION_FRAC * 100}% of TVL is not small): your deposit would itself move the price and
                volume would not scale with the bigger pool, so fee income and EV here are optimistic. Try a smaller position.
              </AlertDescription>
            </Alert>
          )}

          <Panel title={`Expected value of ${usd(r.inputs.positionUsd)} over ${h.days} days`}>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
              <Stat label="Expected fees" value={usd(h.feesUsd)} hint={`${h.feeAprPct.toFixed(0)}% fee APR (assumptions below)`} tone="positive" />
              <Stat label="Expected IL" value={usd(h.ilUsd)} hint={`${h.expectedIlPct.toFixed(1)}% if the pool survives`} tone="negative" />
              <Stat label="Expected death loss" value={usd(-h.deathLossUsd)} hint={`${(h.pDeath * 100).toFixed(1)}% x position x (1 - recovery)`} tone="negative" />
              <Stat label="Net EV" value={usd(h.evUsd)} hint={`${h.evPct.toFixed(1)}% of position`} tone={signTone(h.evUsd)} emphasis />
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Fee APR = daily volume used ({usd(r.volume.usedDailyUsd)}) x fee {r.pool.feePct}% x your share of the pool
              ({(h.feeShare * 100).toFixed(2)}% = position / (TVL + position)) x 365 / position. It assumes volume and TVL stay where they are,
              a full-range position, and no death; expected fees above also discount for death.
            </p>
            <p className="mt-3 text-sm text-foreground/90">
              Break-even horizon:{" "}
              <span className="num font-medium">
                {h.breakEvenDays == null ? "never within 365 days" : h.breakEvenDays <= BREAK_EVEN_STEP_DAYS ? `< ${BREAK_EVEN_STEP_DAYS} days` : `${h.breakEvenDays} days`}
              </span>{" "}
              <span className="text-muted-foreground">
                {h.breakEvenDays != null && h.breakEvenDays <= BREAK_EVEN_STEP_DAYS
                  ? `(expected value is already positive at the first ${BREAK_EVEN_STEP_DAYS}-day step: early fees outweigh the small early IL and death risk).`
                  : `(first horizon, in ${BREAK_EVEN_STEP_DAYS}-day steps, where fees outgrow expected IL and death loss).`}
              </span>
            </p>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-surface p-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">Hedge the price exposure with perps</p>
                <p className="text-xs text-muted-foreground">About half the position, {usd(r.inputs.positionUsd / 2)}, is long the volatile token.</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline">
                  <Link href={`/hedge?token=${encodeURIComponent(hedgeToken(r.pool.name))}&notional=${Math.round(r.inputs.positionUsd / 2)}&days=${r.inputs.days}&lpPositionUsd=${r.inputs.positionUsd}`}>
                    Hedge this LP&apos;s price exposure with perps
                    <ArrowRight aria-hidden />
                  </Link>
                </Button>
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
            </div>
          </Panel>

          <Panel
            title="Sensitivity: net EV (USD) by horizon and price ratio"
            description="Columns: final price ratio of the pair if the pool survives (IL fixed at that ratio). The first block uses expected IL from volatility."
          >
            <div className="overflow-auto rounded-2xl border">
              <Table className="text-xs">
                <TableHeader>
                  <TableRow>
                    <TableHead>Horizon</TableHead><TableHead className="text-right">p(death)</TableHead><TableHead className="text-right">E[IL] (vol)</TableHead>
                    <TableHead className="border-r text-right">EV (vol)</TableHead>
                    {r.sensitivity.ratios.map((x) => <TableHead key={x} className="text-right">r = {x}</TableHead>)}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {r.horizons.map((hz, i) => (
                    <TableRow key={hz.days} className={cn(hz.days === h.days && "bg-brand/5")}>
                      <TableCell className="num font-medium">{hz.days}d</TableCell>
                      <TableCell className="num text-right">{(hz.pDeath * 100).toFixed(1)}%</TableCell>
                      <TableCell className="num text-right">{hz.expectedIlPct.toFixed(1)}%</TableCell>
                      <TableCell className={cn("num border-r text-right font-medium", TONE[signTone(hz.scenario.evUsd)])}>{usd(hz.scenario.evUsd)}</TableCell>
                      {r.sensitivity.evUsd[i].map((v, j) => <TableCell key={j} className={cn("num text-right", TONE[signTone(v)])}>{usd(v)}</TableCell>)}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </Panel>

          <Panel title="Caveats and assumptions">
            {r.caveats.length > 0 && (
              <Alert variant="warning">
                <TriangleAlert aria-hidden />
                <AlertTitle>Caveats</AlertTitle>
                <AlertDescription><ul className="list-disc space-y-1 pl-4 text-xs">{r.caveats.map((c) => <li key={c}>{c}</li>)}</ul></AlertDescription>
              </Alert>
            )}
            <Alert variant="info" className="mt-3">
              <Info aria-hidden />
              <AlertTitle>Assumptions</AlertTitle>
              <AlertDescription><ul className="list-disc space-y-1 pl-4 text-xs">{r.assumptions.map((c) => <li key={c}>{c}</li>)}</ul></AlertDescription>
            </Alert>
            <MetaLine className="mt-2">Model {r.modelVersion}.</MetaLine>
          </Panel>
        </>
      )}
    </div>
  );
}
