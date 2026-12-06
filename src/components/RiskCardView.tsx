"use client";
import { useState } from "react";
import { ChevronDown, CircleCheck, OctagonX, TriangleAlert, type LucideIcon } from "lucide-react";
import type { RiskCard } from "@/lib/types";
import { Stat } from "@/components/kit";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

const pct = (x: number, d = 2) => `${(x * 100).toFixed(d)}%`;
const usd = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

type Verdict = RiskCard["verdict"];
export const VERDICT: Record<Verdict, { label: string; icon: LucideIcon; variant: "success" | "warning" | "danger"; text: string; box: string; summary: string }> = {
  ok: { label: "OK", icon: CircleCheck, variant: "success", text: "text-success", box: "border-success/40 bg-success/10", summary: "Death risk and price impact are under the caution thresholds." },
  caution: { label: "CAUTION", icon: TriangleAlert, variant: "warning", text: "text-warning", box: "border-warning/40 bg-warning/10", summary: "Elevated death risk or price impact, or the size is above the death-aware max." },
  block: { label: "BLOCK", icon: OctagonX, variant: "danger", text: "text-danger", box: "border-destructive/50 bg-destructive/10", summary: "Death risk or price impact is above the block threshold." },
};

/** Verdict as a badge: icon + text label, never color alone. */
export function VerdictBadge({ verdict, className }: { verdict: Verdict; className?: string }) {
  const v = VERDICT[verdict];
  const Icon = v.icon;
  return (
    <Badge variant={v.variant} className={cn("h-6 rounded-md px-2 font-mono text-xs tracking-wide", className)}>
      <Icon aria-hidden />
      {v.label}
    </Badge>
  );
}

function level(p: number): { label: string; bar: string; text: string } {
  if (p > 0.5) return { label: "high", bar: "bg-destructive", text: "text-danger" };
  if (p > 0.2) return { label: "elevated", bar: "bg-warning", text: "text-warning" };
  return { label: "low", bar: "bg-success", text: "text-success" };
}

function DeathBar({ label, p }: { label: string; p: number }) {
  const l = level(p);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-muted-foreground">{label}</span>
        <span className="flex items-baseline gap-2">
          <span className={cn("text-[11px]", l.text)}>{l.label}</span>
          <span className="num text-sm font-semibold text-foreground">{pct(p)}</span>
        </span>
      </div>
      <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-muted" role="img" aria-label={`${label}: ${pct(p)}, ${l.label}`}>
        <div className={cn("h-full rounded-full transition-[width] duration-500", l.bar)} style={{ width: `${Math.max(0.5, Math.min(100, p * 100))}%` }} />
      </div>
    </div>
  );
}

export default function RiskCardView({ card, children }: { card: RiskCard; children?: React.ReactNode }) {
  const v = VERDICT[card.verdict];
  const Icon = v.icon;
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-4">
      <div className={cn("flex items-start gap-3 rounded-md border p-3", v.box)} role="status">
        <Icon className={cn("mt-0.5 size-6 shrink-0", v.text)} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className={cn("font-mono text-base font-semibold tracking-wide", v.text)}>{`Verdict: ${v.label}`}</span>
            <span className="text-sm text-foreground/90">
              {card.pool.name} <span className="text-muted-foreground">· {card.pool.dex}</span>
            </span>
          </div>
          <p className="mt-0.5 text-xs text-foreground/80">{v.summary}</p>
        </div>
      </div>

      <div>
        <h3 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Probability the pool dies within</h3>
        <div className="grid gap-3 sm:grid-cols-3">
          <DeathBar label="1 day" p={card.death.p1d} />
          <DeathBar label="7 days" p={card.death.p7d} />
          <DeathBar label="30 days" p={card.death.p30d} />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <Stat label="Reserve" value={usd(card.pool.reserveUsd)} />
        <Stat label="Slippage (size)" value={`${card.slippagePct.toFixed(3)}%`} />
        <Stat label="Price impact" value={`${card.priceImpactPct.toFixed(3)}%`} />
        <Stat label="Fee" value={`${card.feePct}%`} />
        <Stat label="Max size (death-aware)" value={usd(card.maxSizeUsd)} className="col-span-2" />
      </div>

      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="flex items-center gap-1.5 rounded-sm text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} aria-hidden />
          {open ? "Hide details" : "Show details"}
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-2 space-y-3 rounded-md border bg-background/40 p-3 text-xs">
          <dl className="grid gap-x-4 gap-y-1.5 sm:grid-cols-[max-content_1fr]">
            <dt className="text-muted-foreground">Pool address</dt><dd className="num break-all">{card.pool.address}</dd>
            <dt className="text-muted-foreground">Data version</dt><dd className="num break-all">{card.dataVersion}</dd>
            <dt className="text-muted-foreground">Model version</dt><dd className="num break-all">{card.modelVersion}</dd>
          </dl>
          {children}
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
