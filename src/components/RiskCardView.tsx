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
  ok: { label: "OK", icon: CircleCheck, variant: "success", text: "text-success", box: "border-success/30 bg-success/[0.06]", summary: "Death risk, price impact and all-in cost are under the caution thresholds." },
  caution: { label: "CAUTION", icon: TriangleAlert, variant: "warning", text: "text-warning", box: "border-warning/30 bg-warning/[0.06]", summary: "Elevated death risk, price impact or all-in cost, a silent pool, or the size is above the death-aware max." },
  block: { label: "BLOCK", icon: OctagonX, variant: "danger", text: "text-danger", box: "border-danger/30 bg-danger/[0.06]", summary: "The pool is already dead, or death risk, price impact or all-in cost is above the block threshold." },
};

/**
 * "Model vs Jupiter": the executable Jupiter impact next to the calibrated model estimate and its band. Shown right under the
 * verdict; when Jupiter is unavailable a compact line says why and that the verdict uses the model.
 */
export function ModelVsJupiter({ card }: { card: RiskCard }) {
  const m = card.modelCost!;
  const j = card.jupiter;
  const band = `${m.impactBandPct[0].toFixed(2)}-${m.impactBandPct[1].toFixed(2)}%`;
  const lvl = `${Math.round(m.bandLevel * 100)}%`;
  const how =
    m.depthModel === "pool-anchored"
      ? `${m.family} curve scaled through a Jupiter quote on this pool`
      : m.depthModel === "pump-curve"
        ? "exact pump.fun bonding curve"
        : `${m.family}${m.familyFit ? "" : ", global fallback"}, from TVL`;
  const t = card.tokenCost ?? null;
  const tBand = t ? `${t.impactBandPct[0].toFixed(2)}-${t.impactBandPct[1].toFixed(2)}%` : "";
  const tLabel = t ? `Token-wide impact (all ${t.venues} pool${t.venues === 1 ? "" : "s"})` : "";
  const l = card.learnedCost ?? null;
  const lBand = l ? `${l.impactBandPct[0].toFixed(2)}-${l.impactBandPct[1].toFixed(2)}%` : "";
  const lDepth = l ? `effective depth ${l.depthMultiple.toFixed(2)}x the deepest pool (${l.deepestDex}, ${usd(l.deepestReserveUsd)})` : "";
  // Which estimate the divergence flag and the fallback use.
  const basis = card.modelBasis ?? "single-pool";
  if (!j) {
    return (
      <section aria-labelledby="mvj-title" className="rounded-2xl border border-dashed bg-surface px-4 py-3 text-xs" data-testid="model-vs-jupiter">
        <h3 id="mvj-title" className="inline font-medium text-foreground">Model vs Jupiter: </h3>
        <span className="text-muted-foreground" data-testid="jupiter-unavailable">
          Jupiter unavailable ({card.jupiterUnavailableReason ?? "no live quote"}).{" "}
          {l && basis === "learned-depth" ? (
            <>
              The verdict uses the learned-depth estimate <span className="num text-foreground" data-testid="learned-depth-impact">{l.priceImpactPct.toFixed(3)}%</span> impact
              ({Math.round(l.bandLevel * 100)}% band {lBand}; {lDepth}); single-pool model <span className="num text-foreground">{m.priceImpactPct.toFixed(3)}%</span>
              {t ? `; token-wide ${t.priceImpactPct.toFixed(3)}%` : ""}.
            </>
          ) : t && basis === "token-wide" ? (
            <>
              The verdict uses the token-wide estimate <span className="num text-foreground" data-testid="token-wide-impact">{t.priceImpactPct.toFixed(3)}%</span> impact
              (all {t.venues} pools; {Math.round(t.bandLevel * 100)}% band {tBand}); single-pool model{" "}
              <span className="num text-foreground">{m.priceImpactPct.toFixed(3)}%</span> ({lvl} band {band}; {how}).
            </>
          ) : (
            <>
              The verdict uses the single-pool model estimate <span className="num text-foreground">{m.priceImpactPct.toFixed(3)}%</span> impact ({lvl} band {band}; {how})
              {t ? <>; token-wide <span className="num text-foreground" data-testid="token-wide-impact">{t.priceImpactPct.toFixed(3)}%</span> for reference</> : null}.
            </>
          )}
          {m.depthWarnings && m.depthWarnings.length > 0 && <span className="text-warning"> Depth unverified: {m.depthWarnings.join("; ")}.</span>}
        </span>
      </section>
    );
  }
  const capJ = card.costSource === "jupiter" && j.impactCapUsd != null;
  return (
    <section aria-labelledby="mvj-title" className="ring-glow relative overflow-hidden rounded-2xl border border-brand/40 bg-[color-mix(in_oklab,var(--brand)_6%,var(--surface))] p-4 before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-primary-gradient" data-testid="model-vs-jupiter">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="mvj-title" className="flex items-center gap-2 text-sm font-semibold text-foreground">
          Model vs Jupiter
          <span className="rounded-full bg-primary-gradient px-2 py-px text-[10px] leading-4 font-bold tracking-wide text-primary-foreground uppercase">Verified</span>
        </h3>
        {(basis === "learned-depth" ? j.withinLearnedBand : basis === "token-wide" ? j.withinTokenBand : j.withinModelBand) ? (
          <span className="text-xs text-success">Jupiter is inside the {basis === "learned-depth" ? "learned-depth" : basis === "token-wide" ? "token-wide" : "model's"} {lvl} band</span>
        ) : (
          <span className="text-xs text-warning">Diverges: on-chain depth differs from the {basis === "learned-depth" ? "learned-depth" : basis === "token-wide" ? "token-wide" : "TVL-based"} estimate</span>
        )}
      </div>
      <div className={cn("grid gap-3", l ? "sm:grid-cols-2 lg:grid-cols-4" : t || card.tokenCostUnavailableReason ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
        <div>
          <div className="text-xs text-muted-foreground">Jupiter impact (live quote, used for the verdict)</div>
          <div className="num text-2xl font-bold text-brand">{j.priceImpactPct.toFixed(3)}%</div>
          <div className="text-xs text-muted-foreground">
            {j.routeLabels.join(" > ") || "route n/a"}
            {j.impactMethod === "jupiter-field" ? "; Jupiter's field, incl. fees" : ""}
          </div>
        </div>
        <div>
          <div className="text-xs text-muted-foreground">Model estimate for this pool ({how})</div>
          <div className="num text-lg font-semibold text-foreground">{m.priceImpactPct.toFixed(3)}%</div>
          <div className="text-xs text-muted-foreground">
            {lvl} band {band}
          </div>
        </div>
        {!t && card.tokenCostUnavailableReason && (
          <div data-testid="token-wide-unavailable" className="text-xs text-muted-foreground">
            Token-wide impact unavailable: {card.tokenCostUnavailableReason}.
          </div>
        )}
        {t && (
          <div data-testid="token-wide">
            <div className="text-xs text-muted-foreground">{tLabel}{basis === "token-wide" ? ", the fallback" : ", reference only"}</div>
            <div className="num text-lg font-semibold text-foreground" data-testid="token-wide-impact">{t.priceImpactPct.toFixed(3)}%</div>
            <div className="text-xs text-muted-foreground">
              {Math.round(t.bandLevel * 100)}% band {tBand}
              {t.venues > 1 && t.secondaryWeight !== 1 ? ` · other pools at ${t.secondaryWeight}x their listed reserve (fitted)` : ""}
              {t.split.length > 1 ? ` · split ${t.split.map((x) => `${x.dex} ${x.sharePct.toFixed(0)}%`).join(", ")}` : ""}
            </div>
          </div>
        )}
        {l && (
          <div data-testid="learned-depth">
            <div className="text-xs text-muted-foreground">Learned depth (model v3{l.applies ? ", the fallback" : ", reference only"})</div>
            <div className="num text-lg font-semibold text-foreground" data-testid="learned-depth-impact">{l.priceImpactPct.toFixed(3)}%</div>
            <div className="text-xs text-muted-foreground">
              {Math.round(l.bandLevel * 100)}% band {lBand} · {lDepth}
            </div>
          </div>
        )}
      </div>
      <div className="mt-2 text-xs text-muted-foreground">
        Impact cap ({capJ ? `Jupiter ${j.impactCapMethod === "jupiter-search" ? "search" : "interpolated"}` : "model"}):{" "}
        <span className="num text-foreground">{usd(capJ ? j.impactCapUsd! : m.impactCapUsd)}</span> · model cap {usd(m.impactCapUsd)}
        {t ? ` · token-wide cap ${usd(t.impactCapUsd)}` : ""}
        {l ? ` · learned-depth cap ${usd(l.impactCapUsd)}` : ""} · {j.quotes} Jupiter quotes in{" "}
        {j.latencyMs} ms
      </div>
    </section>
  );
}

/** Verdict as a badge: icon + text label, never color alone. */
export function VerdictBadge({ verdict, className }: { verdict: Verdict; className?: string }) {
  const v = VERDICT[verdict];
  const Icon = v.icon;
  return (
    <Badge variant={v.variant} className={cn("h-7 rounded-full px-3 text-xs font-semibold", className)}>
      <Icon aria-hidden />
      {v.label}
    </Badge>
  );
}

function level(p: number): { label: string; bar: string; text: string } {
  // Same >= cut-offs as the verdict (block p7d >= 50%, caution p7d >= 20%).
  if (p >= 0.5) return { label: "high", bar: "bg-danger", text: "text-danger" };
  if (p >= 0.2) return { label: "elevated", bar: "bg-warning", text: "text-warning" };
  return { label: "low", bar: "bg-success", text: "text-success" };
}

function DeathBar({ label, p }: { label: string; p: number | null }) {
  if (p === null) {
    return (
      <div className="rounded-2xl border bg-surface p-4">
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="font-medium text-muted-foreground">{label}</span>
          <span className="num text-sm font-semibold text-muted-foreground">n/a</span>
        </div>
        <div className="mt-3 h-2.5 rounded-full bg-muted" role="img" aria-label={`${label}: not applicable`} />
      </div>
    );
  }
  const l = level(p);
  return (
    <div className="rounded-2xl border bg-surface p-4">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-muted-foreground">{label}</span>
        <span className="flex items-baseline gap-2">
          <span className={cn("text-[11px]", l.text)}>{l.label}</span>
          <span className="num text-sm font-semibold text-foreground">{pct(p)}</span>
        </span>
      </div>
      <div className="mt-3 h-2.5 overflow-hidden rounded-full bg-muted" role="img" aria-label={`${label}: ${pct(p)}, ${l.label}`}>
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
      <div className={cn("flex items-center gap-4 rounded-3xl border p-4 sm:p-5", v.box)} role="status">
        <span className={cn("flex size-12 shrink-0 items-center justify-center rounded-2xl bg-background/60", v.text)}>
          <Icon className="size-6" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className={cn("font-display text-xl font-bold", v.text)}>{`Verdict: ${v.label}`}</span>
            <span className="text-sm text-foreground/90">
              {card.pool.name} <span className="text-muted-foreground">· {card.pool.dex}</span>
            </span>
          </div>
          {card.verdictReasons.length > 0 ? (
            <ul className="mt-1 space-y-0.5 text-sm text-foreground/85">
              {card.verdictReasons.map((r) => <li key={r}>{r}</li>)}
            </ul>
          ) : (
            <p className="mt-1 text-sm text-foreground/80">{card.verdict === "ok" && !card.death ? "Price impact and size are under the caution thresholds (death probabilities not applicable)." : v.summary}</p>
          )}
        </div>
      </div>

      {card.modelCost && <ModelVsJupiter card={card} />}

      <div>
        <h3 className="mb-3 text-sm font-medium text-muted-foreground">Probability the pool dies within</h3>
        {card.poolState.status === "dead" && (
          <p className="mb-3 text-xs text-danger">The pool is already dead by the app&apos;s own rule; the model&apos;s numbers below describe live pools and do not apply.</p>
        )}
        {card.poolState.status === "crashed" && (
          <p className="mb-3 text-xs text-warning">
            The pool crashed more than 95% from its all-time peak and never recovered, so the app&apos;s rule counts it as dead; it still trades, so it is not
            blocked. The model was trained on pools before death, so treat the numbers below as out of sample.
          </p>
        )}
        {!card.death && (
          <p className="mb-3 text-xs text-muted-foreground">Not applicable: both sides of this pool are majors/stablecoins, and the model was trained on risky tokens only.</p>
        )}
        <div className="grid gap-3 sm:grid-cols-3">
          <DeathBar label="1 day" p={card.death?.p1d ?? null} />
          <DeathBar label="7 days" p={card.death?.p7d ?? null} />
          <DeathBar label="30 days" p={card.death?.p30d ?? null} />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Stat label="Reserve" value={usd(card.pool.reserveUsd)} />
        <Stat label="Slippage (size)" value={`${card.slippagePct.toFixed(3)}%`} hint={card.costSource === "jupiter" ? "Jupiter quote" : card.costSource === "model" ? "model estimate" : undefined} />
        <Stat label="Price impact" value={`${card.priceImpactPct.toFixed(3)}%`} hint={card.costSource === "jupiter" ? "Jupiter quote" : card.costSource === "model" ? "model estimate" : undefined} />
        <Stat label="Fee" value={`${Number(card.feePct.toFixed(3))}%`} hint={card.modelCost ? (card.modelCost.feeMeasured ? "measured on the pool" : `${card.modelCost.family} default`) : undefined} />
        <Stat
          label="Last day with volume >= $100"
          value={card.poolState.lastActiveT ? `${card.poolState.daysSilent}d ago` : `none in ${card.poolState.windowDays}d`}
          tone={card.poolState.status === "dead" ? "negative" : card.poolState.status === "active" ? "default" : "warning"}
          className="col-span-2"
        />
        <Stat
          label="Max size (empirical Kelly)"
          value={usd(card.maxSizeUsd)}
          hint={card.sizing && card.sizing.fraction === 0 && card.sizing.status !== "dead" ? "no historical edge" : undefined}
          tone={card.maxSizeUsd > 0 ? "positive" : "negative"}
          className="col-span-2 sm:col-span-3"
        />
      </div>

      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="flex items-center gap-1.5 rounded-full text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} aria-hidden />
          {open ? "Hide details" : "Show details"}
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-2 space-y-3 rounded-2xl border bg-surface p-3 text-xs">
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
