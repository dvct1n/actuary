import { cn } from "@/lib/utils";

/*
 * Hand-drawn Mount Fuji + sakura scene (original inline SVG, no images). Theme-aware purely through CSS:
 *  - shared shapes (mountain, hills, branch, blossoms) are filled with --scene-* tokens from globals.css, which differ for
 *    :root (DAY) and .dark (NIGHT) and cross-fade through a CSS transition on fill;
 *  - theme-only pieces (sky, sun + clouds, moon + stars + lanterns) are drawn twice and toggled with .scene-day /
 *    .scene-night opacity under .dark.
 * Nothing reads the theme in JS, so server and client markup are identical (no hydration mismatch). All geometry is
 * computed once at module load from fixed seeds. Decorative only: aria-hidden, pointer-events none.
 */

type Variant = "hero" | "band";

/** Small deterministic PRNG (LCG) so the scene is the same on every render. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const f = (n: number) => n.toFixed(1);

/* ---------- Mount Fuji, in a 1000 x 420 box ---------- */
const MW = 1000, MH = 420, TOP = 110, HALF_TOP = 44, K = 2.1;
/** Slope height at parameter t (0 = summit rim, 1 = foot): steep near the top, flattening out at the base. */
const slopeY = (t: number) => TOP + (MH - TOP) * (1 - Math.exp(-K * t)) / (1 - Math.exp(-K));
const slopeX = (t: number, side: -1 | 1) => MW / 2 + side * (HALF_TOP + t * (MW / 2 - HALF_TOP));
/** The summit is a shallow crater rim, not a point. */
const RIM: [number, number][] = [[-40, 0], [-29, -4], [-17, 1], [-6, -3], [6, 0], [17, -5], [28, -1], [40, 0]];

function slope(from: number, to: number, side: -1 | 1, n = 28) {
  const pts: string[] = [];
  for (let i = 0; i <= n; i++) {
    const t = from + ((to - from) * i) / n;
    pts.push(`${f(slopeX(t, side))},${f(slopeY(t))}`);
  }
  return pts;
}
const rim = RIM.map(([dx, dy]) => `${f(MW / 2 + dx)},${f(TOP + dy)}`);

const MOUNTAIN = `M${[...slope(1, 0, -1), ...rim, ...slope(0, 1, 1)].join(" L")} Z`;

/** Snow cap: the summit down to TS, closed by a jagged line of drips that run further down the ravines near the centre. */
const SNOW_T = 0.17;
const SNOW = (() => {
  const TS = SNOW_T;
  const ys = slopeY(TS);
  const L = slopeX(TS, -1), R = slopeX(TS, 1);
  const r = rng(7);
  const n = 15;
  const pts: string[] = [];
  for (let i = 0; i < n; i++) {
    const x0 = R - ((R - L) * i) / n;
    const w = (R - L) / n;
    const centre = 1 - Math.abs(x0 - w / 2 - MW / 2) / ((R - L) / 2);
    const valley = ys + 2 + r() * 5;
    const tip = ys + (6 + r() * 26) * (0.3 + 0.9 * centre);
    if (i > 0) pts.push(`${f(x0)},${f(valley)}`);
    pts.push(`${f(x0 - w * (0.35 + r() * 0.3))},${f(tip)}`);
  }
  return `M${[...slope(TS, 0, -1, 14), ...rim, ...slope(0, TS, 1, 14)].join(" L")} L${pts.join(" L")} Z`;
})();

/** The left face is in shade (light comes from the sun / moon on the right). */
const SHADE = `M0,0 L${MW / 2 + 4},${TOP - 8} C${MW / 2 - 14},170 ${MW / 2 - 40},300 ${MW / 2 - 70},${MH} L0,${MH} Z`;

/** Faint ravines fanning down from the snow line. */
const RAVINES = (() => {
  const r = rng(11);
  const y0 = slopeY(SNOW_T) + 8;
  const out: string[] = [];
  for (const side of [-1, 1] as const) {
    for (let i = 0; i < 4; i++) {
      const x0 = MW / 2 + side * (14 + i * 30 + r() * 8);
      const x1 = x0 + side * (16 + i * 22 + r() * 10);
      const y1 = y0 + 46 + r() * 60 - i * 6;
      out.push(`M${f(x0)},${f(y0)} Q${f(x0 + side * 4)},${f((y0 + y1) / 2)} ${f(x1)},${f(y1)}`);
    }
  }
  return out.join(" ");
})();

function Fuji({ id }: { id: string }) {
  return (
    <svg viewBox={`0 0 ${MW} ${MH}`} className="block h-auto w-full" preserveAspectRatio="xMidYMax meet">
      <defs>
        <clipPath id={`${id}-m`}>
          <path d={MOUNTAIN} />
        </clipPath>
        <linearGradient id={`${id}-haze`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0.35" stopColor="var(--scene-mist)" stopOpacity={0} />
          <stop offset="1" stopColor="var(--scene-mist)" stopOpacity={0.95} />
        </linearGradient>
      </defs>
      <path d={MOUNTAIN} fill="var(--scene-mtn)" />
      <g clipPath={`url(#${id}-m)`}>
        <path d={SHADE} fill="var(--scene-mtn-shade)" />
        <path d={RAVINES} fill="none" stroke="var(--scene-mtn-shade)" strokeOpacity={0.5} strokeWidth={1.5} strokeLinecap="round" />
        <path d={SNOW} fill="var(--scene-snow)" />
        <path d={SHADE} fill="var(--scene-snow-shade)" clipPath={`url(#${id}-s)`} />
        <rect width={MW} height={MH} fill={`url(#${id}-haze)`} />
      </g>
      <clipPath id={`${id}-s`}>
        <path d={SNOW} />
      </clipPath>
    </svg>
  );
}

/* ---------- distant hills, near hills with a small pagoda ---------- */
function hillPath(seed: number, w: number, h: number, base: number, amp: number, bumps: number) {
  const r = rng(seed);
  let d = `M0,${h} L0,${f(base - r() * amp)}`;
  const step = w / bumps;
  for (let i = 1; i <= bumps; i++) {
    const x = i * step;
    const y = base - r() * amp;
    d += ` Q${f(x - step / 2)},${f(base - amp - r() * amp * 0.8)} ${f(x)},${f(y)}`;
  }
  return `${d} L${w},${h} Z`;
}
const FAR_HILLS = hillPath(3, 1600, 120, 70, 34, 7);
const NEAR_HILLS = hillPath(19, 1600, 120, 92, 26, 5);

/** Five-tier pagoda silhouette, about 60 x 120, base at (0, 0). */
function Pagoda() {
  const tiers = [0, 1, 2, 3, 4].map((i) => {
    const y = -18 - i * 19;
    const w = 30 - i * 3.6;
    return `M${f(-w)},${f(y)} Q${f(-w * 0.55)},${f(y - 4)} ${f(-w * 0.5)},${f(y - 7)} L${f(w * 0.5)},${f(y - 7)} Q${f(w * 0.55)},${f(y - 4)} ${f(w)},${f(y)} L${f(w * 0.6)},${f(y + 1)} L${f(-w * 0.6)},${f(y + 1)} Z M${f(-w * 0.42)},${f(y + 1)} h${f(w * 0.84)} v11 h${f(-w * 0.84)} Z`;
  });
  return (
    <g>
      <path d={`${tiers.join(" ")} M-1.4,-112 h2.8 v14 h-2.8 Z M-14,0 h28 v-6 h-28 Z`} fill="var(--scene-pagoda)" />
      <g className="scene-night">
        {[-12, 0, 12].map((x) => (
          <rect key={x} x={x - 2} y={-30} width={4} height={6} rx={1} fill="var(--scene-lantern)" />
        ))}
        {[-8, 8].map((x) => (
          <rect key={x} x={x - 1.6} y={-49} width={3.2} height={5} rx={1} fill="var(--scene-lantern)" opacity={0.85} />
        ))}
      </g>
    </g>
  );
}

/* ---------- sakura branch with blossoms, in a 600 x 400 box, entering from the left edge ---------- */
/** Each branch segment as [path, width]; drawn thick to thin for a tapered look. */
const BRANCH: [string, number][] = [
  ["M-30,96 C40,86 110,104 190,96 C260,89 320,62 400,52 C450,46 500,40 560,22", 13],
  ["M190,96 C250,89 320,62 400,52 C450,46 500,40 560,22", 9],
  ["M400,52 C450,46 500,40 560,22", 6],
  ["M120,100 C150,128 176,160 188,214", 6],
  ["M188,214 C192,236 190,256 184,280", 3.5],
  ["M268,80 C300,104 322,140 324,184", 5],
  ["M60,92 C86,64 116,42 160,26", 5],
  ["M160,26 C190,14 214,10 240,8", 3],
  ["M352,58 C386,32 420,16 460,8", 3.5],
  ["M470,40 C500,64 516,92 520,122", 3],
];
/** Blossom clusters: [x, y, flower count, spread]. */
const CLUSTERS: [number, number, number, number][] = [
  [20, 92, 4, 22], [96, 80, 5, 24], [150, 104, 4, 22], [178, 164, 4, 32], [204, 226, 5, 38], [180, 286, 3, 24],
  [236, 96, 4, 22], [300, 120, 4, 22], [324, 188, 6, 30], [160, 28, 5, 24], [236, 12, 5, 24], [360, 56, 5, 24],
  [430, 16, 5, 26], [470, 48, 4, 22], [512, 92, 4, 22], [522, 128, 4, 22], [560, 22, 5, 24],
];
const FLOWERS = (() => {
  const r = rng(29);
  const out: { x: number; y: number; s: number; a: number; tone: 1 | 2; bud: boolean }[] = [];
  for (const [cx, cy, n, spread] of CLUSTERS) {
    for (let i = 0; i < n; i++) {
      const ang = r() * Math.PI * 2;
      const rad = Math.sqrt(r()) * spread;
      out.push({ x: cx + Math.cos(ang) * rad, y: cy + Math.sin(ang) * rad * 0.8, s: 0.75 + r() * 0.55, a: r() * 72, tone: r() < 0.4 ? 2 : 1, bud: r() < 0.18 });
    }
  }
  return out;
})();
/** One petal pointing up from the origin, with the notched tip that marks a cherry blossom. */
const PETAL = "M0,0 C-7,-3 -10,-11 -6,-17 Q-3,-19 0,-15.5 Q3,-19 6,-17 C10,-11 7,-3 0,0 Z";

/** Hanging twigs (and their flowers) carry .scene-hang, so the hero can drop them on narrower screens where they would reach the
 *  headline (see globals.css). */
const isHangingTwig = (i: number) => i >= 3 && i <= 5;
const flowerEl = (id: string, fl: (typeof FLOWERS)[number], i: number) =>
  fl.bud ? (
    <circle key={i} cx={Math.round(fl.x)} cy={Math.round(fl.y)} r={(4 * fl.s).toFixed(1)} fill="var(--scene-blossom-core)" opacity={0.85} />
  ) : (
    <use key={i} href={`#${id}-flower`} transform={`translate(${Math.round(fl.x)} ${Math.round(fl.y)}) scale(${fl.s.toFixed(2)}) rotate(${Math.round(fl.a)})`} fill={fl.tone === 1 ? "var(--scene-blossom)" : "var(--scene-blossom-2)"} />
  );

function Branch({ id, className, flip = false }: { id: string; className?: string; flip?: boolean }) {
  return (
    <svg viewBox="0 0 600 320" className={className} style={flip ? { transform: "scaleX(-1)" } : undefined}>
      <defs>
        <g id={`${id}-flower`}>
          {[0, 72, 144, 216, 288].map((a) => (
            <path key={a} d={PETAL} transform={`rotate(${a})`} />
          ))}
          <circle r={3.4} fill="var(--scene-blossom-core)" />
          {[0, 60, 120, 180, 240, 300].map((a) => (
            <circle key={a} cx={(Math.cos((a * Math.PI) / 180) * 5.5).toFixed(1)} cy={(Math.sin((a * Math.PI) / 180) * 5.5).toFixed(1)} r={0.9} fill="var(--scene-blossom-core)" />
          ))}
        </g>
      </defs>
      <g fill="none" stroke="var(--scene-branch)" strokeLinecap="round">
        {BRANCH.map(([d, w], i) => (
          <path key={i} d={d} strokeWidth={w} className={isHangingTwig(i) ? "scene-hang" : undefined} />
        ))}
      </g>
      <g className="scene-blooms">
        {FLOWERS.map((fl, i) => (fl.y < 150 ? flowerEl(id, fl, i) : null))}
        <g className="scene-hang">{FLOWERS.map((fl, i) => (fl.y >= 150 ? flowerEl(id, fl, i) : null))}</g>
      </g>
    </svg>
  );
}

/* ---------- sky pieces ---------- */
const STARS = (() => {
  const r = rng(41);
  // Keep the middle of the sky (where the hero headline and copy sit) free of stars.
  return Array.from({ length: 70 }, (_, i) => ({ x: r() * 100, y: Math.pow(r(), 1.4) * 62, s: 0.6 + r() * 1.3, tw: i % 4 === 0, d: r() * 5 }))
    .filter((s) => s.x < 16 || s.x > 84 || s.y < 12)
    .slice(0, 50);
})();

function Stars({ right = false }: { right?: boolean }) {
  const stars = right ? STARS.filter((s) => s.x > 64) : STARS;
  return (
    <svg className="absolute inset-0 size-full" preserveAspectRatio="none" viewBox="0 0 100 100">
      {stars.map((s, i) => (
        <circle
          key={i}
          cx={s.x}
          cy={s.y}
          r={s.s * 0.11}
          fill="var(--scene-star)"
          className={s.tw ? "scene-twinkle" : undefined}
          style={s.tw ? { animationDelay: `${-s.d.toFixed(2)}s` } : { opacity: 0.35 + s.s * 0.3 }}
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}

function Cloud({ className, w = 220 }: { className?: string; w?: number }) {
  return (
    <svg viewBox="0 0 220 60" width={w} className={cn("absolute", className)}>
      <path d="M12,52 C2,52 2,38 16,38 C16,24 36,20 46,30 C52,14 78,10 90,26 C100,10 132,12 136,30 C150,22 170,28 168,40 C186,36 200,44 196,52 Z" fill="var(--scene-cloud)" />
    </svg>
  );
}

/** Sun (day) and crescent moon (night) share one spot; each fades with its theme. */
function Celestial({ id, className }: { id: string; className?: string }) {
  return (
    <div className={cn("absolute", className)}>
      <div className="scene-day absolute inset-0">
        <div className="absolute -inset-[70%] rounded-full bg-[radial-gradient(circle,var(--scene-sun-glow),transparent_65%)]" />
        <div className="absolute inset-0 rounded-full bg-[radial-gradient(circle_at_40%_38%,#fffaf3,var(--scene-sun)_70%)] shadow-[0_0_40px_10px_var(--scene-sun-glow)]" />
      </div>
      <div className="scene-night absolute inset-0">
        <div className="absolute -inset-[90%] rounded-full bg-[radial-gradient(circle,var(--scene-moon-glow),transparent_62%)]" />
        <svg viewBox="0 0 100 100" className="absolute inset-0 size-full overflow-visible">
          <defs>
            <mask id={`${id}-crescent`}>
              <rect x="-10" y="-10" width="120" height="120" fill="white" />
              <circle cx="66" cy="38" r="44" fill="black" />
            </mask>
          </defs>
          <circle cx="50" cy="50" r="48" fill="var(--scene-moon)" mask={`url(#${id}-crescent)`} />
          <circle cx="50" cy="50" r="48" fill="var(--scene-moon)" opacity={0.07} />
        </svg>
      </div>
    </div>
  );
}

/* ---------- falling petals (CSS only; hidden under prefers-reduced-motion) ---------- */
const PETALS = (() => {
  const r = rng(53);
  return Array.from({ length: 18 }, (_, i) => ({
    left: 2 + r() * 96,
    size: 8 + r() * 8,
    dur: 11 + r() * 10,
    delay: -r() * 20,
    sway: 18 + r() * 40,
    drift: -40 + r() * 140,
    spin: 3 + r() * 4,
    mobile: i % 2 === 0,
  }));
})();

function Petals({ count }: { count: number }) {
  return (
    <div className="scene-petals absolute inset-0 overflow-hidden">
      {PETALS.slice(0, count).map((p, i) => (
        <span
          key={i}
          className={cn("scene-petal", !p.mobile && "max-sm:hidden")}
          style={{ left: `${p.left.toFixed(1)}%`, animationDuration: `${p.dur.toFixed(1)}s`, animationDelay: `${p.delay.toFixed(1)}s`, ["--drift" as string]: `${p.drift.toFixed(0)}px` }}
        >
          <span className="scene-petal-sway" style={{ animationDuration: `${(p.dur / 3.2).toFixed(1)}s`, ["--sway" as string]: `${p.sway.toFixed(0)}px` }}>
            <span className="scene-petal-leaf" style={{ width: `${p.size.toFixed(1)}px`, height: `${(p.size * 0.78).toFixed(1)}px`, animationDuration: `${p.spin.toFixed(1)}s` }} />
          </span>
        </span>
      ))}
    </div>
  );
}

/**
 * The scene. `hero`: full backdrop for the homepage hero (Fuji to the right of the headline on desktop, centred and lower on
 * mobile, branch framing the top-left corner, pagoda on the left hill). `band`: a slim horizon strip behind the page
 * header of the other pages. Both fade into --background at the bottom and carry a soft scrim where text sits.
 */
export function FujiScene({ variant, className }: { variant: Variant; className?: string }) {
  const hero = variant === "hero";
  const id = `fuji-${variant}`;
  return (
    <div className={cn("fuji-scene pointer-events-none overflow-hidden select-none", className)} data-scene={variant} aria-hidden>
      {/* Sky */}
      <div className="scene-day absolute inset-0 bg-[linear-gradient(180deg,var(--scene-sky-1)_0%,var(--scene-sky-2)_48%,var(--scene-sky-3)_82%)]" />
      <div className="scene-night absolute inset-0 bg-[linear-gradient(180deg,var(--scene-sky-1)_0%,var(--scene-sky-2)_50%,var(--scene-sky-3)_86%)]">
        <div className={cn("absolute inset-0", hero ? "bg-[radial-gradient(ellipse_70%_45%_at_70%_78%,var(--scene-glow),transparent_70%)]" : "bg-[radial-gradient(ellipse_50%_80%_at_72%_100%,var(--scene-glow),transparent_70%)]")} />
        <div className={cn("absolute inset-0", hero && "max-xl:[mask-image:linear-gradient(#000_11%,transparent_14%,transparent_62%,#000_70%)]")}>
          <Stars right={!hero} />
        </div>
      </div>
      {/* Clouds (day) */}
      <div className="scene-day absolute inset-0">
        {hero ? (
          <>
            <Cloud className="scene-drift top-[196px] right-[2%] opacity-90 max-md:hidden" w={230} />
            <Cloud className="scene-drift-slow top-[560px] left-[1%] opacity-70 max-md:hidden" w={200} />
            <Cloud className="scene-drift top-[86px] right-[-30px] opacity-70 md:hidden" w={140} />
          </>
        ) : (
          <Cloud className="scene-drift top-[92px] left-[48%] opacity-70 max-sm:hidden" w={170} />
        )}
      </div>

      {hero ? (
        <>
          <Celestial id={id} className="top-[118px] right-[9%] size-[86px] max-md:top-[84px] max-md:right-[7%] max-md:size-[40px]" />
          {/* Fuji: centred behind the lower hero on mobile, to the right of the headline from md up. */}
          <div className="absolute bottom-[114px] left-1/2 w-[560px] -translate-x-1/2 md:bottom-[40px] md:left-[96%] md:w-[1240px] lg:left-[84%] xl:left-[82%]">
            <Fuji id={id} />
          </div>
          <div className="absolute inset-x-0 bottom-0 h-[260px] bg-[linear-gradient(180deg,transparent,var(--scene-mist)_70%)]" />
          <svg viewBox="0 0 1600 120" preserveAspectRatio="none" className="absolute inset-x-0 bottom-[70px] h-[110px] w-full">
            <path d={FAR_HILLS} fill="var(--scene-far)" />
          </svg>
          <svg viewBox="0 0 160 120" className="absolute bottom-[96px] left-[6%] h-[118px] w-auto max-md:hidden">
            <g transform="translate(80 120)">
              <Pagoda />
            </g>
          </svg>
          <svg viewBox="0 0 1600 120" preserveAspectRatio="none" className="absolute inset-x-0 bottom-[20px] h-[96px] w-full">
            <path d={NEAR_HILLS} fill="var(--scene-near)" />
          </svg>
          <Branch id={id} className="scene-branch-hero absolute top-[40px] left-0 w-[230px] sm:w-[340px]" />
          <Petals count={18} />
          {/* Scrim behind the hero text so body copy keeps >= 4.5:1 on every part of the scene. */}
          <div className="absolute inset-0 bg-[radial-gradient(ellipse_44%_34%_at_50%_44%,var(--scene-scrim),transparent_78%)] max-md:bg-[radial-gradient(ellipse_90%_32%_at_50%_42%,var(--scene-scrim),transparent_88%)]" />
          <div className="absolute inset-x-0 bottom-0 h-[180px] bg-[linear-gradient(180deg,transparent,var(--background))]" />
        </>
      ) : (
        <>
          <Celestial id={id} className="top-[66px] right-[40%] size-[22px] sm:max-xl:hidden xl:top-[84px] xl:right-[38%] xl:size-[40px]" />
          <div className="absolute top-0 left-[80%] w-[700px] -translate-x-1/2 opacity-65 dark:opacity-80 max-sm:top-[56px] max-sm:w-[360px] xl:left-[72%] xl:w-[900px]">
            <Fuji id={id} />
          </div>
          <svg viewBox="0 0 1600 120" preserveAspectRatio="none" className="absolute inset-x-0 top-[222px] h-[90px] w-full max-sm:top-[184px]">
            <path d={FAR_HILLS} fill="var(--scene-far)" />
          </svg>
          <Branch id={id} flip className="absolute top-[40px] right-0 w-[240px] max-sm:top-[30px] max-sm:w-[150px] lg:w-[300px]" />
          <Petals count={10} />
          <div className="absolute inset-0 bg-[linear-gradient(90deg,var(--scene-scrim)_0%,transparent_55%)]" />
          <div className="absolute inset-x-0 bottom-0 h-[150px] bg-[linear-gradient(180deg,transparent,var(--background))]" />
        </>
      )}
    </div>
  );
}

/** Decorative section divider: hairline, one small cherry blossom, hairline. */
export function SakuraDivider({ className }: { className?: string }) {
  return (
    <div className={cn("flex items-center justify-center gap-4", className)} aria-hidden>
      <span className="h-px w-24 bg-[linear-gradient(90deg,transparent,var(--border-strong))] sm:w-40" />
      <svg viewBox="-20 -20 40 40" className="size-5 text-sakura">
        {[0, 72, 144, 216, 288].map((a) => (
          <path key={a} d={PETAL} transform={`rotate(${a})`} fill="currentColor" opacity={0.9} />
        ))}
        <circle r={3.2} fill="var(--background)" opacity={0.7} />
      </svg>
      <span className="h-px w-24 bg-[linear-gradient(90deg,var(--border-strong),transparent)] sm:w-40" />
    </div>
  );
}
