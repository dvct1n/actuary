"use client";
import { useEffect, useState } from "react";
import type { SurvivalPoint } from "@/lib/types";
import { Panel } from "@/components/Attribution";
import { SurvivalChart, type Curve } from "@/components/Charts";

interface SurvivalResp {
  overall: SurvivalPoint[];
  strata: Record<string, SurvivalPoint[]>;
  metrics: unknown;
  dataVersion: string;
  modelVersion: string | null;
  pools: number;
  snapshot: string;
}
const COLORS = ["#fbbf24", "#60a5fa", "#f472b6", "#a78bfa", "#fb923c"];

export default function SurvivalPanel() {
  const [d, setD] = useState<SurvivalResp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    fetch("/api/survival")
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
        setD(j);
      })
      .catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  }, []);
  const curves: Curve[] = d ? Object.entries(d.strata).map(([name, points], i) => ({ name, points, color: COLORS[i % COLORS.length] })) : [];
  return (
    <Panel title="Survival curve S(t), Kaplan–Meier">
      {err && <p className="text-sm text-amber-400">Survival data unavailable: {err}</p>}
      {!d && !err && <p className="text-sm text-zinc-500">Loading…</p>}
      {d && (
        <>
          <SurvivalChart points={d.overall} curves={curves} />
          <p className="mt-2 font-mono text-xs text-zinc-500">
            {d.pools} Solana pools · snapshot {d.snapshot} · data {d.dataVersion.slice(0, 12)}
            {d.modelVersion ? ` · model ${d.modelVersion}` : ""}
          </p>
        </>
      )}
    </Panel>
  );
}
