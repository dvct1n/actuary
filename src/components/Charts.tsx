"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SurvivalPoint } from "@/lib/types";
import { cn } from "@/lib/utils";

/* Hand-written SVG line charts themed with CSS variables. Width tracks the container so text stays at 11px. */

interface XY { x: number; y: number }
interface LineSeries { name: string; color: string; dash?: string; width?: number; step?: boolean; points: XY[] }

const M0 = { r: 16, t: 24, b: 40 };
const DASHES = ["", "6 4", "2 3", "10 3 2 3", "1 4"];

function useWidth<T extends HTMLElement>(initial = 640) {
  const ref = useRef<T>(null);
  const [w, setW] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** Value of a series at x: step functions hold the last value, lines interpolate. */
function valueAt(s: LineSeries, x: number): number | null {
  const p = s.points;
  if (!p.length || x < p[0].x) return null;
  let i = 0;
  while (i + 1 < p.length && p[i + 1].x <= x) i++;
  if (s.step || i + 1 >= p.length) return p[i].y;
  const a = p[i], b = p[i + 1];
  return a.y + ((b.y - a.y) * (x - a.x)) / Math.max(1e-9, b.x - a.x);
}

function LineChart({
  series, xDomain, yDomain, xTicks, yTicks, xLabel, yLabel, fmtX, fmtY, refY, height = 280, label, log = false,
}: {
  series: LineSeries[];
  xDomain: [number, number];
  yDomain: [number, number];
  xTicks: number[];
  yTicks: number[];
  xLabel: string;
  yLabel: string;
  fmtX: (x: number) => string;
  fmtY: (y: number) => string;
  refY?: number;
  height?: number;
  label: string;
  /** Log10 y axis (for series spanning orders of magnitude). */
  log?: boolean;
}) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const H = W < 480 ? Math.min(height, 230) : height;
  const [hx, setHx] = useState<number | null>(null);
  const ty = (y: number) => (log ? Math.log10(Math.max(y, 1e-6)) : y);
  const M = { ...M0, l: Math.max(40, Math.max(...yTicks.map((y) => fmtY(y).length)) * 7 + 14) };
  const [x0, x1] = xDomain;
  const [y0, y1] = [ty(yDomain[0]), ty(yDomain[1])];
  const sx = (x: number) => M.l + ((x - x0) / Math.max(1e-9, x1 - x0)) * (W - M.l - M.r);
  const sy = (y: number) => M.t + (1 - (ty(y) - y0) / Math.max(1e-9, y1 - y0)) * (H - M.t - M.b);
  const invX = (px: number) => x0 + ((px - M.l) / (W - M.l - M.r)) * (x1 - x0);

  const paths = useMemo(
    () =>
      series.map((s) => {
        const p = s.points;
        if (!p.length) return "";
        let d = `M${sx(p[0].x).toFixed(1)},${sy(p[0].y).toFixed(1)}`;
        for (let i = 1; i < p.length; i++) {
          d += s.step ? ` H${sx(p[i].x).toFixed(1)} V${sy(p[i].y).toFixed(1)}` : ` L${sx(p[i].x).toFixed(1)},${sy(p[i].y).toFixed(1)}`;
        }
        return d;
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [series, W, H, x0, x1, y0, y1, M.l, log],
  );

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    setHx(Math.min(x1, Math.max(x0, invX(px))));
  }
  function onKey(e: React.KeyboardEvent<SVGSVGElement>) {
    const stepX = (x1 - x0) / 50;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      setHx((h) => Math.min(x1, Math.max(x0, (h ?? (x0 + x1) / 2) + (e.key === "ArrowRight" ? stepX : -stepX))));
    } else if (e.key === "Escape") setHx(null);
  }

  const hover = hx === null ? null : series.map((s) => ({ s, v: valueAt(s, hx) })).filter((r) => r.v !== null);
  const tipLeft = hx === null ? 0 : sx(hx);
  const tipOnRight = tipLeft < W * 0.6;

  return (
    <div ref={ref} className="relative w-full select-none">
      <svg
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`${label}. Use left and right arrow keys to read values.`}
        tabIndex={0}
        className="block max-w-full rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onPointerMove={onMove}
        onPointerLeave={() => setHx(null)}
        onKeyDown={onKey}
        onFocus={() => setHx((h) => h ?? (x0 + x1) / 2)}
        onBlur={() => setHx(null)}
      >
        {yTicks.map((y) => (
          <g key={`y${y}`}>
            <line x1={M.l} x2={W - M.r} y1={sy(y)} y2={sy(y)} stroke="var(--chart-grid)" strokeWidth={1} />
            <text x={M.l - 8} y={sy(y) + 3.5} textAnchor="end" fill="var(--muted-foreground)" fontSize={11} className="num">{fmtY(y)}</text>
          </g>
        ))}
        {xTicks.map((x, i) => (
          <text key={`x${x}`} x={sx(x)} y={H - M.b + 16} textAnchor={i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"} fill="var(--muted-foreground)" fontSize={11} className="num">
            {fmtX(x)}
          </text>
        ))}
        <line x1={M.l} x2={W - M.r} y1={H - M.b} y2={H - M.b} stroke="var(--border)" />
        <text x={(M.l + W - M.r) / 2} y={H - 6} textAnchor="middle" fill="var(--muted-foreground)" fontSize={11}>{xLabel}</text>
        <text x={4} y={11} fill="var(--muted-foreground)" fontSize={11}>{yLabel}{log ? " · log scale" : ""}</text>
        {refY !== undefined && ty(refY) >= y0 && ty(refY) <= y1 && (
          <line x1={M.l} x2={W - M.r} y1={sy(refY)} y2={sy(refY)} stroke="var(--muted-foreground)" strokeOpacity={0.6} strokeDasharray="2 4" />
        )}
        {series.map((s, i) => (
          <path key={s.name} d={paths[i]} fill="none" stroke={s.color} strokeWidth={s.width ?? 2} strokeDasharray={s.dash || undefined} strokeLinejoin="round" strokeLinecap="round" />
        ))}
        {hx !== null && (
          <g pointerEvents="none">
            <line x1={sx(hx)} x2={sx(hx)} y1={M.t} y2={H - M.b} stroke="var(--foreground)" strokeOpacity={0.35} />
            {hover?.map(({ s, v }) => (
              <circle key={s.name} cx={sx(hx)} cy={sy(v!)} r={3.5} fill="var(--background)" stroke={s.color} strokeWidth={2} />
            ))}
          </g>
        )}
      </svg>
      {hx !== null && hover && hover.length > 0 && (
        <div
          className="pointer-events-none absolute top-2 z-10 min-w-36 rounded-md border bg-popover/95 px-2.5 py-2 text-xs shadow-lg"
          style={tipOnRight ? { left: tipLeft + 12 } : { right: W - tipLeft + 12 }}
          aria-hidden
        >
          <div className="num mb-1 text-muted-foreground">{xLabel}: {fmtX(hx)}</div>
          {hover.map(({ s, v }) => (
            <div key={s.name} className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-1.5"><Swatch color={s.color} dash={s.dash} />{s.name}</span>
              <span className="num font-medium">{fmtY(v!)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Swatch({ color, dash, width = 2 }: { color: string; dash?: string; width?: number }) {
  return (
    <svg width={18} height={8} aria-hidden className="shrink-0">
      <line x1={1} x2={17} y1={4} y2={4} stroke={color} strokeWidth={width} strokeDasharray={dash || undefined} strokeLinecap="round" />
    </svg>
  );
}

function Legend({ items, className }: { items: { name: string; color: string; dash?: string; width?: number }[]; className?: string }) {
  return (
    <ul className={cn("flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground", className)} aria-label="Legend">
      {items.map((s) => (
        <li key={s.name} className="flex items-center gap-1.5"><Swatch color={s.color} dash={s.dash} width={s.width} />{s.name}</li>
      ))}
    </ul>
  );
}

export interface Curve { name: string; color: string; points: SurvivalPoint[]; width?: number; dash?: string }

/** Stratum colors in theme order (the overall curve uses --chart-1). */
export const STRATA_COLORS = ["var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)", "var(--chart-1)"];
export const STRATA_DASHES = DASHES.slice(1).concat([""]);

/** Kaplan-Meier step chart: the main curve plus optional stratum curves. */
export function SurvivalChart({ points, curves = [] }: { points: SurvivalPoint[]; curves?: Curve[] }) {
  const all = [points, ...curves.map((c) => c.points)];
  const tMax = Math.max(...all.flat().map((p) => p.t), 1);
  const main: LineSeries = { name: "All pools", color: "var(--chart-1)", width: 2.5, step: true, points: points.map((p) => ({ x: p.t, y: p.s })) };
  const series: LineSeries[] = [
    ...curves.map((c, i) => ({ name: c.name, color: c.color, width: c.width ?? 1.75, dash: c.dash ?? STRATA_DASHES[i % STRATA_DASHES.length], step: true, points: c.points.map((p) => ({ x: p.t, y: p.s })) })),
    main,
  ];
  const last = points[points.length - 1];
  return (
    <div className="space-y-2">
      <LineChart
        label={`Kaplan-Meier survival curve over ${Math.round(tMax)} days of pool age${last ? `; overall survival ends at ${(last.s * 100).toFixed(0)}%` : ""}`}
        series={series}
        xDomain={[0, tMax]}
        yDomain={[0, 1]}
        xTicks={[0, 0.25, 0.5, 0.75, 1].map((f) => f * tMax)}
        yTicks={[0, 0.25, 0.5, 0.75, 1]}
        xLabel="pool age (days)"
        yLabel="S(t) survival"
        fmtX={(x) => String(Math.round(x))}
        fmtY={(y) => y.toFixed(2)}
      />
      <Legend items={[main, ...series.slice(0, -1)]} />
    </div>
  );
}

export interface Series { name: string; color: string; dash?: string; data: { t: number; v: number }[] }

const fmtEquity = (v: number) =>
  Math.abs(v) >= 1000 ? `${Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v)}` : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : Math.abs(v) >= 0.01 || v === 0 ? v.toFixed(2) : String(Number(v.toPrecision(2)));
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

export function EquityChart({ series }: { series: Series[] }) {
  const all = series.flatMap((s) => s.data);
  if (!all.length) return null;
  const t0 = Math.min(...all.map((p) => p.t)), t1 = Math.max(...all.map((p) => p.t));
  const vMin = Math.min(...all.map((p) => p.v)), vMax = Math.max(...all.map((p) => p.v));
  // Equity that spans orders of magnitude (moonshots, near-total losses) is unreadable on a linear axis.
  const log = vMin > 0 && vMax / vMin > 50;
  let v0: number, v1: number, yTicks: number[];
  if (log) {
    const e0 = Math.floor(Math.log10(vMin)), e1 = Math.ceil(Math.log10(vMax));
    v0 = 10 ** e0; v1 = 10 ** e1;
    const step = Math.max(1, Math.ceil((e1 - e0) / 6));
    yTicks = [];
    for (let e = e0; e <= e1; e += step) yTicks.push(10 ** e);
  } else {
    const pad = Math.max(0.02, (vMax - vMin) * 0.06);
    v0 = Math.max(vMin >= 0 ? 0 : -Infinity, vMin - pad); v1 = vMax + pad;
    yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => v0 + f * (v1 - v0));
  }
  const ls: LineSeries[] = series.map((s, i) => ({ name: s.name, color: s.color, dash: s.dash ?? DASHES[i % DASHES.length], width: 2, points: s.data.map((p) => ({ x: p.t, y: p.v })) }));
  const ends = series.map((s) => `${s.name} ends at ${(s.data[s.data.length - 1]?.v ?? 1).toFixed(2)}`).join(", ");
  return (
    <div className="space-y-2">
      <LineChart
        label={`Equity curves from ${day(t0)} to ${day(t1)}, start = 1.00: ${ends}`}
        series={ls}
        xDomain={[t0, t1]}
        yDomain={[v0, v1]}
        xTicks={[0, 0.5, 1].map((f) => t0 + f * (t1 - t0))}
        yTicks={yTicks}
        log={log}
        xLabel="date"
        yLabel="equity (start = 1.00)"
        fmtX={day}
        fmtY={fmtEquity}
        refY={1}
      />
      <Legend items={ls} />
    </div>
  );
}
