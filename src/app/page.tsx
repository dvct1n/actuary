import Link from "next/link";
import { ExampleLinks } from "@/components/ExampleLinks";
import { RISK_EXAMPLES, riskExampleHref } from "@/lib/examples";
import {
  ArrowRight, ArrowUpRight, BadgeCheck, Database, FileCheck2, FlaskConical, Ghost, ReceiptText, ShieldAlert, HeartPulse, ShieldCheck, Skull, type LucideIcon,
} from "lucide-react";
import { VerdictBadge } from "@/components/RiskCardView";
import SurvivalPanel from "@/components/SurvivalPanel";
import RevealObserver from "@/components/home/RevealObserver";
import { FujiScene, SakuraDivider } from "@/components/scene/FujiScene";
import { NAV, TINT_TILE } from "@/components/nav";
import { Button } from "@/components/ui/button";
import { getHomeStats, type HomeStats, type Ledger } from "@/lib/server/home-stats";
import { cn } from "@/lib/utils";

const MODULES = NAV.filter((n) => n.href !== "/");
const SECONDARY = NAV.filter((n) => ["/autopsy", "/lp", "/hedge"].includes(n.href));
const fmtInt = (n: number) => n.toLocaleString("en-US");
const pct0 = (x: number) => `${Math.round(x * 100)}%`;
const signed = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(1)}%`;
const usdK = (n: number) => (n >= 1000 ? `$${n / 1000}k` : `$${n}`);

/* ---------- small server-side SVG helpers (no client JS needed) ---------- */

/** Step path for a KM curve in a w x h box; corners softened with small quadratic joins. */
function kmPath(points: { t: number; s: number }[], w: number, h: number, pad = 6): { line: string; area: string } {
  const tMax = Math.max(...points.map((p) => p.t), 1);
  const x = (t: number) => pad + (t / tMax) * (w - 2 * pad);
  const y = (s: number) => pad + (1 - s) * (h - 2 * pad);
  const v: [number, number][] = [];
  points.forEach((p, i) => {
    if (i > 0) v.push([x(p.t), y(points[i - 1].s)]);
    v.push([x(p.t), y(p.s)]);
  });
  const f = (n: number) => n.toFixed(1);
  let d = `M${f(v[0][0])},${f(v[0][1])}`;
  for (let i = 1; i < v.length - 1; i++) {
    const [px, py] = v[i - 1], [cx, cy] = v[i], [nx, ny] = v[i + 1];
    const l1 = Math.hypot(cx - px, cy - py), l2 = Math.hypot(nx - cx, ny - cy);
    const r = Math.min(3, l1 / 2, l2 / 2);
    if (r < 0.4) { d += ` L${f(cx)},${f(cy)}`; continue; }
    d += ` L${f(cx - ((cx - px) / l1) * r)},${f(cy - ((cy - py) / l1) * r)} Q${f(cx)},${f(cy)} ${f(cx + ((nx - cx) / l2) * r)},${f(cy + ((ny - cy) / l2) * r)}`;
  }
  const last = v[v.length - 1];
  d += ` L${f(last[0])},${f(last[1])}`;
  return { line: d, area: `${d} L${f(last[0])},${f(h - pad)} L${f(v[0][0])},${f(h - pad)} Z` };
}

/** Smooth sparkline through the first `upto + 1` of `vals` (evenly spaced over the full width, values in [0, 1]). */
function sparkPath(vals: readonly number[], upto: number, w: number, h: number, pad = 6) {
  const x = (i: number) => pad + (i / (vals.length - 1)) * (w - 2 * pad);
  const y = (v: number) => pad + (1 - v) * (h - 2 * pad);
  let d = `M${x(0).toFixed(1)},${y(vals[0]).toFixed(1)}`;
  for (let i = 1; i <= upto; i++) {
    const mx = (x(i - 1) + x(i)) / 2;
    d += ` C${mx.toFixed(1)},${y(vals[i - 1]).toFixed(1)} ${mx.toFixed(1)},${y(vals[i]).toFixed(1)} ${x(i).toFixed(1)},${y(vals[i]).toFixed(1)}`;
  }
  return { d, x, y };
}

/* ---------- sections ---------- */

/** Hero backdrop: the Fuji + sakura scene (DAY in light, NIGHT in dark), from the very top of the page under the header. */
function Backdrop() {
  return <FujiScene variant="hero" className="absolute -top-24 left-1/2 -z-10 h-[1040px] w-screen -translate-x-1/2 md:-top-26 md:h-[900px]" />;
}

function Eyebrow({ children }: { children: React.ReactNode }) {
  return <span className="text-xs font-semibold tracking-[0.14em] text-brand uppercase">{children}</span>;
}

/** App-window mock (traffic-light dots, address pill) holding the real Kaplan-Meier curve and its key numbers. */
function HeroWindow({ km, snapshot }: { km: NonNullable<HomeStats["km"]>; snapshot: string | null }) {
  const W = 640, H = 230;
  const { line, area } = kmPath(km.points, W, H);
  const tMax = Math.max(...km.points.map((p) => p.t));
  const medX = km.medianDays ? 6 + (km.medianDays / tMax) * (W - 12) : null;
  const yAt = (s: number) => 6 + (1 - s) * (H - 12);
  const stats = [
    { k: "Alive at day 7", v: pct0(km.S7), c: "text-success" },
    { k: "Alive at day 30", v: pct0(km.S30), c: "text-success" },
    { k: "Alive at day 365", v: pct0(km.S365), c: "text-foreground" },
    { k: "Median life", v: `${Math.round(km.medianDays ?? 0)} days`, c: "text-danger" },
  ];
  return (
    <div className="animate-rise relative mx-auto mt-36 max-w-5xl md:mt-16 text-left [--rise-delay:240ms]">
      <div className="absolute -inset-x-10 -top-10 -bottom-6 -z-10 rounded-[40px] bg-[radial-gradient(ellipse_at_center,var(--glow),transparent_70%)] blur-2xl" aria-hidden />
      <div className="overflow-hidden rounded-2xl border bg-card/90 shadow-card-lg backdrop-blur-xl dark:bg-card dark:shadow-[0_0_0_1px_rgba(255,255,255,0.02),0_30px_80px_-20px_rgba(0,0,0,0.8)]">
        <div className="flex items-center gap-3 border-b px-4 py-3">
          <span className="flex gap-1.5" aria-hidden>
            <span className="size-2.5 rounded-full bg-danger/80" />
            <span className="size-2.5 rounded-full bg-warning/80" />
            <span className="size-2.5 rounded-full bg-success/80" />
          </span>
          <span className="mx-auto flex min-w-0 items-center gap-2 rounded-md border bg-background/60 px-3 py-1 font-mono text-[11px] text-muted-foreground sm:min-w-72">
            <HeartPulse className="size-3 shrink-0 text-brand" aria-hidden />
            <span className="truncate">actuary / life-table / all-solana-pools</span>
          </span>
          <span className="hidden w-[46px] sm:block" aria-hidden />
        </div>
        <div className="grid gap-0 md:grid-cols-[220px_1fr]">
          <dl className="grid grid-cols-2 gap-px border-b bg-border md:grid-cols-1 md:border-r md:border-b-0">
            {stats.map((s) => (
              <div key={s.k} className="bg-card px-5 py-4 dark:bg-card">
                <dt className="text-xs text-muted-foreground">{s.k}</dt>
                <dd className={cn("num mt-1 text-2xl font-semibold tracking-tight", s.c)}>{s.v}</dd>
              </div>
            ))}
          </dl>
          <div className="min-w-0 p-5 sm:p-6">
            <div className="flex items-center justify-between gap-3">
              <div className="text-sm font-semibold">Share of pools still alive, S(t)</div>
              <span className="rounded-full border bg-muted px-2.5 py-0.5 font-mono text-[11px] text-muted-foreground">n = {fmtInt(km.n)}</span>
            </div>
            <svg viewBox={`0 0 ${W} ${H}`} className="mt-4 block h-auto w-full overflow-visible" role="img" aria-label={`Kaplan-Meier survival of ${fmtInt(km.n)} Solana pools over ${Math.round(tMax)} days: ${pct0(km.S30)} alive at day 30, ${pct0(km.S365)} at day 365.`}>
              <defs>
                <linearGradient id="hero-fill" x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor="var(--chart-1)" stopOpacity={0.32} />
                  <stop offset="100%" stopColor="var(--chart-1)" stopOpacity={0} />
                </linearGradient>
                <linearGradient id="hero-stroke" x1="0" x2="1" y1="0" y2="0">
                  <stop offset="0%" stopColor="var(--chart-1)" />
                  <stop offset="100%" stopColor="var(--brand-2)" />
                </linearGradient>
              </defs>
              {[0.25, 0.5, 0.75, 1].map((g) => (
                <g key={g}>
                  <line x1={6} x2={W - 6} y1={yAt(g)} y2={yAt(g)} stroke="var(--chart-grid)" strokeDasharray="3 6" />
                  <text x={W - 6} y={yAt(g) - 5} textAnchor="end" fontSize={11} fill="var(--muted-foreground)" className="num">{g * 100}%</text>
                </g>
              ))}
              <line x1={6} x2={W - 6} y1={H - 6} y2={H - 6} stroke="var(--chart-grid)" />
              <path d={area} fill="url(#hero-fill)" className="animate-fade" />
              <path d={line} pathLength={1} fill="none" stroke="url(#hero-stroke)" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" className="animate-draw" />
              {medX !== null && (
                <g className="animate-fade">
                  <line x1={medX} x2={medX} y1={yAt(0.5)} y2={H - 6} stroke="var(--danger)" strokeDasharray="3 4" strokeOpacity={0.8} />
                  <circle cx={medX} cy={yAt(0.5)} r={7} fill="var(--danger)" fillOpacity={0.18} />
                  <circle cx={medX} cy={yAt(0.5)} r={3.5} fill="var(--card)" stroke="var(--danger)" strokeWidth={2} />
                </g>
              )}
            </svg>
            <div className="mt-2 flex justify-between font-mono text-[11px] text-muted-foreground">
              <span>day 0</span>
              {medX !== null && <span className="text-danger">half are dead by day {Math.round(km.medianDays!)}</span>}
              <span>day {fmtInt(Math.round(tMax))}</span>
            </div>
          </div>
        </div>
        <p className="flex flex-wrap items-center gap-1.5 border-t px-5 py-2.5 text-[11px] text-muted-foreground">
          <Database className="size-3.5" aria-hidden />
          Kaplan–Meier on onchain data{snapshot ? `, snapshot ${snapshot.replace(/\.json(\.gz)?$/, "")}` : ""} · Data:
          <a href="https://www.coingecko.com" target="_blank" rel="noopener noreferrer" className="underline decoration-border underline-offset-2 hover:text-brand">CoinGecko</a>
        </p>
      </div>
    </div>
  );
}

function Hero({ s }: { s: HomeStats }) {
  return (
    <section className="relative isolate pt-6 pb-16 text-center md:pt-14 md:pb-20" aria-labelledby="hero-h">
      <Backdrop />
      <a
        href="https://www.coingecko.com"
        target="_blank"
        rel="noopener noreferrer"
        className="animate-rise inline-flex items-center gap-2 rounded-full border border-brand/25 bg-[color-mix(in_oklab,var(--brand)_8%,var(--background))] py-1 pr-3 pl-2.5 text-xs font-medium text-brand shadow-card transition-colors duration-200 hover:border-brand/50 dark:shadow-none"
      >
        <span className="animate-pulse-dot size-1.5 rounded-full bg-current" aria-hidden />
        Live on Solana devnet · Data by CoinGecko
        <ArrowUpRight className="size-3.5" aria-hidden />
      </a>
      <h1 id="hero-h" className="animate-rise mx-auto mt-6 max-w-4xl text-[2.6rem] leading-[1.06] font-extrabold tracking-[-0.03em] [--rise-delay:60ms] sm:text-6xl lg:text-[4.25rem]">
        <span className="block">Every pool has a lifespan.</span>
        <span className="text-gradient block pb-1">Know it before you ape.</span>
      </h1>
      <p className="animate-rise mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-muted-foreground [--rise-delay:120ms]">
        Insurers price death with life tables. Actuary does the same for{" "}
        {s.snapshotPools ? <strong className="font-semibold text-foreground">{fmtInt(s.snapshotPools)} Solana pools</strong> : "Solana pools"}: how many survive each
        day, how they die, and what the graveyard does to your backtest, your swap and your LP position.
      </p>
      <div className="animate-rise mt-9 flex flex-wrap items-center justify-center gap-3 [--rise-delay:180ms]">
        <Button asChild size="lg" className="h-11 px-6">
          <Link href="/risk">
            <ShieldCheck aria-hidden /> Check a pool
          </Link>
        </Button>
        <Button asChild size="lg" variant="outline" className="h-11 px-6">
          <Link href="/backtest">
            <Skull aria-hidden /> Expose survivorship bias
          </Link>
        </Button>
      </div>
      <p className="mt-5 flex items-center justify-center gap-2 text-sm text-muted-foreground">
        <BadgeCheck className="size-4 text-brand" aria-hidden />
        Devnet &amp; paper trading only. Not financial advice.
      </p>
      {s.km && <HeroWindow km={s.km} snapshot={s.snapshot} />}
    </section>
  );
}

const HOT_TAG = "rounded-full bg-primary-gradient px-2.5 py-0.5 text-[11px] font-bold tracking-wide text-primary-foreground uppercase";

/** The flagship features, right under the hero: big cards with a proof element and a CTA each. Numbers come from home-stats only. */
function HotFeatures({ s }: { s: HomeStats }) {
  const naive = s.story?.naive.totalReturnPct;
  const honest = s.story?.honest.totalReturnPct;
  const card = "ring-glow group relative flex flex-col rounded-2xl border border-brand/30 bg-card p-6 shadow-card-lg transition-[border-color,transform] duration-300 ease-(--ease-out) hover:-translate-y-0.5 hover:border-brand/60";
  return (
    <section className="pb-16 md:pb-24" aria-labelledby="hot-h">
      <div className="mx-auto max-w-2xl text-center" data-reveal>
        <span className={HOT_TAG}>Hot features</span>
        <h2 id="hot-h" className="mt-3 text-3xl font-extrabold tracking-[-0.03em] text-balance sm:text-[2.5rem] sm:leading-[1.1]">
          Three things you can try in <span className="text-gradient">ten seconds</span>
        </h2>
      </div>
      <div className="mt-10 grid gap-4 lg:grid-cols-3">
        <article className={card} data-reveal data-testid="hot-risk">
          <div className="flex items-center justify-between">
            <span className={cn("flex size-11 items-center justify-center rounded-xl border", TINT_TILE.indigo)}><ShieldAlert className="size-5" aria-hidden /></span>
            <span className={HOT_TAG}>Hot</span>
          </div>
          <h3 className="mt-5 text-xl font-bold">Pre-Trade Risk Card</h3>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            Know if a pool is dead before you ape in. Cost from a live Jupiter quote when Jupiter answers, checked against a cost model calibrated on Jupiter (the fallback when it does not), an already-dead BLOCK, death odds at 1, 7 and 30 days, and Kelly sizing from past returns of similar pools.
          </p>
          <div className="mt-5 flex flex-wrap items-center gap-2" role="group" aria-label="Verdicts a Risk Card returns">
            <VerdictBadge verdict="ok" /> <VerdictBadge verdict="caution" /> <VerdictBadge verdict="block" />
            <span className="inline-flex items-center gap-1 rounded-full border border-brand/40 bg-brand/10 px-2.5 py-1 text-xs font-semibold text-brand"><BadgeCheck className="size-3.5" aria-hidden />Jupiter-calibrated</span>
          </div>
          <ExampleLinks className="mt-4" examples={RISK_EXAMPLES} hrefs={RISK_EXAMPLES.map(riskExampleHref)} />
          <div className="mt-auto pt-6">
          <Button asChild size="lg" className="h-11 w-full">
            <Link href="/risk">Check a pool <ArrowRight aria-hidden /></Link>
          </Button>
          </div>
        </article>

        <article className={card} data-reveal data-reveal-delay={90} data-testid="hot-backtest">
          <div className="flex items-center justify-between">
            <span className={cn("flex size-11 items-center justify-center rounded-xl border", TINT_TILE.pink)}><FlaskConical className="size-5" aria-hidden /></span>
            <span className={HOT_TAG}>Hot</span>
          </div>
          <h3 className="mt-5 text-xl font-bold">Graveyard Backtester</h3>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            Survivorship bias, exposed. Run the same strategy on survivors only and on the full graveyard with costs, and see how much the naive backtest lies.
          </p>
          {naive != null && honest != null && (
            <dl className="mt-5 grid grid-cols-2 gap-2 text-center">
              <div className="rounded-xl border bg-muted/50 px-3 py-2.5">
                <dt className="text-[11px] text-muted-foreground">Naive return</dt>
                <dd className="num text-xl font-semibold">{signed(naive)}</dd>
              </div>
              <div className="rounded-xl border border-brand/30 bg-brand/[0.07] px-3 py-2.5">
                <dt className="text-[11px] text-muted-foreground">Honest return</dt>
                <dd className={cn("num text-xl font-semibold", honest >= 0 ? "text-success" : "text-danger")}>{signed(honest)}</dd>
              </div>
            </dl>
          )}
          <div className="mt-auto pt-6">
          <Button asChild size="lg" className="h-11 w-full">
            <Link href="/backtest">Run the backtest <ArrowRight aria-hidden /></Link>
          </Button>
          </div>
        </article>

        <article className={card} data-reveal data-reveal-delay={180} data-testid="hot-receipts">
          <div className="flex items-center justify-between">
            <span className={cn("flex size-11 items-center justify-center rounded-xl border", TINT_TILE.violet)}><ReceiptText className="size-5" aria-hidden /></span>
            <span className={HOT_TAG}>New</span>
          </div>
          <h3 className="mt-5 text-xl font-bold">Verifiable receipts + Blink</h3>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            Hash a result and anchor it on Solana devnet with the Memo program. Anyone can verify it, and every Risk Card shares as a Blink.
          </p>
          <p className="mt-5 flex items-center gap-2 rounded-xl border bg-muted/50 px-3 py-2.5 font-mono text-[11px] text-muted-foreground">
            <FileCheck2 className="size-4 shrink-0 text-brand" aria-hidden />
            <span className="truncate">memo · devnet · verifiable by anyone</span>
          </p>
          <div className="mt-auto pt-6">
          <Button asChild size="lg" className="h-11 w-full">
            <Link href="/receipts">Verify a receipt <ArrowRight aria-hidden /></Link>
          </Button>
          </div>
        </article>
      </div>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-x-2 gap-y-2 text-sm text-muted-foreground" data-reveal>
        <span className="font-medium text-foreground">Also:</span>
        {SECONDARY.map(({ href, title, icon: Icon }) => (
          <Link key={href} href={href} className="inline-flex items-center gap-1.5 rounded-full border bg-card px-3 py-1.5 transition-colors hover:border-brand/40 hover:text-foreground">
            <Icon className="size-3.5 text-brand" aria-hidden /> {title}
          </Link>
        ))}
      </div>
    </section>
  );
}

/** Key numbers as a row of big gradient figures (all real, from the snapshot and the model). */
function StatRow({ s }: { s: HomeStats }) {
  const items: { v: string; k: string }[] = [];
  if (s.snapshotPools) items.push({ v: fmtInt(s.snapshotPools), k: "Solana pools tracked" });
  if (s.km?.medianDays) items.push({ v: `${Math.round(s.km.medianDays)}d`, k: "median pool lifespan" });
  if (s.km) items.push({ v: pct0(s.km.S30), k: "still alive at day 30" });
  if (s.deaths) items.push({ v: fmtInt(s.deaths.died), k: "deaths on record" });
  if (!items.length) return null;
  return (
    <section aria-label="Key numbers" className="relative left-1/2 w-screen -translate-x-1/2 border-y bg-card/50 dark:bg-transparent">
      <dl className={cn("mx-auto grid max-w-6xl grid-cols-2 px-4 md:px-6", items.length >= 4 ? "md:grid-cols-4" : "md:grid-cols-3")}>
        {items.map((it, i) => (
          <div key={it.k} className={cn("px-4 py-9 text-center md:py-11", i > 0 && "md:border-l", i % 2 === 1 && "max-md:border-l", i >= 2 && "max-md:border-t")} data-reveal data-reveal-delay={i * 70}>
            <dd className="text-gradient num text-4xl font-semibold tracking-tight sm:text-5xl">{it.v}</dd>
            <dt className="mt-2 text-sm text-muted-foreground">{it.k}</dt>
          </div>
        ))}
      </dl>
      <p className="flex items-center justify-center gap-1.5 border-t py-2.5 text-[11px] text-muted-foreground">
        <Database className="size-3.5" aria-hidden />
        Data: <a href="https://www.coingecko.com" target="_blank" rel="noopener noreferrer" className="underline decoration-border underline-offset-2 hover:text-brand">CoinGecko</a> · Powered by CoinGecko API
      </p>
    </section>
  );
}

function SectionTitle({ eyebrow, title, children, id }: { eyebrow: string; title: React.ReactNode; children?: React.ReactNode; id: string }) {
  return (
    <div className="mx-auto max-w-2xl text-center" data-reveal>
      <SakuraDivider className="mb-5" />
      <Eyebrow>{eyebrow}</Eyebrow>
      <h2 id={id} className="mt-3 text-3xl font-extrabold tracking-[-0.03em] text-balance sm:text-[2.5rem] sm:leading-[1.1]">{title}</h2>
      {children && <p className="mt-4 text-base leading-relaxed text-pretty text-muted-foreground sm:text-[17px]">{children}</p>}
    </div>
  );
}

const ENDINGS = [
  {
    key: "survived",
    title: "Survived",
    icon: HeartPulse,
    color: "var(--success)",
    tile: "border-success/20 bg-success/10 text-success",
    text: "text-success",
    body: "Still trading at the snapshot, or a bonding curve that graduated to a real pool. Censored, not dead.",
    vals: [0.3, 0.38, 0.34, 0.46, 0.42, 0.55, 0.5, 0.6, 0.57, 0.68, 0.64, 0.74],
    stopAt: null as number | null,
  },
  {
    key: "silent",
    title: "Went silent",
    icon: Ghost,
    color: "var(--muted-foreground)",
    tile: "border-border-strong bg-muted text-muted-foreground",
    text: "text-foreground",
    body: "No day with $100+ of volume for 14 days. Dead pools rarely announce it; they just stop trading.",
    vals: [0.52, 0.6, 0.55, 0.5, 0.53, 0.44, 0.4, 0.36, 0.36, 0.36, 0.36, 0.36],
    stopAt: 7 as number | null,
  },
  {
    key: "crashed",
    title: "Rugged / −95%",
    icon: Skull,
    color: "var(--danger)",
    tile: "border-danger/20 bg-danger/10 text-danger",
    text: "text-danger",
    body: "Price fell to 5% of its peak and never got back above 10%. The rug, the slow bleed, the dump.",
    vals: [0.4, 0.62, 0.88, 0.8, 0.55, 0.3, 0.12, 0.06, 0.04, 0.035, 0.03, 0.03],
    stopAt: null as number | null,
  },
];

function Endings({ s }: { s: HomeStats }) {
  const counts: Record<string, number | null> = {
    survived: s.deaths?.censored ?? null,
    silent: s.deaths?.inactive ?? null,
    crashed: s.deaths?.crash ?? null,
  };
  const total = s.deaths?.modelPools ?? null;
  return (
    <section className="py-20 md:py-28" aria-labelledby="endings-h">
      <SectionTitle id="endings-h" eyebrow="The death definition" title={<>Three ways a pool&apos;s story ends</>}>
        Actuary follows every pool from its first trade. It keeps living, goes quiet, or crashes. Counts are from the
        {total ? ` ${fmtInt(total)} pools` : " pools"} in the model universe.
      </SectionTitle>
      <div className="mt-14 grid gap-4 md:grid-cols-3">
        {ENDINGS.map((e, idx) => {
          const W = 240, H = 72;
          const last = e.vals.length - 1;
          const upto = e.stopAt ?? last;
          const { d, x, y } = sparkPath(e.vals, upto, W, H);
          const n = counts[e.key];
          const Icon = e.icon;
          return (
            <article key={e.key} className="flex flex-col rounded-2xl border bg-card p-6 shadow-card transition-[border-color,transform] duration-300 ease-(--ease-out) hover:-translate-y-0.5 hover:border-border-strong" data-reveal data-reveal-delay={idx * 90}>
              <div className="flex items-center justify-between">
                <span className={cn("flex size-10 items-center justify-center rounded-xl border", e.tile)}><Icon className="size-[18px]" aria-hidden /></span>
                {n !== null && total ? (
                  <span className="num rounded-full border bg-muted px-2.5 py-0.5 text-[11px] text-muted-foreground">{Math.round((n / total) * 100)}% of pools</span>
                ) : null}
              </div>
              <h3 className="mt-5 text-lg font-bold">{e.title}</h3>
              {n !== null && <p className={cn("num mt-1 text-3xl font-semibold tracking-tight", e.text)}>{fmtInt(n)}</p>}
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{e.body}</p>
              <div className="mt-auto pt-6">
                <svg viewBox={`0 0 ${W} ${H}`} className="block h-[72px] w-full" aria-hidden preserveAspectRatio="none">
                  <defs>
                    <linearGradient id={`end-${e.key}`} x1="0" x2="0" y1="0" y2="1">
                      <stop offset="0%" stopColor={e.color} stopOpacity={0.22} />
                      <stop offset="100%" stopColor={e.color} stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <path d={`${d} L${x(upto).toFixed(1)},${H} L${x(0).toFixed(1)},${H} Z`} fill={`url(#end-${e.key})`} />
                  <path d={d} fill="none" stroke={e.color} strokeWidth={2} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                  {e.stopAt !== null && (
                    <line x1={x(upto)} x2={x(last)} y1={y(e.vals[upto])} y2={y(e.vals[upto])} stroke={e.color} strokeWidth={2} strokeDasharray="1 7" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                  )}
                </svg>
                <p className="mt-2 text-[11px] text-muted-foreground">Illustrative shape, not a real pool.</p>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

/** Feature grid: one bordered container split by hairline dividers. */
function Modules() {
  return (
    <section className="py-20 md:py-28" aria-labelledby="modules-h">
      <SectionTitle id="modules-h" eyebrow="Six tools, one life table" title="Price the death risk everywhere you trade">
        The same survival model runs behind every module, so a backtest, a swap and an LP position all see the graveyard.
      </SectionTitle>
      <div className="mt-14 grid gap-px overflow-hidden rounded-2xl border bg-border shadow-card sm:grid-cols-2 lg:grid-cols-3" data-reveal>
        {MODULES.map(({ href, title, description, question, icon: Icon, tint }) => (
          <Link
            key={href}
            href={href}
            className="group relative flex flex-col bg-card p-7 transition-colors duration-300 ease-(--ease-out) hover:bg-accent focus-visible:z-10"
          >
            <span className={cn("flex size-10 items-center justify-center rounded-xl border", TINT_TILE[tint])}>
              <Icon className="size-[18px]" aria-hidden />
            </span>
            <span className="mt-5 flex items-center justify-between gap-2 text-base font-bold">
              {title}
              <ArrowRight className="size-4 text-muted-foreground transition-transform duration-300 ease-(--ease-out) group-hover:translate-x-1 group-hover:text-brand" aria-hidden />
            </span>
            <span className="mt-2 text-sm leading-relaxed font-medium text-foreground" data-testid="module-question">{question}</span>
            <span className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{description}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}

function Honest({ story }: { story: NonNullable<HomeStats["story"]> }) {
  const rows: { k: string; f: (l: Ledger) => string; tone?: (l: Ledger) => string }[] = [
    { k: "Total return", f: (l) => signed(l.totalReturnPct), tone: (l) => (l.totalReturnPct >= 0 ? "text-success" : "text-danger") },
    { k: "Trades", f: (l) => fmtInt(l.trades) },
    { k: "Win rate", f: (l) => `${l.winRatePct.toFixed(1)}%` },
    { k: "Max drawdown", f: (l) => `${l.maxDrawdownPct.toFixed(1)}%` },
    { k: "Trades in pools dead by end of data", f: (l) => `${l.graveyardTradesPct.toFixed(1)}%` },
  ];
  const p = story.params;
  return (
    <section className="py-20 md:py-28" aria-labelledby="honest-h">
      <SectionTitle id="honest-h" eyebrow="Honest numbers" title={<>Same strategy. <span className="text-gradient">Two ledgers.</span></>}>
        A naive backtest only sees pools that are still alive and pays no costs. The honest one keeps the graveyard, the fees
        and the price impact. Out-of-sample window {story.testStart} to {story.testEnd}.
      </SectionTitle>
      <div className="mt-14 grid items-stretch gap-4 lg:grid-cols-[1.5fr_1fr]">
        <div className="overflow-hidden rounded-2xl border bg-card shadow-card" data-reveal>
          <div className="border-b px-6 py-4 text-sm text-muted-foreground">
            Typical setting: buy at age <span className="num text-foreground">{p.entryAgeDays}d</span> with 24h volume ≥{" "}
            <span className="num text-foreground">{usdK(p.minVolume24hUsd)}</span>, hold <span className="num text-foreground">{p.holdDays}d</span>
          </div>
          <table className="w-full text-sm">
            <caption className="sr-only">Naive versus honest ledger for the typical backtest setting</caption>
            <thead>
              <tr className="text-left">
                <th scope="col" className="px-6 py-3 font-normal text-muted-foreground"><span className="sr-only">Metric</span></th>
                <th scope="col" className="px-4 py-3 text-right font-medium text-muted-foreground">Naive<span className="block text-[11px] font-normal">survivors, no costs</span></th>
                <th scope="col" className="bg-brand/[0.07] px-6 py-3 text-right font-semibold text-brand">
                  Honest<span className="block text-[11px] font-normal text-muted-foreground">graveyard + costs</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.k} className="border-t">
                  <th scope="row" className="px-6 py-3.5 text-left font-normal text-muted-foreground">{r.k}</th>
                  <td className={cn("num px-4 py-3.5 text-right", r.tone?.(story.naive))}>{r.f(story.naive)}</td>
                  <td className={cn("num bg-brand/[0.07] px-6 py-3.5 text-right font-semibold", r.tone?.(story.honest))}>{r.f(story.honest)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="flex items-center gap-1.5 border-t px-6 py-3 text-[11px] text-muted-foreground">
            <Database className="size-3.5" aria-hidden />
            Prices: <a href="https://www.coingecko.com" target="_blank" rel="noopener noreferrer" className="underline decoration-border underline-offset-2 hover:text-brand">CoinGecko</a> onchain OHLCV · Powered by CoinGecko API
          </p>
        </div>
        <div className="grid gap-4">
          <div className="ring-glow relative rounded-2xl border bg-card p-6" data-reveal data-reveal-delay={80}>
            <span className="absolute top-5 right-5 rounded-full bg-primary-gradient px-2.5 py-0.5 text-[11px] font-semibold text-primary-foreground">This setting</span>
            <div className="text-sm text-muted-foreground">Graveyard effect</div>
            <div className="num mt-2 text-4xl font-semibold tracking-tight text-danger">
              {(story.naive.totalReturnPct - story.honest.totalReturnPct).toFixed(0)}<span className="ml-1 text-xl text-muted-foreground">pp</span>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">How much the survivors-only backtest overstates the return.</p>
          </div>
          <div className="rounded-2xl border bg-card p-6 shadow-card" data-reveal data-reveal-delay={160}>
            <div className="text-sm text-muted-foreground">Across all {story.settings} settings tested</div>
            <p className="mt-3 text-sm leading-relaxed">
              <span className="num text-2xl font-semibold text-foreground">{story.naiveProfitable}</span>
              <span className="text-muted-foreground"> look profitable (+20% or more) when you only count survivors. </span>
              <span className="num text-2xl font-semibold text-danger">{story.honestPositive}</span>
              <span className="text-muted-foreground"> stay positive once the graveyard and costs are in.</span>
            </p>
            <Button asChild variant="outline" className="mt-5">
              <Link href="/backtest">Run it yourself <ArrowRight aria-hidden /></Link>
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * What held up and what did not, side by side: the death model works, the edge does not. Every number comes from a
 * committed derived file (getHomeStats().findings); a card whose file is missing is left out.
 */
function Findings({ f }: { f: HomeStats["findings"] }) {
  const pct1 = (x: number) => `${x > 0 ? "+" : ""}${x.toFixed(1)}%`;
  const cards: { held: boolean; title: string; big: string; body: React.ReactNode; href: string; link: string }[] = [];
  if (f.deathModel)
    cards.push({
      held: true,
      title: "Death model",
      big: `AUC ${f.deathModel.auc7.toFixed(2)}`,
      body: <>Predicting death within 7 days, out of time, on {fmtInt(f.deathModel.n7)} pool-days that still traded that day (so silence cannot give it away). Pool age alone scores {f.deathModel.ageOnly7.toFixed(2)}. 1 day {f.deathModel.auc1.toFixed(2)}, 30 days {f.deathModel.auc30.toFixed(2)}.</>,
      href: "/#survival",
      link: "Survival curves",
    });
  if (f.filter)
    cards.push({
      held: false,
      title: "Death filter as a trading edge",
      big: `p = ${f.filter.pOneSided.toFixed(2)}`,
      body: <>Skipping pools with P(death 7d) above {Math.round(f.filter.maxP7d * 100)}% at the typical setting: {pct1(f.filter.filterPct)} vs {pct1(f.filter.placeboPct)} for random skips of the same count. Not significant. Across {f.filter.settings} settings, {f.filter.significantAfterRw} survive a multiple-testing correction.</>,
      href: "/backtest",
      link: "Backtester",
    });
  if (f.kelly)
    cards.push({
      held: false,
      title: "Position sizing edge",
      big: `${f.kelly.replicated} of ${f.kelly.buckets}`,
      body: <>Buckets of similar pools (age × volume × death risk) whose positive past return held after the out-of-time split. So the Risk Card&apos;s historical max size is $0, and it says so.</>,
      href: "/risk",
      link: "Risk Card",
    });
  if (f.cost)
    cards.push({
      held: false,
      title: "Learned depth model",
      big: `${f.cost.learnedDepth.toFixed(2)} vs ${f.cost.singlePool.toFixed(2)}`,
      body: <>Median error against Jupiter on {f.cost.tokens} clean held-out liquid tokens (|log ratio|, lower is better): the fancier model lost to the simple one, so it is shown for reference only. Cards use a live Jupiter quote when Jupiter answers, and say so when the cost is a model estimate (no route, error, rate limit or timeout).</>,
      href: "/risk",
      link: "Risk Card",
    });
  if (!cards.length) return null;
  return (
    <section className="py-20 md:py-28" aria-labelledby="findings-h" data-testid="findings">
      <SectionTitle id="findings-h" eyebrow="What held up, what didn't" title={<>We report the <span className="text-gradient">misses</span> too</>}>
        Every claim was tested out of time against a baseline. Some held. Some did not, and the app changes its behavior
        because of it.
      </SectionTitle>
      <div className="mt-14 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {cards.map((c, i) => (
          <article key={c.title} className="flex flex-col rounded-2xl border bg-card p-6 shadow-card" data-reveal data-reveal-delay={i * 70} data-testid="finding">
            <span
              className={cn(
                "inline-flex w-fit items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold uppercase",
                c.held ? "border-success/40 bg-success/10 text-success" : "border-warning/40 bg-warning/10 text-warning",
              )}
            >
              {c.held ? <BadgeCheck className="size-3.5" aria-hidden /> : <Ghost className="size-3.5" aria-hidden />}
              {c.held ? "Held up" : "Not supported"}
            </span>
            <h3 className="mt-4 text-base font-bold">{c.title}</h3>
            <div className="num mt-2 text-3xl font-semibold tracking-tight">{c.big}</div>
            <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{c.body}</p>
            <Link href={c.href} className="mt-auto inline-flex items-center gap-1 pt-5 text-sm font-medium text-brand hover:underline">
              {c.link} <ArrowRight className="size-3.5" aria-hidden />
            </Link>
          </article>
        ))}
      </div>
      <p className="mt-6 text-center text-xs text-muted-foreground">
        Methods, data and every caveat: <a href="https://github.com/dvct1n/actuary/blob/main/docs/METHODOLOGY.md" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-brand">docs/METHODOLOGY.md</a>
      </p>
    </section>
  );
}

function BuiltWith() {
  const cards: { name: string; body: string; href: string; icon: LucideIcon; tint: string }[] = [
    {
      name: "Solana",
      body: "Receipts anchored with the Memo program on devnet, Risk Cards shared as Blinks (Solana Actions), wallet adapter for signing.",
      href: "https://solana.com",
      icon: FileCheck2,
      tint: TINT_TILE.indigo,
    },
    {
      name: "CoinGecko API",
      body: "Onchain DEX data behind every number here: Solana pools, daily OHLCV, trades and token info.",
      href: "https://www.coingecko.com",
      icon: Database,
      tint: TINT_TILE.violet,
    },
  ];
  return (
    <section className="pt-20 pb-6 md:pt-24" aria-labelledby="built-h">
      <SectionTitle id="built-h" eyebrow="Built with" title="Open data, onchain receipts" />
      <div className="mx-auto mt-12 grid max-w-4xl gap-4 sm:grid-cols-2">
        {cards.map(({ name, body, href, icon: Icon, tint }, i) => (
          <a
            key={name}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            data-reveal
            data-reveal-delay={i * 90}
            className="group flex gap-4 rounded-2xl border bg-card p-6 shadow-card transition-colors duration-200 hover:border-brand/40"
          >
            <span className={cn("flex size-10 shrink-0 items-center justify-center rounded-xl border", tint)}><Icon className="size-[18px]" aria-hidden /></span>
            <span>
              <span className="flex items-center gap-1.5 text-base font-bold">
                {name} <ArrowUpRight className="size-4 text-muted-foreground transition-colors group-hover:text-brand" aria-hidden />
              </span>
              <span className="mt-1.5 block text-sm leading-relaxed text-muted-foreground">{body}</span>
            </span>
          </a>
        ))}
      </div>
    </section>
  );
}

export default async function Home() {
  const s = await getHomeStats();
  return (
    <div>
      <RevealObserver />
      <Hero s={s} />
      <HotFeatures s={s} />
      <StatRow s={s} />
      {s.story && <Honest story={s.story} />}
      <Findings f={s.findings} />
      <Endings s={s} />
      <section className="scroll-mt-24" id="survival" aria-labelledby="survival-h">
        <SectionTitle id="survival-h" eyebrow="Kaplan–Meier life table" title={<>How long do Solana pools <span className="text-gradient">live</span>?</>}>
          Hover or use the arrow keys to read the curve. Split it by launch liquidity, volume, mint authority, pool type or year.
        </SectionTitle>
        <div className="mt-12" data-reveal>
          <SurvivalPanel />
        </div>
      </section>
      <Modules />
      <BuiltWith />
    </div>
  );
}
