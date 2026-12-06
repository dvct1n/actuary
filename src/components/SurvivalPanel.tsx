"use client";
import { useEffect, useState } from "react";
import type { SurvivalPoint } from "@/lib/types";
import { Panel } from "@/components/Attribution";
import { SurvivalChart, type Curve } from "@/components/Charts";

interface SurvivalResp {
  points: SurvivalPoint[];
  strata: Record<string, Record<string, { points: SurvivalPoint[] }>>;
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
  const curves: Curve[] = Object.entries(groups).map(([name, g], i) => ({ name, points: g.points, color: COLORS[i % COLORS.length] }));
  return (
    <Panel title="Survival curve S(t), Kaplan–Meier">
      {err && <p className="text-sm text-amber-400">Survival data unavailable: {err}</p>}
      {!d && !err && <p className="text-sm text-zinc-500">Loading…</p>}
      {d && (
        <>
          <label className="mb-2 flex items-center gap-2 text-xs text-zinc-400">Stratify by
            <select className="!w-auto" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="none">none (all pools)</option>
              {kinds.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </label>
          <SurvivalChart points={d.points} curves={curves} />
          <p className="mt-2 font-mono text-xs text-zinc-500">
            {d.pools} Solana pools · snapshot {d.snapshot} · data {d.dataVersion.slice(0, 12)}
            {d.modelVersion ? ` · model ${d.modelVersion}` : ""}
          </p>
        </>
      )}
    </Panel>
  );
}
