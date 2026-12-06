"use client";
import { useEffect, useRef, useState } from "react";
import { Info, TriangleAlert } from "lucide-react";
import type { SurvivalPoint } from "@/lib/types";
import { Panel } from "@/components/Attribution";
import { STRATA_COLORS, SurvivalChart, type Curve } from "@/components/Charts";
import { MetaLine } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

interface KmSummary { n: number; events: number; medianDays: number | null; S7?: number; S30?: number; S90?: number; S365?: number }
interface SurvivalResp {
  points: SurvivalPoint[];
  overall: { summary: KmSummary } | null;
  strata: Record<string, Record<string, { points: SurvivalPoint[]; summary?: KmSummary }>>;
  kmNote: string | null;
  metrics: unknown;
  dataVersion: string;
  modelVersion: string | null;
  pools: number;
  snapshot: string;
}

/** Human labels for the stratifiers the model file ships with; unknown ones show their key. */
const KIND_LABEL: Record<string, string> = {
  none: "All pools",
  liquidityProxyDay1: "Day-1 liquidity",
  volumeDay1: "Day-1 volume",
  mintRenounced: "Mint renounced",
  poolType: "Pool type",
  creationYear: "Launch year",
};
const kindLabel = (k: string) => KIND_LABEL[k] ?? k;
/** Group keys carry a sort prefix ("a:<$10k"); hide it. */
const groupLabel = (g: string) => g.replace(/^[a-z]:/, "").replace(/_/g, " ");
const pct = (x: number | undefined) => (x === undefined ? "–" : `${Math.round(x * 100)}%`);

/** Pill segmented control (radio group): arrow keys move the selection, one tab stop. */
function Segmented({ value, options, onChange, label }: { value: string; options: string[]; onChange: (v: string) => void; label: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  function onKey(e: React.KeyboardEvent, i: number) {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const j = (i + d + options.length) % options.length;
    onChange(options[j]);
    refs.current[j]?.focus();
  }
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap gap-1 rounded-full border bg-surface p-1">
      {options.map((o, i) => {
        const on = o === value;
        return (
          <button
            key={o}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(o)}
            onKeyDown={(e) => onKey(e, i)}
            className={cn(
              "h-8 rounded-full px-3.5 text-[13px] font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-200 ease-(--ease-out) outline-none focus-visible:ring-2 focus-visible:ring-ring",
              on ? "bg-primary bg-primary-gradient text-primary-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_4px_16px_-6px_var(--primary)]" : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {kindLabel(o)}
          </button>
        );
      })}
    </div>
  );
}

function MiniStat({ label, value, tone }: { label: string; value: string; tone?: "good" | "bad" }) {
  return (
    <div className={cn("rounded-2xl border px-4 py-3", tone === "good" ? "border-success/25 bg-success/[0.06]" : tone === "bad" ? "border-danger/25 bg-danger/[0.06]" : "bg-surface")}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("num mt-1 text-lg font-semibold tracking-tight sm:text-xl", tone === "good" ? "text-success" : tone === "bad" ? "text-danger" : "text-foreground")}>{value}</div>
    </div>
  );
}

export default function SurvivalPanel() {
  const [d, setD] = useState<SurvivalResp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [kind, setKind] = useState<string>("none");
  useEffect(() => {
    fetch("/api/survival")
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
        setD(j);
      })
      .catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  }, []);
  const kinds = d ? Object.keys(d.strata) : [];
  const groups = d && kind !== "none" ? d.strata[kind] ?? {} : {};
  const curves: Curve[] = Object.entries(groups).map(([name, g], i) => ({ name: groupLabel(name), points: g.points, color: STRATA_COLORS[i % STRATA_COLORS.length] }));
  const sum = d?.overall?.summary;
  return (
    <Panel
      title="Survival curve S(t), Kaplan–Meier"
      description="Share of pools still alive at each age. A pool dies when trading stops for 14+ days or its price falls 95% from the peak and never recovers."
      contentClassName="pt-1"
    >
      {err && (
        <Alert variant="destructive">
          <TriangleAlert aria-hidden />
          <AlertTitle>Survival data unavailable</AlertTitle>
          <AlertDescription>{err}</AlertDescription>
        </Alert>
      )}
      {!d && !err && (
        <div className="space-y-4" aria-busy="true" aria-label="Loading survival curve">
          <Skeleton className="h-10 w-full max-w-2xl rounded-full" />
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[74px] rounded-2xl" />)}</div>
          <Skeleton className="h-[340px] w-full" />
        </div>
      )}
      {d && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm text-muted-foreground max-sm:hidden" aria-hidden>Stratify by</span>
            <div className="hidden sm:block">
              <Segmented value={kind} options={["none", ...kinds]} onChange={setKind} label="Stratify by" />
            </div>
            <div className="w-full space-y-1.5 sm:hidden">
              <Label htmlFor="strata" className="text-xs text-muted-foreground">Stratify by</Label>
              <NativeSelect id="strata" value={kind} onChange={(e) => setKind(e.target.value)} className="w-full">
                {["none", ...kinds].map((k) => <NativeSelectOption key={k} value={k}>{kindLabel(k)}</NativeSelectOption>)}
              </NativeSelect>
            </div>
          </div>
          {sum && (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <MiniStat label="Median lifespan" value={sum.medianDays ? `${Math.round(sum.medianDays)} days` : "–"} />
              <MiniStat label="Alive at day 30" value={pct(sum.S30)} tone="good" />
              <MiniStat label="Alive at day 365" value={pct(sum.S365)} tone="bad" />
              <MiniStat label="Deaths observed" value={`${sum.events.toLocaleString("en-US")} of ${sum.n.toLocaleString("en-US")}`} />
            </div>
          )}
          <SurvivalChart points={d.points} curves={curves} />
          {kind === "liquidityProxyDay1" && d.kmNote && (
            <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
              <Info className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
              {d.kmNote}
            </p>
          )}
          <MetaLine>
            {d.pools.toLocaleString("en-US")} Solana pools · snapshot {d.snapshot} · data {d.dataVersion.slice(0, 12)}
            {d.modelVersion ? ` · model ${d.modelVersion}` : ""}
          </MetaLine>
        </div>
      )}
    </Panel>
  );
}
