"use client";
import { useEffect, useState } from "react";
import { FlaskConical, Grid3x3, Info, Play, Skull, TriangleAlert } from "lucide-react";
import type { BacktestResult, BacktestSummary } from "@/lib/types";
import type { BacktestStatsView } from "@/lib/server/backtest-stats";
import { Panel } from "@/components/Attribution";
import { EquityChart } from "@/components/Charts";
import ReceiptButton from "@/components/ReceiptButton";
import { ActionButton, FormField, MetaLine, PageHeader, TONE, signTone } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BACKTEST_GRID, PRECOMPUTED_NOTE, exitRuleLabel, nearestExit } from "@/lib/backtest-grid";
import { cn } from "@/lib/utils";

// Defaults = the representative setting of scripts/graveyard-story.ts (data/models/story-latest.json).
const DEFAULTS = { minVolume24hUsd: 20000, entryAgeDays: 2, holdDays: 30, tpPct: 0, slPct: 0, survivalFilter: false, survivalThreshold: 0.9 };
const MAX_SWEEP = 36;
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
  mode?: Mode;
  snapped?: Snapped;
}
interface Snapped { adjusted: string[] }
interface SweepResp { results: BacktestResult[]; dataVersion: string; modelVersion: string | null; mode?: Mode; snapped?: Snapped }
type Mode = "live" | "precomputed";
interface ModeInfo { mode: Mode; note?: string; stats?: BacktestStatsView | null }

const fmtUsd = (n: number) => `$${n >= 1000 ? `${n / 1000}k` : n}`;

async function post<T>(body: unknown): Promise<T> {
  const r = await fetch("/api/backtest", { method: "POST", body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j as T;
}
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const summary = ({ equity: _e, ...rest }: BacktestSummary) => { void _e; return rest; };
const p1 = (x: number) => `${x.toFixed(1)}%`;
const ci = (c: [number, number]) => `[${c[0] >= 0 ? "+" : ""}${c[0].toFixed(1)}, ${c[1] >= 0 ? "+" : ""}${c[1].toFixed(1)}]`;
const pv = (x: number) => (x < 0.001 ? "< 0.001" : x.toFixed(3));

/** Bootstrap intervals and multiple-testing results (scripts/stats.ts): small and plain. */
function SignificancePanel({ s }: { s: BacktestStatsView }) {
  const r = s.representative;
  const m = String(s.sweep.primaryMaxP7d);
  const f = s.sweep.filter[m];
  const fr = r.filterVsPlacebo[m];
  const g = s.sweep.gap;
  return (
    <Panel
      title="How sure are we?"
      attribution={false}
      description={`Out-of-time window from ${s.splitIso}. 95% block-bootstrap intervals (pools resampled with all their trades; "by day" = entry days resampled) and corrections for testing ${s.sweep.settings} settings.`}
    >
      <ul className="space-y-1.5 text-xs text-muted-foreground" data-testid="backtest-significance">
        <li>
          Representative setting (day {r.params.entryAgeDays}, &ge; {fmtUsd(r.params.minVolume24hUsd)} volume, hold {r.params.holdDays} days): naive{" "}
          <span className="num text-foreground">{p1(r.naive.point)}</span> {ci(r.naive.ciPool)}, honest <span className="num text-foreground">{p1(r.honest.point)}</span>{" "}
          {ci(r.honest.ciPool)}; honest minus naive {ci(r.gapCiPool)} pp.
        </li>
        <li>
          Honest below naive: in all {g.positive} settings; Reality Check p {pv(g.rcPool)} (by day {pv(g.rcDay)}); significant one by one after Romano-Wolf in{" "}
          <span className="num text-foreground">{g.rwPool}</span> of {s.sweep.settings} ({g.rwDay} by day), many settings have few naive trades.
        </li>
        <li>
          Survival filter (maxP7d {m}) vs a random filter with the same keep rate: ahead in {f.positive} of {s.sweep.settings} settings, Reality Check p{" "}
          <span className="num text-foreground">{pv(f.rcPool)}</span> (by day {pv(f.rcDay)}); significant one by one after Romano-Wolf in{" "}
          <span className="num text-foreground">{f.rwPool}</span> ({f.rwDay} by day). At the representative setting the difference is {ci(fr.ciPool)} pp (p {pv(fr.pPool)}): not significant.
        </li>
        {Object.entries(s.sweep.filter)
          .filter(([k]) => k !== m)
          .map(([k, v]) => (
            <li key={k}>
              maxP7d {k}: Reality Check p {pv(v.rcPool)} (by day {pv(v.rcDay)}), {v.rwPool} settings after Romano-Wolf ({v.rwDay} by day).
            </li>
          ))}
      </ul>
    </Panel>
  );
}

function LedgerCard({ title, subtitle, s, accent }: { title: string; subtitle: string; s: BacktestSummary; accent: "naive" | "honest" }) {
  const rows: [string, string][] = [
    ["Max drawdown", p1(s.maxDrawdownPct)],
    ["CVaR 95", p1(s.cvar95Pct)],
    ["Win rate", p1(s.winRatePct)],
    ["Trades in pools dead by end of data", p1(s.graveyardTradesPct ?? 0)],
    ["Trades where the pool died before exit", p1(s.deadTradesPct)],
    ["Average trade", p1(s.avgTradeReturnPct ?? 0)],
    ["Trades", String(s.trades)],
  ];
  const honest = accent === "honest";
  return (
    <div className={cn("min-w-0 rounded-2xl border", honest ? "border-brand/30 bg-brand/[0.05]" : "border-pink/20 bg-pink/[0.04]")}>
      <div className="flex items-center gap-2.5 px-4 pt-4">
        <svg width={22} height={8} aria-hidden className="shrink-0">
          <line x1={2} x2={20} y1={4} y2={4} stroke={honest ? "var(--chart-1)" : "var(--chart-2)"} strokeWidth={2.5} strokeLinecap="round" strokeDasharray={honest ? undefined : "6 4"} />
        </svg>
        <h3 className="text-sm font-bold">{title}</h3>
      </div>
      <div className="px-4 pt-3">
        <div className="text-xs text-muted-foreground">Total return · {subtitle}</div>
        <div className={cn("num mt-1 text-4xl font-semibold tracking-tight", TONE[signTone(s.totalReturnPct)])}>{p1(s.totalReturnPct)}</div>
      </div>
      <dl className="mt-3 px-4 pb-3 text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-baseline justify-between gap-3 border-t py-2 first:border-t-0">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="num text-right">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function GapTile({ naive, honest }: { naive: number; honest: number }) {
  const gap = naive - honest;
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl border border-danger/25 bg-danger/[0.06] p-4 text-center" role="group" aria-label="Graveyard effect">
      <span className="flex size-10 items-center justify-center rounded-xl border border-danger/20 bg-danger/10 text-danger"><Skull className="size-5" aria-hidden /></span>
      <div className="mt-2 text-xs font-semibold text-danger">Graveyard effect</div>
      <div className="num mt-2 text-4xl font-semibold tracking-tight text-foreground">{gap >= 0 ? "+" : "−"}{Math.abs(gap).toFixed(1)}<span className="ml-1 text-base text-muted-foreground">pp</span></div>
      <p className="mt-2 text-xs leading-relaxed text-foreground/80">
        {gap >= 0
          ? `Counting only survivors and ignoring costs overstates the return by ${gap.toFixed(1)} percentage points.`
          : `The honest ledger beats the naive one by ${(-gap).toFixed(1)} percentage points here.`}
      </p>
    </div>
  );
}

export default function BacktestPage() {
  const [p, setP] = useState(DEFAULTS);
  const [sweep, setSweep] = useState({ tp: "30,50,100", sl: "10,20,30", hold: "7,14" });
  const [res, setRes] = useState<RunResp | null>(null);
  const [grid, setGrid] = useState<SweepResp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "run" | "sweep">(null);
  const [tab, setTab] = useState("single");
  const [mode, setMode] = useState<ModeInfo | null>(null);
  const [swPre, setSwPre] = useState<{ exits: string[]; hold: number[] }>({ exits: BACKTEST_GRID.exits.map((e) => e.id), hold: [7, 14] });
  const pre = mode?.mode === "precomputed";

  useEffect(() => {
    fetch("/api/backtest").then((r) => (r.ok ? r.json() : null)).then((j: ModeInfo | null) => j && setMode(j)).catch(() => {});
  }, []);

  const sel = (k: "minVolume24hUsd" | "entryAgeDays" | "holdDays", values: readonly number[], fmt: (n: number) => string = String) => (
    <NativeSelect id={`bt-${k}`} className="num w-full" value={String(p[k])} onChange={(e) => setP({ ...p, [k]: Number(e.target.value) })}>
      {values.map((v) => <NativeSelectOption key={v} value={v}>{fmt(v)}</NativeSelectOption>)}
    </NativeSelect>
  );
  const exitId = nearestExit(p.tpPct, p.slPct).id;
  const toggle = <T,>(xs: T[], x: T) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);

  const num = (k: keyof typeof DEFAULTS, opts: { step?: number; min?: number; max?: number } = {}) => (
    <Input id={`bt-${k}`} className="num" type="number" inputMode="decimal" {...opts} value={Number(p[k])} onChange={(e) => setP({ ...p, [k]: Number(e.target.value) })} />
  );

  const combos = pre ? swPre.exits.length * swPre.hold.length : list(sweep.tp).length * list(sweep.sl).length * list(sweep.hold).length;
  const sweepErr = combos === 0
    ? (pre ? "Pick at least one exit rule and one hold period." : "Each list needs at least one number.")
    : combos > MAX_SWEEP ? `${combos} combinations; the maximum is ${MAX_SWEEP}.` : null;

  async function go() {
    setBusy("run"); setErr(null);
    try { setRes(await post<RunResp>(p)); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setBusy(null);
  }
  async function goSweep() {
    if (sweepErr) return;
    setBusy("sweep"); setErr(null);
    try {
      const spec = pre ? { exits: swPre.exits, holdDays: swPre.hold } : { tpPct: list(sweep.tp), slPct: list(sweep.sl), holdDays: list(sweep.hold) };
      setGrid(await post<SweepResp>({ ...p, sweep: spec }));
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setBusy(null);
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
    params: { ui: p, sweep: pre ? swPre : sweep },
    dataVersion: grid!.dataVersion,
    modelVersion: grid!.modelVersion ?? "none (no survival filter)",
    result: grid!.results.map((r) => ({ params: r.params, naive: summary(r.naive), honest: summary(r.honest) })),
  });
  const bestHonest = grid ? Math.max(...grid.results.map((g) => g.honest.totalReturnPct)) : null;

  return (
    <div className="space-y-6">
      <PageHeader
        icon={FlaskConical}
        title="Graveyard Backtester"
        description="Same strategy, two ledgers: one that only sees pools that survived and pays no costs, and an honest one that includes the graveyard, fees and price impact."
      />

      <Panel title="Strategy parameters" attribution={false} description="Buy new Solana pools at a given age and volume, hold, exit on take profit, stop loss or time.">
        {pre && (
          <Alert variant="info" className="mb-4">
            <Info aria-hidden />
            <AlertTitle>Hosted mode: fixed parameter grid</AlertTitle>
            <AlertDescription className="text-xs">
              {mode?.note ?? PRECOMPUTED_NOTE} Raw CoinGecko price series are not redistributed, so the hosted backtester serves
              results computed offline for the values below ({BACKTEST_GRID.entryAgeDays.length * BACKTEST_GRID.minVolume24hUsd.length * BACKTEST_GRID.holdDays.length * BACKTEST_GRID.exits.length} settings,
              with and without the survival filter). Same code and numbers as a local live run.
            </AlertDescription>
          </Alert>
        )}
        {pre ? (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <FormField id="bt-minVolume24hUsd" label="Min 24h volume at entry (USD)">{sel("minVolume24hUsd", BACKTEST_GRID.minVolume24hUsd, fmtUsd)}</FormField>
            <FormField id="bt-entryAgeDays" label="Entry age (days)">{sel("entryAgeDays", BACKTEST_GRID.entryAgeDays)}</FormField>
            <FormField id="bt-holdDays" label="Hold (days)">{sel("holdDays", BACKTEST_GRID.holdDays)}</FormField>
            <FormField id="bt-exit" label="Exit rule">
              <NativeSelect id="bt-exit" className="w-full" value={exitId} onChange={(e) => {
                const x = BACKTEST_GRID.exits.find((g) => g.id === e.target.value)!;
                setP({ ...p, tpPct: x.tpPct, slPct: x.slPct });
              }}>
                {BACKTEST_GRID.exits.map((x) => <NativeSelectOption key={x.id} value={x.id}>{x.label}</NativeSelectOption>)}
              </NativeSelect>
            </FormField>
            <FormField id="bt-survivalThreshold" label="Min 7d survival" hint="Used when the filter is on">
              <NativeSelect id="bt-survivalThreshold" className="num w-full" value={String(p.survivalThreshold)} onChange={(e) => setP({ ...p, survivalThreshold: Number(e.target.value) })}>
                {BACKTEST_GRID.survivalThreshold.map((v) => <NativeSelectOption key={v} value={v}>{v}</NativeSelectOption>)}
              </NativeSelect>
            </FormField>
            <div className="col-span-2 md:col-span-3 flex items-start gap-3 rounded-2xl border bg-surface p-2.5">
              <Switch id="survival-filter" checked={p.survivalFilter} onCheckedChange={(c) => setP({ ...p, survivalFilter: c })} className="mt-0.5" />
              <div className="min-w-0">
                <Label htmlFor="survival-filter" className="text-sm">Survival filter</Label>
                <p className="mt-0.5 text-xs text-muted-foreground">Skip entries whose model 7-day survival is below the threshold. Trains on the first 70% of the timeline only.</p>
              </div>
            </div>
          </div>
        ) : (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <FormField id="bt-minVolume24hUsd" label="Min 24h volume at entry (USD)">{num("minVolume24hUsd", { min: 0, step: 1000 })}</FormField>
          <FormField id="bt-entryAgeDays" label="Entry age (days)">{num("entryAgeDays", { min: 0 })}</FormField>
          <FormField id="bt-holdDays" label="Hold (days)">{num("holdDays", { min: 1 })}</FormField>
          <FormField id="bt-tpPct" label="Take profit (%)" hint="0 = off">{num("tpPct", { min: 0 })}</FormField>
          <FormField id="bt-slPct" label="Stop loss (%)" hint="0 = off">{num("slPct", { min: 0 })}</FormField>
          <FormField id="bt-survivalThreshold" label="Min 7d survival (0-1)" hint="Used when the filter is on">{num("survivalThreshold", { min: 0, max: 1, step: 0.05 })}</FormField>
          <div className="col-span-2 flex items-start gap-3 rounded-2xl border bg-surface p-2.5">
            <Switch id="survival-filter" checked={p.survivalFilter} onCheckedChange={(c) => setP({ ...p, survivalFilter: c })} className="mt-0.5" />
            <div className="min-w-0">
              <Label htmlFor="survival-filter" className="text-sm">Survival filter</Label>
              <p className="mt-0.5 text-xs text-muted-foreground">Skip entries whose model 7-day survival is below the threshold. Trains on the first 70% of the timeline only.</p>
            </div>
          </div>
        </div>
        )}

        <Alert variant="info" className="mt-4">
          <Info aria-hidden />
          <AlertDescription className="text-xs">
            Each trade uses 10% of current equity; honest mode pays the pool fee and price impact on entry and exit, from a per-DEX cost model calibrated on live Jupiter quotes (exact curve for pump.fun).
            With the survival filter on, the model is trained only on the first 70% of the data timeline and trades start after that
            split, so results cover a shorter window. The filter&apos;s model and honest-mode death exits are point-in-time: no snapshot
            security or liquidity inputs, and a pool is sold when the death rule fires on the data known then (docs/METHODOLOGY.md).
            Costs still use a reserve proxy anchored at the end of the data. A same-window unfiltered baseline is shown for comparison.
            Fewer trades also means fewer costs: compare against a random filter of the same size before crediting the model
            (scripts/graveyard-story.ts does).
          </AlertDescription>
        </Alert>

        <Tabs value={tab} onValueChange={setTab} className="mt-4">
          <TabsList>
            <TabsTrigger value="single"><Play aria-hidden />Single run</TabsTrigger>
            <TabsTrigger value="sweep"><Grid3x3 aria-hidden />Parameter sweep</TabsTrigger>
          </TabsList>
          <TabsContent value="single" className="pt-2">
            <ActionButton size="lg" busy={busy === "run"} busyLabel="Running…" disabled={busy !== null} onClick={go} icon={Play}>Run backtest</ActionButton>
          </TabsContent>
          <TabsContent value="sweep" className="space-y-3 pt-2">
            {pre ? (
              <>
                <p className="text-xs text-muted-foreground">Every combination of the checked exit rules and hold periods, read from the precomputed grid. Other parameters come from above.</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <fieldset className="space-y-2 rounded-2xl border p-2.5">
                    <legend className="px-1 text-xs text-muted-foreground">Exit rules</legend>
                    {BACKTEST_GRID.exits.map((x) => (
                      <div key={x.id} className="flex items-center gap-2">
                        <Checkbox id={`sw-exit-${x.id}`} checked={swPre.exits.includes(x.id)} onCheckedChange={() => setSwPre({ ...swPre, exits: toggle(swPre.exits, x.id) })} />
                        <Label htmlFor={`sw-exit-${x.id}`} className="text-sm font-normal">{x.label}</Label>
                      </div>
                    ))}
                  </fieldset>
                  <fieldset className="space-y-2 rounded-2xl border p-2.5">
                    <legend className="px-1 text-xs text-muted-foreground">Hold days</legend>
                    {BACKTEST_GRID.holdDays.map((h) => (
                      <div key={h} className="flex items-center gap-2">
                        <Checkbox id={`sw-hold-${h}`} checked={swPre.hold.includes(h)} onCheckedChange={() => setSwPre({ ...swPre, hold: toggle(swPre.hold, h).sort((a, b) => a - b) })} />
                        <Label htmlFor={`sw-hold-${h}`} className="num text-sm font-normal">{h} days</Label>
                      </div>
                    ))}
                  </fieldset>
                </div>
              </>
            ) : (
              <>
            <p className="text-xs text-muted-foreground">Comma-separated values; every combination runs (max {MAX_SWEEP}). Other parameters come from above.</p>
            <div className="grid gap-3 sm:grid-cols-3">
              <FormField id="sw-tp" label="Take profit %"><Input id="sw-tp" className="num" value={sweep.tp} onChange={(e) => setSweep({ ...sweep, tp: e.target.value })} aria-invalid={!!sweepErr} /></FormField>
              <FormField id="sw-sl" label="Stop loss %"><Input id="sw-sl" className="num" value={sweep.sl} onChange={(e) => setSweep({ ...sweep, sl: e.target.value })} aria-invalid={!!sweepErr} /></FormField>
              <FormField id="sw-hold" label="Hold days"><Input id="sw-hold" className="num" value={sweep.hold} onChange={(e) => setSweep({ ...sweep, hold: e.target.value })} aria-invalid={!!sweepErr} /></FormField>
            </div>
              </>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <ActionButton size="lg" busy={busy === "sweep"} busyLabel="Sweeping…" disabled={busy !== null || !!sweepErr} onClick={goSweep} icon={Grid3x3}>Run sweep</ActionButton>
              <span className={cn("text-xs", sweepErr ? "text-danger" : "text-muted-foreground")} role={sweepErr ? "alert" : undefined}>
                {sweepErr ?? `${combos} combination${combos === 1 ? "" : "s"}`}
              </span>
            </div>
          </TabsContent>
        </Tabs>
        {err && (
          <Alert variant="destructive" className="mt-3">
            <TriangleAlert aria-hidden />
            <AlertTitle>Backtest failed</AlertTitle>
            <AlertDescription>{err}</AlertDescription>
          </Alert>
        )}
      </Panel>

      {busy === "run" && !res && tab === "single" && (
        <div className="space-y-3" aria-busy="true" aria-label="Running backtest">
          <div className="grid gap-3 lg:grid-cols-[1fr_220px_1fr]"><Skeleton className="h-72" /><Skeleton className="h-72" /><Skeleton className="h-72" /></div>
          <Skeleton className="h-72" />
        </div>
      )}

      {tab === "single" && res && (
        <Panel title="Naive vs Honest" description="Equity starts at 1.00; each ledger runs the same entries.">
          <div className={cn("space-y-4 transition-opacity", busy && "opacity-60")}>
            <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_220px_minmax(0,1fr)]">
              <LedgerCard title="Naive (survivors only, no costs)" subtitle="what most backtests report" s={res.result.naive} accent="naive" />
              <GapTile naive={res.result.naive.totalReturnPct} honest={res.result.honest.totalReturnPct} />
              <LedgerCard title="Honest (with graveyard + costs)" subtitle="what you would have earned" s={res.result.honest} accent="honest" />
            </div>
            <EquityChart series={[
              { name: "Naive", color: "var(--chart-2)", dash: "6 4", data: res.result.naive.equity.map((e) => ({ t: e.t, v: e.v / 10_000 })) },
              { name: "Honest", color: "var(--chart-1)", dash: "", data: res.result.honest.equity.map((e) => ({ t: e.t, v: e.v / 10_000 })) },
            ]} />
            {res.snapped && res.snapped.adjusted.length > 0 && (
              <Alert variant="warning">
                <TriangleAlert aria-hidden />
                <AlertDescription className="text-xs">
                  Snapped to the nearest precomputed grid point: {res.snapped.adjusted.join("; ")}. {PRECOMPUTED_NOTE}
                </AlertDescription>
              </Alert>
            )}
            {(res.baseline || res.split) && (
              <Alert variant="info">
                <Info aria-hidden />
                <AlertDescription className="space-y-1 text-xs">
                  {res.baseline && (
                    <p>
                      Same window without the survival filter: honest {res.baseline.honest.totalReturnPct.toFixed(1)}% over {res.baseline.honest.trades} trades,
                      {" "}{(res.baseline.honest.graveyardTradesPct ?? 0).toFixed(1)}% in pools dead by end of data. With the filter: honest {res.result.honest.totalReturnPct.toFixed(1)}% over {res.result.honest.trades} trades.
                    </p>
                  )}
                  {res.split && <p>Model trained on data up to {day(res.split.splitT)} ({res.split.trainedOn} observations); trades start after it.</p>}
                </AlertDescription>
              </Alert>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <MetaLine>
                snapshot data version: {res.dataVersion}{res.result.universeVersion ? ` · backtest universe: ${res.result.universeVersion.slice(0, 12)}` : ""}{res.modelVersion ? ` · model: ${res.modelVersion}` : ""} · {res.mode === "precomputed" ? "precomputed grid" : `${res.elapsedMs} ms`}
              </MetaLine>
              <ReceiptButton build={receipt} />
            </div>
          </div>
        </Panel>
      )}

      {tab === "single" && res && res.trades.honest.shown.length > 0 && (
        <Panel title={`Honest trades (${res.trades.honest.shown.length} of ${res.trades.honest.total} shown)`} description="Sorted worst first.">
          <div className="max-h-96 overflow-auto rounded-2xl border">
            <Table className="text-xs">
              <TableHeader className="sticky top-0 z-10 bg-card">
                <TableRow>
                  <TableHead>Pool</TableHead><TableHead>Entry</TableHead><TableHead>Exit</TableHead><TableHead>Reason</TableHead>
                  <TableHead>Died in trade</TableHead><TableHead>Dead by end</TableHead><TableHead className="text-right">Return %</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {[...res.trades.honest.shown].sort((a, b) => a.returnPct - b.returnPct).map((t, i) => (
                  <TableRow key={i}>
                    <TableCell className="max-w-56 truncate font-medium" title={t.name}>{t.name}</TableCell>
                    <TableCell className="num">{day(t.entryT)}</TableCell>
                    <TableCell className="num">{day(t.exitT)}</TableCell>
                    <TableCell className="text-muted-foreground">{t.exitReason}</TableCell>
                    <TableCell>{t.poolDied ? <Badge variant="danger"><Skull aria-hidden />yes</Badge> : <span className="text-muted-foreground">-</span>}</TableCell>
                    <TableCell>{t.poolDeadByEnd ? <Badge variant="warning">yes</Badge> : <span className="text-muted-foreground">-</span>}</TableCell>
                    <TableCell className={cn("num text-right font-medium", TONE[signTone(t.returnPct)])}>{t.returnPct.toFixed(1)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </Panel>
      )}

      {tab === "sweep" && busy === "sweep" && !grid && <Skeleton className="h-72" aria-busy="true" aria-label="Running sweep" />}

      {tab === "sweep" && grid && (
        <Panel title="Sweep results (total return %)" description="Best honest result is marked. Gap = naive minus honest, in percentage points.">
          <div className="overflow-auto rounded-2xl border">
            <Table className="text-xs">
              <TableHeader>
                <TableRow><TableHead>Params</TableHead><TableHead className="text-right">Naive</TableHead><TableHead className="text-right">Honest</TableHead><TableHead className="text-right">Gap</TableHead><TableHead className="text-right">Trades</TableHead></TableRow>
              </TableHeader>
              <TableBody>
                {grid.results.map((g, i) => {
                  const best = g.honest.totalReturnPct === bestHonest;
                  return (
                    <TableRow key={i} className={cn(best && "bg-brand/5")}>
                      <TableCell className="num">
                        {exitRuleLabel(g.params)} / hold {String(g.params.holdDays)}d
                        {best && <Badge variant="outline" className="ml-2 border-brand/40 text-brand">best honest</Badge>}
                      </TableCell>
                      <TableCell className={cn("num text-right", TONE[signTone(g.naive.totalReturnPct)])}>{g.naive.totalReturnPct.toFixed(1)}</TableCell>
                      <TableCell className={cn("num text-right font-medium", TONE[signTone(g.honest.totalReturnPct)])}>{g.honest.totalReturnPct.toFixed(1)}</TableCell>
                      <TableCell className="num text-right text-muted-foreground">{(g.naive.totalReturnPct - g.honest.totalReturnPct).toFixed(1)}</TableCell>
                      <TableCell className="num text-right">{g.honest.trades}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          <div className="mt-3 flex justify-end"><ReceiptButton build={sweepReceipt} label="Write sweep receipt" /></div>
        </Panel>
      )}

      {mode?.stats && <SignificancePanel s={mode.stats} />}
    </div>
  );
}
