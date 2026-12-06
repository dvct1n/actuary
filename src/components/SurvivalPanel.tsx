"use client";
import { useEffect, useState } from "react";
import { TriangleAlert } from "lucide-react";
import type { SurvivalPoint } from "@/lib/types";
import { Panel } from "@/components/Attribution";
import { STRATA_COLORS, SurvivalChart, type Curve } from "@/components/Charts";
import { MetaLine } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";

interface SurvivalResp {
  points: SurvivalPoint[];
  strata: Record<string, Record<string, { points: SurvivalPoint[] }>>;
  metrics: unknown;
  dataVersion: string;
  modelVersion: string | null;
  pools: number;
  snapshot: string;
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
  const curves: Curve[] = Object.entries(groups).map(([name, g], i) => ({ name, points: g.points, color: STRATA_COLORS[i % STRATA_COLORS.length] }));
  return (
    <Panel
      title="Survival curve S(t), Kaplan–Meier"
      description="Share of pools still alive at each age. A pool dies when liquidity goes to about zero or price falls 95%."
      actions={
        d && (
          <div className="flex items-center gap-2">
            <Label htmlFor="strata" className="text-xs whitespace-nowrap text-muted-foreground">Stratify by</Label>
            <NativeSelect id="strata" size="sm" value={kind} onChange={(e) => setKind(e.target.value)} className="min-w-36">
              <NativeSelectOption value="none">none (all pools)</NativeSelectOption>
              {kinds.map((k) => <NativeSelectOption key={k} value={k}>{k}</NativeSelectOption>)}
            </NativeSelect>
          </div>
        )
      }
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
        <div className="space-y-2" aria-busy="true" aria-label="Loading survival curve">
          <Skeleton className="h-[280px] w-full" />
          <Skeleton className="h-3 w-64" />
        </div>
      )}
      {d && (
        <div className="space-y-3">
          <SurvivalChart points={d.points} curves={curves} />
          <MetaLine>
            {d.pools} Solana pools · snapshot {d.snapshot} · data {d.dataVersion.slice(0, 12)}
            {d.modelVersion ? ` · model ${d.modelVersion}` : ""}
          </MetaLine>
        </div>
      )}
    </Panel>
  );
}
