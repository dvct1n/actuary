import Link from "next/link";
import {
  ArrowRight, ArrowUpRight, BadgeCheck, CircleDot, Database, FileCheck2, Ghost, HeartPulse, ShieldCheck, Skull, Sparkles, Zap,
  type LucideIcon,
} from "lucide-react";
import SurvivalPanel from "@/components/SurvivalPanel";
import RevealObserver from "@/components/home/RevealObserver";
import { NAV, TINT_HOVER, TINT_TILE } from "@/components/nav";
import { Button } from "@/components/ui/button";
import { getHomeStats, type HomeStats, type Ledger } from "@/lib/server/home-stats";
import { cn } from "@/lib/utils";

const MODULES = NAV.filter((n) => n.href !== "/");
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

function FloatingDots() {
  // Decorative, softly blurred "coins": alive green, dead coral, violet and teal accents.
  return (
    <div className="pointer-events-none absolute inset-0 -z-10" aria-hidden>
      <div className="absolute -top-24 left-[6%] size-[420px] rounded-full bg-primary/[0.09] blur-[110px]" />
      <div className="absolute top-40 right-[2%] size-[380px] rounded-full bg-destructive/[0.08] blur-[110px]" />
      <span className="animate-float absolute top-[10%] left-[47%] size-5 rounded-full bg-primary/70 blur-[2px]" />
      <span className="animate-float absolute top-[94%] left-[24%] size-3 rounded-full bg-destructive/70 blur-[1.5px] [animation-delay:-3s]" />
      <span className="animate-float absolute top-[2%] right-[6%] size-9 rounded-full border border-violet/40 bg-violet/20 blur-[3px] [animation-delay:-5s]" />
      <span className="animate-float absolute bottom-[4%] left-[38%] size-7 rounded-full border border-primary/30 bg-primary/15 blur-[4px] [animation-delay:-2s]" />
      <span className="animate-float absolute top-[52%] left-[50%] size-2 rounded-full bg-teal/80 blur-[1px] [animation-delay:-6s]" />
    </div>
  );
}

function HeroCard({ km, snapshot }: { km: NonNullable<HomeStats["km"]>; snapshot: string | null }) {
  const W = 520, H = 210;
  const { line, area } = kmPath(km.points, W, H);
  const tMax = Math.max(...km.points.map((p) => p.t));
  const medX = km.medianDays ? 6 + (km.medianDays / tMax) * (W - 12) : null;
  const yAt = (s: number) => 6 + (1 - s) * (H - 12);
  return (
    <div className="glow-primary relative rounded-3xl border bg-card/90 p-5 backdrop-blur sm:p-6">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 font-display text-sm font-medium">
          <span className="flex size-8 items-center justify-center rounded-xl bg-primary/15 text-primary"><HeartPulse className="size-4" aria-hidden /></span>
          Life table · all Solana pools
        </div>
        <span className="rounded-full border bg-surface px-2.5 py-1 font-mono text-[11px] text-muted-foreground">n = {fmtInt(km.n)}</span>
      </div>
      <div className="relative mt-5">
        <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full overflow-visible" role="img" aria-label={`Kaplan-Meier survival of ${fmtInt(km.n)} Solana pools over ${Math.round(tMax)} days: ${pct0(km.S30)} alive at day 30, ${pct0(km.S365)} at day 365.`}>
          <defs>
            <linearGradient id="hero-fill" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.32} />
              <stop offset="100%" stopColor="var(--primary)" stopOpacity={0} />
            </linearGradient>
            <filter id="hero-glow" x="-5%" y="-20%" width="110%" height="140%"><feGaussianBlur stdDeviation="5" /></filter>
          </defs>
          {[0.25, 0.5, 0.75, 1].map((g) => (
            <g key={g}>
              <line x1={6} x2={W - 6} y1={yAt(g)} y2={yAt(g)} stroke="var(--chart-grid)" strokeDasharray="3 6" />
              <text x={W - 6} y={yAt(g) - 5} textAnchor="end" fontSize={11} fill="var(--muted-foreground)" className="num">{g * 100}%</text>
            </g>
          ))}
          <line x1={6} x2={W - 6} y1={H - 6} y2={H - 6} stroke="var(--chart-grid)" />
          <path d={area} fill="url(#hero-fill)" className="animate-fade" />
          <path d={line} pathLength={1} fill="none" stroke="var(--primary)" strokeWidth={7} strokeOpacity={0.45} filter="url(#hero-glow)" className="animate-draw" />
          <path d={line} pathLength={1} fill="none" stroke="var(--primary)" strokeWidth={2.75} strokeLinecap="round" strokeLinejoin="round" className="animate-draw" />
          {medX !== null && (
            <g className="animate-fade">
              <line x1={medX} x2={medX} y1={yAt(0.5)} y2={H - 6} stroke="var(--destructive)" strokeDasharray="3 4" strokeOpacity={0.85} />
              <circle cx={medX} cy={yAt(0.5)} r={7} fill="var(--destructive)" fillOpacity={0.2} />
              <circle cx={medX} cy={yAt(0.5)} r={4} fill="var(--background)" stroke="var(--destructive)" strokeWidth={2} />
            </g>
          )}
        </svg>
        <div className="mt-2 flex justify-between font-mono text-[11px] text-muted-foreground">
          <span>day 0</span>
          {medX !== null && <span className="text-danger">half are dead by day {Math.round(km.medianDays!)}</span>}
          <span>day {fmtInt(Math.round(tMax))}</span>
        </div>
      </div>
      <dl className="mt-5 grid grid-cols-3 gap-2.5">
        {[
          { k: "Alive at 7d", v: pct0(km.S7), c: "text-success", b: "border-primary/20 bg-primary/[0.06]" },
          { k: "Alive at 30d", v: pct0(km.S30), c: "text-success", b: "border-primary/20 bg-primary/[0.06]" },
          { k: "Median life", v: `${Math.round(km.medianDays ?? 0)}d`, c: "text-danger", b: "border-destructive/25 bg-destructive/[0.07]" },
        ].map((s) => (
          <div key={s.k} className={cn("rounded-2xl border px-3 py-3 sm:px-4", s.b)}>
            <dt className="font-display text-[11px] text-muted-foreground sm:text-xs">{s.k}</dt>
            <dd className={cn("num mt-1 text-2xl font-semibold tracking-tight sm:text-3xl", s.c)}>{s.v}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
        <Database className="size-3.5" aria-hidden />
        Kaplan–Meier on onchain data{snapshot ? `, snapshot ${snapshot.replace(/\.json(\.gz)?$/, "")}` : ""} · Data:
        <a href="https://www.coingecko.com" target="_blank" rel="noopener noreferrer" className="underline decoration-border underline-offset-2 hover:text-primary">CoinGecko</a>
      </p>
    </div>
  );
}

function Hero({ s }: { s: HomeStats }) {
  return (
    <section className="relative isolate pt-4 pb-16 md:pt-10 md:pb-24" aria-labelledby="hero-h">
      <FloatingDots />
      <div className="grid items-center gap-12 lg:grid-cols-[1.12fr_1fr] lg:gap-12">
        <div>
          <a
            href="https://www.coingecko.com"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex flex-wrap items-center gap-2 rounded-full border border-primary/25 bg-primary/[0.07] py-1.5 pr-3.5 pl-1.5 font-display text-sm text-foreground/90 transition-colors hover:border-primary/50"
          >
            <span className="flex items-center gap-1.5 rounded-full bg-primary px-2.5 py-0.5 text-xs font-semibold text-primary-foreground">
              <span className="animate-pulse-dot size-1.5 rounded-full bg-primary-foreground" aria-hidden /> Live
            </span>
            on Solana devnet · Data by CoinGecko
            <ArrowUpRight className="size-3.5 text-muted-foreground" aria-hidden />
          </a>
          <h1 id="hero-h" className="mt-7 font-display text-[2.5rem] leading-[1.05] font-semibold tracking-tight sm:text-6xl lg:text-[3.3rem] xl:text-[3.85rem]">
            <span className="block text-primary lg:whitespace-nowrap">Every pool has a lifespan.</span>
            <span className="block text-[#ff5c7a] lg:whitespace-nowrap">Know it before you ape.</span>
          </h1>
          <p className="mt-6 max-w-xl text-lg leading-relaxed text-muted-foreground">
            Insurers price death with life tables. Actuary does the same for{" "}
            {s.snapshotPools ? <strong className="font-semibold text-foreground">{fmtInt(s.snapshotPools)} Solana pools</strong> : "Solana pools"}: how many survive each
            day, how they die, and what the graveyard does to your backtest, your swap and your LP position.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Button asChild size="lg" className="h-12 px-7 text-base">
              <Link href="/risk">
                <ShieldCheck aria-hidden /> Run the Risk Card
              </Link>
            </Button>
            <Button asChild size="lg" variant="outline" className="h-12 px-7 text-base hover:border-destructive/50 hover:text-[#ff8aa0]">
              <Link href="/backtest">
                <Skull aria-hidden /> See the Graveyard
              </Link>
            </Button>
          </div>
          <p className="mt-5 flex items-center gap-2 text-sm text-muted-foreground">
            <BadgeCheck className="size-4 text-primary" aria-hidden />
            Devnet &amp; paper trading only. Not financial advice.
          </p>
        </div>
        {s.km && <HeroCard km={s.km} snapshot={s.snapshot} />}
      </div>
    </section>
  );
}

function Marquee({ s }: { s: HomeStats }) {
  const items: { text: string; tone: string }[] = [];
  if (s.snapshotPools) items.push({ text: `${fmtInt(s.snapshotPools)} pools tracked`, tone: "text-primary" });
  if (s.km?.medianDays) items.push({ text: `median lifespan ${Math.round(s.km.medianDays)} days`, tone: "text-[#ff5c7a]" });
  if (s.km) items.push({ text: `S(30d) ${pct0(s.km.S30)}`, tone: "text-violet" });
  if (s.deaths) items.push({ text: `${fmtInt(s.deaths.died)} deaths on record`, tone: "text-foreground" });
  if (s.km) items.push({ text: `S(365d) ${pct0(s.km.S365)}`, tone: "text-teal" });
  items.push({ text: "honest vs naive", tone: "text-primary" });
  if (s.story) items.push({ text: `${s.story.settings} backtest settings`, tone: "text-[#ff5c7a]" });
  items.push({ text: "receipts on Solana", tone: "text-violet" });
  if (s.deaths) items.push({ text: `${fmtInt(s.deaths.crash)} crashed −95%`, tone: "text-foreground" });
  items.push({ text: "data by CoinGecko", tone: "text-teal" });
  const icons = [Sparkles, Zap, CircleDot, HeartPulse];
  const row = (hidden: boolean) => (
    <ul className="flex shrink-0 items-center" aria-hidden={hidden || undefined}>
      {items.map((it, i) => {
        const Icon = icons[i % icons.length];
        return (
          <li key={i} className="flex items-center">
            <span className={cn("px-6 font-display text-xl font-semibold whitespace-nowrap sm:text-2xl", it.tone)}>{it.text}</span>
            <Icon className="size-4 text-muted-foreground/60" aria-hidden />
          </li>
        );
      })}
    </ul>
  );
  return (
    <section aria-label="Key numbers" className="marquee-pause relative left-1/2 w-screen -translate-x-1/2 border-y border-border/60 bg-surface/80 py-5">
      <div className="flex overflow-hidden [mask-image:linear-gradient(90deg,transparent,#000_8%,#000_92%,transparent)]">
        <div className="animate-marquee flex w-max">
          {row(false)}
          {row(true)}
        </div>
      </div>
    </section>
  );
}

function SectionTitle({ eyebrow, title, children, id }: { eyebrow: string; title: React.ReactNode; children?: React.ReactNode; id: string }) {
  return (
    <div className="mx-auto max-w-2xl text-center" data-reveal>
      <span className="inline-flex rounded-full border bg-card px-3 py-1 font-display text-xs font-medium tracking-wide text-muted-foreground">{eyebrow}</span>
      <h2 id={id} className="mt-4 font-display text-3xl font-semibold tracking-tight text-balance sm:text-[2.6rem] sm:leading-[1.1]">{title}</h2>
      {children && <p className="mt-4 text-base leading-relaxed text-pretty text-muted-foreground sm:text-lg">{children}</p>}
    </div>
  );
}

const ENDINGS = [
  {
    key: "survived",
    title: "Survived",
    icon: HeartPulse,
    color: "var(--primary)",
    card: "border-primary/20 bg-primary/[0.045]",
    tile: "bg-primary/15 text-primary",
    text: "text-success",
    body: "Still trading at the snapshot, or a bonding curve that graduated to a real pool. Censored, not dead.",
    vals: [0.3, 0.38, 0.34, 0.46, 0.42, 0.55, 0.5, 0.6, 0.57, 0.68, 0.64, 0.74],
    stopAt: null as number | null,
  },
  {
    key: "silent",
    title: "Went silent",
    icon: Ghost,
    color: "#9ba89b",
    card: "border-border bg-card",
    tile: "bg-muted text-muted-foreground",
    text: "text-foreground",
    body: "No day with $100+ of volume for 14 days. Dead pools rarely announce it; they just stop trading.",
    vals: [0.52, 0.6, 0.55, 0.5, 0.53, 0.44, 0.4, 0.36, 0.36, 0.36, 0.36, 0.36],
    stopAt: 7 as number | null,
  },
  {
    key: "crashed",
    title: "Rugged / −95%",
    icon: Skull,
    color: "#ff5c7a",
    card: "border-destructive/25 bg-destructive/[0.05]",
    tile: "bg-destructive/15 text-[#ff5c7a]",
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
    <section className="py-16 md:py-24" aria-labelledby="endings-h">
      <SectionTitle id="endings-h" eyebrow="The death definition" title={<>Three ways a pool&apos;s story ends</>}>
        Actuary follows every pool from its first trade. It keeps living, goes quiet, or crashes. Counts are from the
        {total ? ` ${fmtInt(total)} pools` : " pools"} in the model universe.
      </SectionTitle>
      <div className="mt-12 grid gap-5 md:grid-cols-3">
        {ENDINGS.map((e, idx) => {
          const W = 240, H = 72;
          const last = e.vals.length - 1;
          const upto = e.stopAt ?? last;
          const { d, x, y } = sparkPath(e.vals, upto, W, H);
          const n = counts[e.key];
          const Icon = e.icon;
          return (
            <article key={e.key} className={cn("flex flex-col rounded-3xl border p-6", e.card)} data-reveal data-reveal-delay={idx * 90}>
              <div className="flex items-center justify-between">
                <span className={cn("flex size-11 items-center justify-center rounded-2xl", e.tile)}><Icon className="size-5" aria-hidden /></span>
                {n !== null && total ? (
                  <span className="num rounded-full border bg-background/50 px-2.5 py-1 text-xs text-muted-foreground">{Math.round((n / total) * 100)}% of pools</span>
                ) : null}
              </div>
              <h3 className="mt-5 font-display text-xl font-semibold">{e.title}</h3>
              {n !== null && <p className={cn("num mt-1 text-3xl font-semibold tracking-tight", e.text)}>{fmtInt(n)}</p>}
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{e.body}</p>
              <div className="mt-auto pt-6">
                <svg viewBox={`0 0 ${W} ${H}`} className="block h-[72px] w-full" aria-hidden preserveAspectRatio="none">
                  <defs>
                    <linearGradient id={`end-${e.key}`} x1="0" x2="0" y1="0" y2="1">
                      <stop offset="0%" stopColor={e.color} stopOpacity={0.28} />
                      <stop offset="100%" stopColor={e.color} stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <path d={`${d} L${x(upto).toFixed(1)},${H} L${x(0).toFixed(1)},${H} Z`} fill={`url(#end-${e.key})`} />
                  <path d={d} fill="none" stroke={e.color} strokeWidth={2.5} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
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

function Modules() {
  return (
    <section className="py-16 md:py-24" aria-labelledby="modules-h">
      <SectionTitle id="modules-h" eyebrow="Six tools, one life table" title="Price the death risk everywhere you trade">
        The same survival model runs behind every module, so a backtest, a swap and an LP position all see the graveyard.
      </SectionTitle>
      <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {MODULES.map(({ href, title, description, icon: Icon, tint }, i) => (
          <Link
            key={href}
            href={href}
            data-reveal
            data-reveal-delay={(i % 3) * 80}
            className={cn("group flex flex-col rounded-3xl border bg-card p-6 transition-colors duration-200 hover:bg-[#111611]", TINT_HOVER[tint])}
          >
            <span className={cn("flex size-12 items-center justify-center rounded-2xl border", TINT_TILE[tint])}>
              <Icon className="size-[22px]" aria-hidden />
            </span>
            <span className="mt-5 flex items-center justify-between gap-2 font-display text-lg font-semibold">
              {title}
              <ArrowRight className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" aria-hidden />
            </span>
            <span className="mt-2 text-sm leading-relaxed text-muted-foreground">{description}</span>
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
    <section className="py-16 md:py-24" aria-labelledby="honest-h">
      <SectionTitle id="honest-h" eyebrow="Honest numbers" title={<>Same strategy. <span className="text-primary">Two ledgers.</span></>}>
        A naive backtest only sees pools that are still alive and pays no costs. The honest one keeps the graveyard, the fees
        and the price impact. Out-of-sample window {story.testStart} to {story.testEnd}.
      </SectionTitle>
      <div className="mt-12 grid items-stretch gap-5 lg:grid-cols-[1.5fr_1fr]">
        <div className="overflow-hidden rounded-3xl border bg-card" data-reveal>
          <div className="border-b px-6 py-4 text-sm text-muted-foreground">
            Typical setting: buy at age <span className="num text-foreground">{p.entryAgeDays}d</span> with 24h volume ≥{" "}
            <span className="num text-foreground">{usdK(p.minVolume24hUsd)}</span>, hold <span className="num text-foreground">{p.holdDays}d</span>
          </div>
          <table className="w-full text-sm">
            <caption className="sr-only">Naive versus honest ledger for the typical backtest setting</caption>
            <thead>
              <tr className="text-left">
                <th scope="col" className="px-6 py-3 font-normal text-muted-foreground"><span className="sr-only">Metric</span></th>
                <th scope="col" className="px-4 py-3 text-right font-display font-medium text-muted-foreground">Naive<span className="block text-[11px] font-normal">survivors, no costs</span></th>
                <th scope="col" className="bg-primary/[0.07] px-6 py-3 text-right font-display font-semibold text-primary">
                  Honest<span className="block text-[11px] font-normal text-muted-foreground">graveyard + costs</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.k} className="border-t border-border/70">
                  <th scope="row" className="px-6 py-3.5 text-left font-normal text-muted-foreground">{r.k}</th>
                  <td className={cn("num px-4 py-3.5 text-right", r.tone?.(story.naive))}>{r.f(story.naive)}</td>
                  <td className={cn("num bg-primary/[0.07] px-6 py-3.5 text-right font-semibold", r.tone?.(story.honest))}>{r.f(story.honest)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="flex items-center gap-1.5 border-t px-6 py-3 text-[11px] text-muted-foreground">
            <Database className="size-3.5" aria-hidden />
            Prices: <a href="https://www.coingecko.com" target="_blank" rel="noopener noreferrer" className="underline decoration-border underline-offset-2 hover:text-primary">CoinGecko</a> onchain OHLCV · Powered by CoinGecko API
          </p>
        </div>
        <div className="grid gap-5">
          <div className="rounded-3xl border border-destructive/25 bg-destructive/[0.05] p-6" data-reveal data-reveal-delay={80}>
            <div className="font-display text-sm text-muted-foreground">Graveyard effect, this setting</div>
            <div className="num mt-2 text-4xl font-semibold tracking-tight text-danger">
              {(story.naive.totalReturnPct - story.honest.totalReturnPct).toFixed(0)}<span className="ml-1 text-xl text-muted-foreground">pp</span>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">How much the survivors-only backtest overstates the return.</p>
          </div>
          <div className="rounded-3xl border bg-card p-6" data-reveal data-reveal-delay={160}>
            <div className="font-display text-sm text-muted-foreground">Across all {story.settings} settings tested</div>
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

function BuiltWith() {
  const cards: { name: string; body: string; href: string; icon: LucideIcon; tint: string }[] = [
    {
      name: "Solana",
      body: "Receipts anchored with the Memo program on devnet, Risk Cards shared as Blinks (Solana Actions), wallet adapter for signing.",
      href: "https://solana.com",
      icon: FileCheck2,
      tint: "border-violet/25 bg-violet/10 text-violet",
    },
    {
      name: "CoinGecko API",
      body: "Onchain DEX data behind every number here: Solana pools, daily OHLCV, trades and token info.",
      href: "https://www.coingecko.com",
      icon: Database,
      tint: "border-primary/25 bg-primary/10 text-primary",
    },
  ];
  return (
    <section className="pt-20 pb-6 md:pt-24" aria-labelledby="built-h">
      <SectionTitle id="built-h" eyebrow="Built with" title="Open data, onchain receipts" />
      <div className="mx-auto mt-10 grid max-w-4xl gap-4 sm:grid-cols-2">
        {cards.map(({ name, body, href, icon: Icon, tint }, i) => (
          <a
            key={name}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            data-reveal
            data-reveal-delay={i * 90}
            className="group flex gap-4 rounded-3xl border bg-card p-6 transition-colors hover:border-foreground/20"
          >
            <span className={cn("flex size-12 shrink-0 items-center justify-center rounded-2xl border", tint)}><Icon className="size-[22px]" aria-hidden /></span>
            <span>
              <span className="flex items-center gap-1.5 font-display text-lg font-semibold">
                {name} <ArrowUpRight className="size-4 text-muted-foreground transition-colors group-hover:text-foreground" aria-hidden />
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
      <Marquee s={s} />
      <Endings s={s} />
      <section className="scroll-mt-24" id="survival" aria-labelledby="survival-h">
        <SectionTitle id="survival-h" eyebrow="Kaplan–Meier life table" title={<>How long do Solana pools <span className="text-primary">live</span>?</>}>
          Hover or use the arrow keys to read the curve. Split it by launch liquidity, volume, mint authority, pool type or year.
        </SectionTitle>
        <div className="mt-10" data-reveal>
          <SurvivalPanel />
        </div>
      </section>
      <Modules />
      {s.story && <Honest story={s.story} />}
      <BuiltWith />
    </div>
  );
}
