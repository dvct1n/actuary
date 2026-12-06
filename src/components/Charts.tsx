"use client";
import type { SurvivalPoint } from "@/lib/types";

const W = 640, H = 270, M = { l: 44, r: 16, t: 26, b: 44 };

function Frame({ children, xTicks, yTicks, xLabel, yLabel }: {
  children: React.ReactNode; xTicks: [number, string][]; yTicks: [number, string][]; xLabel: string; yLabel: string;
}) {
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img">
      {yTicks.map(([y, l]) => (
        <g key={l}>
          <line x1={M.l} x2={W - M.r} y1={y} y2={y} stroke="#27272a" />
          <text x={M.l - 6} y={y + 3} textAnchor="end" className="fill-zinc-500 font-mono" fontSize="10">{l}</text>
        </g>
      ))}
      {xTicks.map(([x, l], i) => (
        <text key={l} x={x} y={H - M.b + 16} textAnchor={i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"} className="fill-zinc-500 font-mono" fontSize="10">{l}</text>
      ))}
      <text x={W / 2} y={H - 6} textAnchor="middle" className="fill-zinc-600" fontSize="9">{xLabel}</text>
      <text x={M.l} y={12} className="fill-zinc-600" fontSize="9">{yLabel}</text>
      {children}
    </svg>
  );
}

export interface Curve { name: string; color: string; points: SurvivalPoint[]; width?: number }

/** Kaplan-Meier step chart: the main curve plus optional stratum curves. */
export function SurvivalChart({ points, curves = [] }: { points: SurvivalPoint[]; curves?: Curve[] }) {
  const all = [points, ...curves.map((c) => c.points)];
  const tMax = Math.max(...all.flat().map((p) => p.t), 1);
  const x = (t: number) => M.l + (t / tMax) * (W - M.l - M.r);
  const y = (s: number) => M.t + (1 - s) * (H - M.t - M.b);
  const step = (pts: SurvivalPoint[]) => {
    if (!pts.length) return "";
    let d = `M${x(pts[0].t)},${y(pts[0].s)}`;
    for (let i = 1; i < pts.length; i++) d += ` H${x(pts[i].t)} V${y(pts[i].s)}`;
    return d;
  };
  return (
    <div>
      <Frame
        xLabel="pool age (days)" yLabel="S(t)"
        xTicks={[0, 0.25, 0.5, 0.75, 1].map((f) => [x(f * tMax), String(Math.round(f * tMax))])}
        yTicks={[0, 0.25, 0.5, 0.75, 1].map((s) => [y(s), s.toFixed(2)])}
      >
        {curves.map((c) => (
          <path key={c.name} d={step(c.points)} fill="none" stroke={c.color} strokeWidth={c.width ?? 1.5} />
        ))}
        <path d={step(points)} fill="none" stroke="#34d399" strokeWidth="2.5" />
      </Frame>
      {curves.length > 0 && (
        <div className="flex flex-wrap gap-x-4 text-xs text-zinc-400">
          <span><span style={{ color: "#34d399" }}>━</span> All pools</span>
          {curves.map((c) => (<span key={c.name}><span style={{ color: c.color }}>━</span> {c.name}</span>))}
        </div>
      )}
    </div>
  );
}

export interface Series { name: string; color: string; data: { t: number; v: number }[] }

export function EquityChart({ series }: { series: Series[] }) {
  const all = series.flatMap((s) => s.data);
  const t0 = Math.min(...all.map((p) => p.t)), t1 = Math.max(...all.map((p) => p.t));
  const v0 = Math.min(...all.map((p) => p.v)), v1 = Math.max(...all.map((p) => p.v));
  const x = (t: number) => M.l + ((t - t0) / Math.max(1, t1 - t0)) * (W - M.l - M.r);
  const y = (v: number) => M.t + (1 - (v - v0) / Math.max(1e-9, v1 - v0)) * (H - M.t - M.b);
  return (
    <div>
      <Frame
        xLabel="date" yLabel="equity (start = 1.00)"
        xTicks={[0, 0.5, 1].map((f) => [x(t0 + f * (t1 - t0)), new Date((t0 + f * (t1 - t0)) * 1000).toISOString().slice(0, 10)])}
        yTicks={[0, 0.5, 1].map((f) => [y(v0 + f * (v1 - v0)), (v0 + f * (v1 - v0)).toFixed(2)])}
      >
        {series.map((s) => (
          <path key={s.name} fill="none" stroke={s.color} strokeWidth="2"
            d={s.data.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ")} />
        ))}
      </Frame>
      <div className="flex gap-4 text-xs text-zinc-400">
        {series.map((s) => (
          <span key={s.name}><span style={{ color: s.color }}>━</span> {s.name}</span>
        ))}
      </div>
    </div>
  );
}
