"use client";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { SurvivalPoint } from "@/lib/types";
import { cn } from "@/lib/utils";

/*
 * Hand-written SVG line charts themed with CSS variables (no chart dependency). Width tracks the container so text stays
 * at 11-12px. Features: rounded step lines, gradient area under the primary series, optional confidence band, soft glow
 * on the highlighted series, faint dashed grid, nice ticks, pill legend chips that toggle (click) and highlight (hover or
 * focus), crosshair + tooltip card, keyboard stepping (arrows, Home/End, Esc) and a draw-in reveal (skipped under
 * prefers-reduced-motion).
 */

interface XY { x: number; y: number }
interface Band { x: number; lo: number; hi: number }
interface LineSeries {
  name: string;
  color: string;
  dash?: string;
  width?: number;
  step?: boolean;
  points: XY[];
  /** Gradient area under the line (use for the primary series only). */
  area?: boolean;
  /** Translucent confidence band. */
  band?: Band[];
}

const M0 = { r: 16, t: 16, b: 36 };
const DASHES = ["", "7 5", "2 4", "12 4 2 4", "1 5"];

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

/** 0..1 eased progress that replays whenever `key` changes; instantly 1 under prefers-reduced-motion. */
function useReveal(key: string, ms = 1100) {
  const [p, setP] = useState(0);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setP(1);
      return;
    }
    let raf = 0;
    const t0 = performance.now();
    const tick = (now: number) => {
      const x = Math.min(1, Math.max(0, (now - t0) / ms));
      setP(1 - Math.pow(1 - x, 3));
      if (x < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [key, ms]);
  return p;
}

/** Value of a series at x: step functions hold the last value, lines interpolate. */
function valueAt(s: LineSeries, x: number): number | null {
  const p = s.points;
  if (!p.length || x < p[0].x || x > p[p.length - 1].x + 1e-9) return null;
  let i = 0;
  while (i + 1 < p.length && p[i + 1].x <= x) i++;
  if (s.step || i + 1 >= p.length) return p[i].y;
  const a = p[i], b = p[i + 1];
  return a.y + ((b.y - a.y) * (x - a.x)) / Math.max(1e-9, b.x - a.x);
}

/** Path through screen points with corners rounded by up to `r` px (keeps steps crisp but soft). */
function roundedPath(pts: [number, number][], r = 5): string {
  if (!pts.length) return "";
  const f = (n: number) => n.toFixed(1);
  let d = `M${f(pts[0][0])},${f(pts[0][1])}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1], [cx, cy] = pts[i], [nx, ny] = pts[i + 1];
    const l1 = Math.hypot(cx - px, cy - py), l2 = Math.hypot(nx - cx, ny - cy);
    const rr = Math.min(r, l1 / 2, l2 / 2);
    if (rr < 0.5) { d += ` L${f(cx)},${f(cy)}`; continue; }
    const ax = cx - ((cx - px) / l1) * rr, ay = cy - ((cy - py) / l1) * rr;
    const bx = cx + ((nx - cx) / l2) * rr, by = cy + ((ny - cy) / l2) * rr;
    d += ` L${f(ax)},${f(ay)} Q${f(cx)},${f(cy)} ${f(bx)},${f(by)}`;
  }
  const last = pts[pts.length - 1];
  return d + ` L${f(last[0])},${f(last[1])}`;
}

/** Screen vertices of a series (step functions get the horizontal-then-vertical corners). */
function vertices(points: XY[], step: boolean | undefined, sx: (x: number) => number, sy: (y: number) => number): [number, number][] {
  const out: [number, number][] = [];
  points.forEach((p, i) => {
    if (step && i > 0) out.push([sx(p.x), sy(points[i - 1].y)]);
    out.push([sx(p.x), sy(p.y)]);
  });
  // Drop duplicate vertices so corner rounding only happens at real corners.
  return out.filter((v, i) => i === 0 || !(Math.abs(v[0] - out[i - 1][0]) < 0.05 && Math.abs(v[1] - out[i - 1][1]) < 0.05));
}

/** "Nice" linear ticks (1, 2, 2.5, 5 x 10^k) covering [a, b]. */
export function niceTicks(a: number, b: number, target = 5): number[] {
  if (!(b > a)) return [a];
  const raw = (b - a) / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.floor(a / step + 1e-9) * step; v <= b + step - 1e-9; v += step) {
    out.push(Number(v.toPrecision(12)));
    if (v >= b - 1e-9) break;
  }
  return out;
}

/** Day ticks on calendar-friendly steps: 7, 14, 30, 60, 90 days, then half-years and years. */
export function dayTicks(max: number, target = 7): number[] {
  const step = [1, 2, 7, 14, 30, 60, 90, 182.5, 365, 730].find((s) => max / s <= target) ?? 730;
  const out: number[] = [];
  for (let v = 0; v <= max + 1e-9; v += step) out.push(v);
  return out;
}

/** Age label: days below 6 months, then months / years ("6 mo", "1 yr", "1.5 yr"). */
export function fmtAge(d: number): string {
  if (d === 0) return "0";
  if (Math.abs(d % 182.5) < 1e-6 && d >= 182.5) return d === 182.5 ? "6 mo" : `${d / 365} yr`;
  return `${Math.round(d)}d`;
}

/** Log ticks: powers of ten, with 2 and 5 in between when the range is short. */
export function logTicks(v0: number, v1: number): number[] {
  const e0 = Math.floor(Math.log10(v0)), e1 = Math.ceil(Math.log10(v1));
  const mult = e1 - e0 <= 2 ? [1, 2, 5] : [1];
  const step = Math.max(1, Math.ceil((e1 - e0) / 7));
  const out: number[] = [];
  for (let e = e0; e <= e1; e += step) for (const m of mult) { const v = Number((m * 10 ** e).toPrecision(6)); if (v >= v0 * 0.999 && v <= v1 * 1.001) out.push(v); }
  return out;
}

interface LegendItem { name: string; color: string; dash?: string; width?: number }

function Swatch({ color, dash, width = 2.5 }: { color: string; dash?: string; width?: number }) {
  return (
    <svg width={20} height={8} aria-hidden className="shrink-0">
      <line x1={2} x2={18} y1={4} y2={4} stroke={color} strokeWidth={Math.min(width, 2.5)} strokeDasharray={dash || undefined} strokeLinecap="round" />
    </svg>
  );
}

/** Legend as pill chips: click toggles a series, hover/focus highlights it. */
function LegendChips({
  items, hidden, onToggle, onHighlight, className,
}: {
  items: LegendItem[];
  hidden: Set<string>;
  onToggle: (name: string) => void;
  onHighlight: (name: string | null) => void;
  className?: string;
}) {
  return (
    <ul className={cn("flex flex-wrap gap-2", className)} aria-label="Legend: click a series to show or hide it">
      {items.map((s) => {
        const off = hidden.has(s.name);
        return (
          <li key={s.name}>
            <button
              type="button"
              aria-pressed={!off}
              onClick={() => onToggle(s.name)}
              onPointerEnter={() => onHighlight(s.name)}
              onPointerLeave={() => onHighlight(null)}
              onFocus={() => onHighlight(s.name)}
              onBlur={() => onHighlight(null)}
              className={cn(
                "inline-flex h-8 items-center gap-2 rounded-full border bg-card px-3 text-xs font-medium shadow-card transition-[border-color,opacity,color] duration-200 ease-(--ease-out) outline-none hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring dark:shadow-none",
                off ? "text-muted-foreground opacity-60" : "text-foreground",
              )}
            >
              <Swatch color={off ? "var(--muted-foreground)" : s.color} dash={s.dash} width={s.width} />
              <span className={cn(off && "line-through decoration-muted-foreground/60")}>{s.name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function LineChart({
  series, xDomain, yDomain, xTicks, yTicks, xLabel, yLabel, fmtX, fmtY, fmtTipX, fmtTick, refY, height = 320, label, log = false, animKey, bandLabel,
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
  fmtTipX?: (x: number) => string;
  /** Axis tick labels (defaults to fmtY). */
  fmtTick?: (y: number) => string;
  refY?: number;
  height?: number;
  label: string;
  /** Log10 y axis (for series spanning orders of magnitude). */
  log?: boolean;
  /** Changing this replays the draw-in animation. */
  animKey?: string;
  bandLabel?: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [ref, W] = useWidth<HTMLDivElement>();
  const H = W < 480 ? Math.min(height, 250) : height;
  const [hx, setHx] = useState<number | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [hl, setHl] = useState<string | null>(null);
  const names = series.map((s) => s.name).join("|");
  const progress = useReveal(animKey ?? names);
  // A new set of series (e.g. another stratifier) starts with everything visible.
  const [prevNames, setPrevNames] = useState(names);
  if (prevNames !== names) { setPrevNames(names); setHidden(new Set()); setHl(null); }
  const ty = (y: number) => (log ? Math.log10(Math.max(y, 1e-6)) : y);
  const tick = fmtTick ?? fmtY;
  const M = { ...M0, l: Math.max(36, Math.max(...yTicks.map((y) => tick(y).length)) * 7 + 16) };
  const [x0, x1] = xDomain;
  const [y0, y1] = [ty(yDomain[0]), ty(yDomain[1])];
  const sx = (x: number) => M.l + ((x - x0) / Math.max(1e-9, x1 - x0)) * (W - M.l - M.r);
  const sy = (y: number) => M.t + (1 - (ty(y) - y0) / Math.max(1e-9, y1 - y0)) * (H - M.t - M.b);
  const invX = (px: number) => x0 + ((px - M.l) / (W - M.l - M.r)) * (x1 - x0);
  const visible = series.filter((s) => !hidden.has(s.name));
  // Narrow charts: every other x tick so labels never collide.
  const xt = W < 560 && xTicks.length > 4 ? xTicks.filter((_, i) => i % 2 === 0) : xTicks;

  const geo = useMemo(
    () =>
      series.map((s) => {
        const v = vertices(s.points, s.step, sx, sy);
        const line = roundedPath(v, s.step ? 4 : 2);
        const base = sy(yDomain[0]);
        const area = s.area && v.length ? `${line} L${v[v.length - 1][0].toFixed(1)},${base.toFixed(1)} L${v[0][0].toFixed(1)},${base.toFixed(1)} Z` : "";
        let band = "";
        if (s.band?.length) {
          const hi = vertices(s.band.map((b) => ({ x: b.x, y: b.hi })), s.step, sx, sy);
          const lo = vertices(s.band.map((b) => ({ x: b.x, y: b.lo })), s.step, sx, sy).reverse();
          band = `M${[...hi, ...lo].map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" L")} Z`;
        }
        return { line, area, band };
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
    } else if (e.key === "Home") { e.preventDefault(); setHx(x0); }
    else if (e.key === "End") { e.preventDefault(); setHx(x1); }
    else if (e.key === "Escape") setHx(null);
  }
  const toggle = (name: string) =>
    setHidden((h) => {
      const n = new Set(h);
      if (n.has(name)) n.delete(name);
      else if (series.length - n.size > 1) n.add(name); // keep at least one series on screen
      return n;
    });

  const hover = hx === null ? null : visible.map((s) => ({ s, v: valueAt(s, hx) })).filter((r): r is { s: LineSeries; v: number } => r.v !== null).sort((a, b) => b.v - a.v);
  const tipLeft = hx === null ? 0 : sx(hx);
  const tipOnRight = tipLeft < W * 0.6;
  const plotW = W - M.l - M.r;
  const glows = (s: LineSeries) => (hl ? hl === s.name : !!s.area);

  return (
    <div className="space-y-3">
      <div ref={ref} className="relative w-full select-none">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="font-medium">{yLabel}{log ? " · log scale" : ""}</span>
          {bandLabel && (
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-4 rounded-sm bg-chart-1/20 ring-1 ring-chart-1/40" aria-hidden />
              {bandLabel}
            </span>
          )}
        </div>
        <svg
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`${label}. Use left and right arrow keys to read values.`}
          tabIndex={0}
          className="block max-w-full rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onPointerMove={onMove}
          onPointerLeave={() => setHx(null)}
          onKeyDown={onKey}
          onFocus={() => setHx((h) => h ?? (x0 + x1) / 2)}
          onBlur={() => setHx(null)}
        >
          <defs>
            {series.map((s, i) => (
              <linearGradient key={s.name} id={`${uid}-g${i}`} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity={0.28} />
                <stop offset="65%" stopColor={s.color} stopOpacity={0.06} />
                <stop offset="100%" stopColor={s.color} stopOpacity={0} />
              </linearGradient>
            ))}
            <filter id={`${uid}-glow`} x="-10%" y="-30%" width="120%" height="160%">
              <feGaussianBlur stdDeviation="4" />
            </filter>
            <clipPath id={`${uid}-clip`}>
              <rect x={M.l - 6} y={0} width={(plotW + 12) * progress} height={H} />
            </clipPath>
          </defs>

          {yTicks.map((y, i) => (
            <g key={`y${y}`}>
              <line x1={M.l} x2={W - M.r} y1={sy(y)} y2={sy(y)} stroke="var(--chart-grid)" strokeWidth={1} strokeDasharray={i === 0 ? undefined : "3 6"} />
              <text x={M.l - 10} y={sy(y) + 4} textAnchor="end" fill="var(--muted-foreground)" fontSize={11} className="num">{tick(y)}</text>
            </g>
          ))}
          {xt.map((x, i) => (
            <g key={`x${x}`}>
              {i > 0 && <line x1={sx(x)} x2={sx(x)} y1={M.t} y2={H - M.b} stroke="var(--chart-grid)" strokeOpacity={0.55} strokeDasharray="3 6" />}
              <text x={sx(x)} y={H - M.b + 18} textAnchor={sx(x) - M.l < 12 ? "start" : sx(x) > W - M.r - 12 ? "end" : "middle"} fill="var(--muted-foreground)" fontSize={11} className="num">
                {fmtX(x)}
              </text>
            </g>
          ))}
          <text x={W - M.r} y={H - 4} textAnchor="end" fill="var(--muted-foreground)" fontSize={11}>{xLabel}</text>
          {refY !== undefined && ty(refY) >= y0 && ty(refY) <= y1 && (
            <line x1={M.l} x2={W - M.r} y1={sy(refY)} y2={sy(refY)} stroke="var(--foreground)" strokeOpacity={0.4} strokeDasharray="2 4" />
          )}

          <g clipPath={`url(#${uid}-clip)`}>
            {series.map((s, i) =>
              hidden.has(s.name) ? null : (
                <g key={s.name} style={{ opacity: hl && hl !== s.name ? 0.16 : 1, transition: "opacity 200ms var(--ease-out)" }}>
                  {geo[i].band && <path d={geo[i].band} fill={s.color} fillOpacity={0.14} stroke="none" />}
                  {geo[i].area && <path d={geo[i].area} fill={`url(#${uid}-g${i})`} stroke="none" />}
                  {glows(s) && (
                    <path d={geo[i].line} fill="none" stroke={s.color} strokeWidth={(s.width ?? 2) + 4} style={{ strokeOpacity: "var(--chart-glow)" }} filter={`url(#${uid}-glow)`} strokeDasharray={s.dash || undefined} strokeLinejoin="round" strokeLinecap="round" />
                  )}
                  <path
                    d={geo[i].line}
                    fill="none"
                    stroke={s.color}
                    strokeWidth={hl === s.name ? (s.width ?? 2) + 0.75 : s.width ?? 2}
                    strokeDasharray={s.dash || undefined}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                </g>
              ),
            )}
          </g>

          {hx !== null && (
            <g pointerEvents="none">
              <line x1={sx(hx)} x2={sx(hx)} y1={M.t} y2={H - M.b} stroke="var(--foreground)" strokeOpacity={0.3} strokeDasharray="3 3" />
              {hover?.map(({ s, v }) => (
                <g key={s.name}>
                  <circle cx={sx(hx)} cy={sy(v)} r={8} fill={s.color} fillOpacity={0.18} />
                  <circle cx={sx(hx)} cy={sy(v)} r={4} fill="var(--background)" stroke={s.color} strokeWidth={2.25} />
                </g>
              ))}
            </g>
          )}
        </svg>
        {hx !== null && hover && hover.length > 0 && (
          <div
            className="pointer-events-none absolute top-9 z-10 min-w-44 rounded-xl border bg-popover/95 px-3.5 py-3 text-xs shadow-card-lg backdrop-blur"
            style={tipOnRight ? { left: tipLeft + 14 } : { right: W - tipLeft + 14 }}
            aria-hidden
          >
            <div className="num mb-2 text-[11px] text-muted-foreground">{(fmtTipX ?? fmtX)(hx)}</div>
            <div className="space-y-1.5">
              {hover.map(({ s, v }) => (
                <div key={s.name} className="flex items-center justify-between gap-4">
                  <span className="flex items-center gap-2 text-foreground/90">
                    <span className="size-2 rounded-full" style={{ background: s.color }} />
                    {s.name}
                  </span>
                  <span className="num font-semibold text-foreground">{fmtY(v)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {series.length > 1 && <LegendChips items={[...series].reverse()} hidden={hidden} onToggle={toggle} onHighlight={setHl} />}
    </div>
  );
}

export interface Curve { name: string; color: string; points: SurvivalPoint[]; width?: number; dash?: string }

/** Stratum colors in theme order; the overall curve keeps --chart-1 (violet). */
export const STRATA_COLORS = ["var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)", "var(--chart-1)"];
export const STRATA_DASHES = DASHES.slice(1).concat([""]);

const pct = (y: number) => `${Math.round(y * 100)}%`;

/** Kaplan-Meier step chart: the overall curve (with its 95% band when shown alone) plus optional stratum curves. */
export function SurvivalChart({ points, curves = [], height }: { points: SurvivalPoint[]; curves?: Curve[]; height?: number }) {
  const all = [points, ...curves.map((c) => c.points)];
  const tMax = Math.max(...all.flat().map((p) => p.t), 1);
  const stratified = curves.length > 0;
  const hasBand = !stratified && points.some((p) => p.lower !== undefined && p.upper !== undefined);
  const main: LineSeries = {
    name: "All pools",
    color: stratified ? "var(--foreground)" : "var(--chart-1)",
    width: stratified ? 1.75 : 2.75,
    step: true,
    area: !stratified,
    band: hasBand ? points.map((p) => ({ x: p.t, lo: p.lower ?? p.s, hi: p.upper ?? p.s })) : undefined,
    points: points.map((p) => ({ x: p.t, y: p.s })),
  };
  const series: LineSeries[] = [
    ...curves.map((c, i) => ({ name: c.name, color: c.color, width: c.width ?? 2.25, dash: c.dash ?? STRATA_DASHES[i % STRATA_DASHES.length], step: true, points: c.points.map((p) => ({ x: p.t, y: p.s })) })),
    main,
  ];
  const last = points[points.length - 1];
  return (
    <LineChart
      label={`Kaplan-Meier survival curve over ${Math.round(tMax)} days of pool age${last ? `; overall survival ends at ${pct(last.s)}` : ""}${stratified ? `; ${curves.length} strata: ${curves.map((c) => c.name).join(", ")}` : ""}`}
      series={series}
      xDomain={[0, tMax]}
      yDomain={[0, 1]}
      xTicks={dayTicks(tMax)}
      yTicks={[0, 0.25, 0.5, 0.75, 1]}
      xLabel="pool age"
      yLabel="Share of pools still alive, S(t)"
      fmtX={fmtAge}
      fmtTipX={(x) => `Day ${Math.round(x)}`}
      fmtY={pct}
      height={height}
      bandLabel={hasBand ? "95% confidence band" : undefined}
    />
  );
}

export interface Series { name: string; color: string; dash?: string; data: { t: number; v: number }[] }

const fmtEquity = (v: number) =>
  Math.abs(v) >= 1000 ? `${Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v)}` : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : Math.abs(v) >= 0.01 || v === 0 ? v.toFixed(2) : String(Number(v.toPrecision(2)));
/** Axis label for equity as a multiple of the start: 0.01×, 0.5×, 1×, 10×, 1K×. */
const fmtMultiple = (v: number) =>
  `${v >= 1000 ? Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v) : String(Number(v.toPrecision(3)))}×`;
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (t: number) => { const d = new Date(t * 1000); return `${MONTHS[d.getUTCMonth()]} ’${String(d.getUTCFullYear()).slice(2)}`; };

/** Month-start ticks (every k months so there are at most ~6). Falls back to start/middle/end for short spans. */
function monthTicks(t0: number, t1: number): { ticks: number[]; fmt: (t: number) => string } {
  const d0 = new Date(t0 * 1000);
  const starts: number[] = [];
  for (let m = d0.getUTCMonth() + 1; ; m++) {
    const t = Date.UTC(d0.getUTCFullYear(), m, 1) / 1000;
    if (t > t1) break;
    starts.push(t);
  }
  if (starts.length < 3) return { ticks: [t0, (t0 + t1) / 2, t1], fmt: (t) => day(t).slice(5) };
  const k = [1, 2, 3, 4, 6, 12].find((s) => starts.length / s <= 6) ?? 12;
  return { ticks: starts.filter((_, i) => i % k === 0), fmt: monthLabel };
}

export function EquityChart({ series }: { series: Series[] }) {
  const all = series.flatMap((s) => s.data);
  if (!all.length) return null;
  const t0 = Math.min(...all.map((p) => p.t)), t1 = Math.max(...all.map((p) => p.t));
  const vMin = Math.min(...all.map((p) => p.v)), vMax = Math.max(...all.map((p) => p.v));
  // Equity that spans orders of magnitude (moonshots, near-total losses) is unreadable on a linear axis.
  const log = vMin > 0 && vMax / vMin > 50;
  let v0: number, v1: number, yTicks: number[];
  if (log) {
    v0 = 10 ** Math.floor(Math.log10(vMin)); v1 = 10 ** Math.ceil(Math.log10(vMax));
    yTicks = logTicks(v0, v1);
  } else {
    yTicks = niceTicks(Math.max(0, Math.min(vMin, 1)), Math.max(vMax, 1), 5);
    v0 = yTicks[0]; v1 = yTicks[yTicks.length - 1];
  }
  const ls: LineSeries[] = series.map((s, i) => ({ name: s.name, color: s.color, dash: s.dash ?? DASHES[i % DASHES.length], width: 2.25, area: i === series.length - 1, points: s.data.map((p) => ({ x: p.t, y: p.v })) }));
  const ends = series.map((s) => `${s.name} ends at ${(s.data[s.data.length - 1]?.v ?? 1).toFixed(2)}`).join(", ");
  const mt = monthTicks(t0, t1);
  return (
    <LineChart
      label={`Equity curves from ${day(t0)} to ${day(t1)}, start = 1.00: ${ends}`}
      series={ls}
      xDomain={[t0, t1]}
      yDomain={[v0, v1]}
      xTicks={mt.ticks}
      yTicks={yTicks}
      log={log}
      xLabel="date"
      yLabel="Equity (start = 1.00)"
      fmtX={mt.fmt}
      fmtTipX={day}
      fmtY={fmtEquity}
      fmtTick={fmtMultiple}
      refY={1}
      animKey={ls.map((s) => `${s.name}:${s.points.length}:${s.points[s.points.length - 1]?.y}`).join("|")}
    />
  );
}

/** Small sparkline without axes. `points` are y values in [0, 1], evenly spaced. */
export function Sparkline({ points, color, className, step = false }: { points: number[]; color: string; className?: string; step?: boolean }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const W = 240, H = 64, pad = 5;
  const sx = (i: number) => pad + (i / Math.max(1, points.length - 1)) * (W - 2 * pad);
  const sy = (y: number) => pad + (1 - y) * (H - 2 * pad);
  const line = roundedPath(vertices(points.map((y, i) => ({ x: i, y })), step, sx, sy), step ? 3 : 2);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={cn("block h-16 w-full", className)} aria-hidden>
      <defs>
        <linearGradient id={`${uid}-s`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity={0.3} />
          <stop offset="100%" stopColor={color} stopOpacity={0} />
        </linearGradient>
      </defs>
      <path d={`${line} L${sx(points.length - 1)},${H} L${sx(0)},${H} Z`} fill={`url(#${uid}-s)`} />
      <path d={line} fill="none" stroke={color} strokeWidth={2.25} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
