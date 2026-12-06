# Design System Master File

> **LOGIC:** When building a specific page, first check `design-system/pages/[page-name].md`.
> If that file exists, its rules **override** this Master file.
> If not, strictly follow the rules below.

---

**Project:** Actuary
**Generated:** 2026-12-06 11:58:31
**Category:** Fintech/Crypto
**Design Dials:** Density 8/10 (Dense / Dashboard)

---

## Global Rules

### Color Palette

> Revised 2026-12-06 (two themes, violet primary). Source of truth: CSS variables in `src/app/globals.css`.
> One identity, two expressions: **dark** (default, `.dark`) is precise and restrained (zinc canvas, hairline
> translucent borders, one soft violet glow); **light** (`:root`, `.light`) is lavender with white glassy cards, soft
> violet shadows and a violet-to-pink accent. Theme is chosen in the header (Day / Night / System, i.e. light / dark / system) via next-themes,
> stored in `localStorage["actuary-theme"]`, applied as a class on `<html>` before paint.

| Role | Dark | Light | CSS variable | Use |
|------|------|-------|--------------|-----|
| Background | `#09090B` | `#FAF5FF` | `--background` | canvas |
| Surface | `#111113` | `#F7F3FD` | `--surface` | tiles inside cards, stat tiles |
| Card / Popover | `#111113` / `#18181B` | `#FFFFFF` / `#FFFFFF` | `--card`, `--popover` | cards (hairline border + `--shadow-sm`) |
| Border | `rgba(255,255,255,.08)` | `#EBE1FB` | `--border` | hairlines everywhere |
| Border strong | `rgba(255,255,255,.18)` | `#D8C8F5` | `--border-strong`, `--input` | hover borders, inputs |
| Foreground | `#FAFAFA` | `#0F172A` | `--foreground` | text |
| Muted text | `#A1A1AA` (7.4:1) | `#475569` (7.1:1) | `--muted-foreground` | secondary text |
| Primary (fill) | `#7C3AED` → `#6D28D9` | `#7C3AED` → `#6D28D9` | `--primary`, `--primary-2` | buttons, active pills, logo; white text 5.7:1+ (`.bg-primary-gradient`) |
| Brand (text/lines) | `#A78BFA` (7.3:1) | `#6D28D9` (6.6:1) | `--brand` | links, eyebrows, active icons, highlighted column |
| Brand 2 | `#C4B5FD` | `#DB2777` | `--brand-2` | second stop of `.text-gradient` (headline line 2) |
| Ring | `#A78BFA` | `#7C3AED` | `--ring` | focus |
| Success = alive / good | `#22C55E` (8.7:1) | `#15803D` (4.7:1) | `--success` | alive %, positive numbers, OK verdict, devnet badge |
| Danger = dead / risk | `#F87171` (7.2:1) | `#BE123C` (5.9:1) | `--danger` (`--destructive` for fills) | deaths, negative numbers, BLOCK |
| Warning = caution | `#FBBF24` | `#B45309` (4.7:1) | `--warning` | CAUTION, placeholder data |
| Category accents | `#F472B6` `#818CF8` `#2DD4BF` | `#BE185D` `#4F46E5` `#0F766E` | `--pink`, `--indigo`, `--teal` | module icon tiles only (never status) |
| Charts 1-5 | `#A78BFA #F472B6 #38BDF8 #2DD4BF #FBBF24` | `#7C3AED #DB2777 #0284C7 #0D9488 #B45309` | `--chart-1..5` | violet, pink, sky, teal, amber; every series >= 3:1 on the canvas and also differs by dash |
| Chart grid | `rgba(255,255,255,.08)` | `#E7DCF9` | `--chart-grid` | gridlines, axis |

Contrast ratios are text on the page background (all text tokens also pass 4.5:1 on card and surface).
Violet is the brand; it never means alive or dead. Alive/dead keep green/red in both themes.

### Typography

- **UI and body:** Inter (`--font-sans`), 13.5px/500 for buttons and nav.
- **Headings and display labels:** Plus Jakarta Sans (`--font-heading`, `.font-display`), 700-800, tight tracking
  (h1 up to 68px / -0.03em, section h2 40px / 800). Same families in both themes.
- **Numbers:** JetBrains Mono with tabular figures (`.num`).
- **Eyebrows:** 12px, 600, uppercase, 0.14em tracking, `--brand`.

### Shape and motion

- Radius base `--radius`: 10px dark / 14px light; cards `rounded-2xl` (12 / 17px). Buttons `--radius-btn` (8px dark /
  12px light). Badges, chips, segmented controls and tabs are pills.
- Landing: centered hero with a pill badge, two-line headline (line 2 `.text-gradient`) over the Fuji scene (see Motif), app-window card (traffic-light dots) with the real KM curve, gradient stat row, eyebrow + h2 section
  titles, feature grid as one bordered container split by hairlines, highlighted card with `.ring-glow`.
- Motion: one curve, `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)` (`--ease-in-out` for loops); 200ms for hover,
  600-700ms for hero rise / scroll reveal, chart draw-in. Everything is off under `prefers-reduced-motion`.
- Theme switch: no flash (next-themes inline script). Transitions stay on during a switch so the Fuji scene cross-fades
  (0.7s); the toggle's sun/moon morph is pure CSS on `.dark` (no hydration mismatch). Sonner toasts and the wallet-adapter button/modal follow the theme.

### Motif: Mount Fuji and sakura (DAY / NIGHT)

> Added 2026-12-06. Light is **DAY**, dark is **NIGHT**. Component: `src/components/scene/FujiScene.tsx` (original inline
> SVG, no images). `variant="hero"` is the homepage hero backdrop; `variant="band"` is a slim horizon strip rendered by
> `PageHeader` (kit.tsx) behind every other page title. ~7 KB / ~5 KB gzipped.

| Token | DAY (`:root`) | NIGHT (`.dark`) | Use |
|-------|---------------|-----------------|-----|
| `--scene-sky-1/2/3` | `#B9CDF5` `#DDD7F8` `#FBDDE8` | `#050510` `#0C0A1F` `#1A1336` | sky gradient, top to horizon |
| `--scene-glow` | none | violet `rgba(124,58,237,.28)` | brand glow on the night horizon |
| `--scene-sun` / `--scene-moon` (+ `-glow`) | warm sun disc | crescent moon `#F3EEDF` | one spot, upper right |
| `--scene-star` / `--scene-cloud` | clouds | stars (a few twinkle) | theme-only sky details |
| `--scene-mtn`, `--scene-mtn-shade` | `#A3A8E2` / `#8D90D3` | `#221F45` / `#191636` | Fuji, lit right face / shaded left face |
| `--scene-snow`, `--scene-snow-shade` | `#FFFFFF` / `#DFE2F6` | moonlit `#A3A7CF` / `#62679A` | jagged snow cap |
| `--scene-far`, `--scene-near`, `--scene-mist` | lavender hills, pale mist | near-black hills | hills and haze, fade into `--background` |
| `--scene-pagoda`, `--scene-lantern` | lavender silhouette | dark silhouette + warm `#FBBF72` lanterns | small pagoda, hero only, md+ |
| `--scene-branch`, `--scene-blossom(-2)`, `--scene-blossom-core` | plum branch, pink blossoms | dusky desaturated pinks with soft glow | sakura branch |
| `--scene-petal(-2)` | pink | dusky pink | falling petals |
| `--scene-scrim` | `rgba(250,245,255,.72)` | `rgba(9,9,11,.6)` | soft scrim behind hero / page-title text |
| `--sakura` (`text-sakura`) | `#F472B6` | `#E8A4C2` | decorative accent: petals, `SakuraDivider` above section titles |

Rules:
- **Decorative only.** Sakura pink never appears on data, charts, numbers or status; red still means dead, green alive,
  amber caution. The scene is `aria-hidden`, `pointer-events: none`, behind content (`-z-10`).
- **Readability first.** Text never sits on the snow cap: Fuji goes to the right of the hero copy on md+ (peak below the
  paragraph), centred between the disclaimer and the app window on mobile; in the band it sits right of the title. Stars
  are kept out of the text column, the branch drops its hanging twigs below 1200px, and a soft scrim sits behind the text.
  Measured (text pixels hidden, worst background pixel under each text line, 390 / 768 / 1024 / 1440 px, both themes):
  body copy and page titles >= 4.5:1 everywhere; headline gradient line >= 3:1 (large text).
- **No hydration risk.** Nothing reads the theme in JS: shared shapes use `--scene-*` fills (with a 0.7s fill transition),
  theme-only pieces live in `.scene-day` / `.scene-night` layers toggled by opacity under `.dark`. Geometry is computed
  once from fixed seeds.
- **Motion.** 18 petals (9 below `sm`), CSS only (fall + sway + tumble), stars twinkle, clouds drift. All of it is off under
  `prefers-reduced-motion` (petals hidden, scene becomes a still picture).
- **Theme toggle.** Header menu reads Day (sun) / Night (moon) / System; stored values stay `light` / `dark` / `system`.
  The button morphs sun to moon (rotate + scale, 500ms) via CSS.

### Spacing Variables

*Density: 8/10 — Dense / Dashboard*

| Token | Value | Usage |
|-------|-------|-------|
| `--space-xs` | `2px` / `0.125rem` | Tight gaps |
| `--space-sm` | `4px` / `0.25rem` | Icon gaps, inline spacing |
| `--space-md` | `8px` / `0.5rem` | Standard padding |
| `--space-lg` | `12px` / `0.75rem` | Section padding |
| `--space-xl` | `16px` / `1rem` | Large gaps |
| `--space-2xl` | `24px` / `1.5rem` | Section margins |
| `--space-3xl` | `32px` / `2rem` | Hero padding |

### Shadow Depths

| Level | Dark | Light | Usage |
|-------|------|-------|-------|
| `--shadow-sm` (`.shadow-card`) | `0 1px 2px rgba(0,0,0,.4)` | `0 2px 8px rgba(124,58,237,.08)` | cards, chips |
| `--shadow-md` (`.shadow-card-lg`) | `0 8px 24px rgba(0,0,0,.35)` | `0 8px 32px rgba(124,58,237,.12)` | hero window, tooltips |
| `--shadow-lg` | `0 24px 64px rgba(0,0,0,.5)` | `0 20px 60px rgba(124,58,237,.18)` | modals, dropdowns |
| `--glow` | `rgba(167,139,250,.15)` | `rgba(124,58,237,.12)` | hero glow, `.ring-glow` |

---

## Component Specs

- **Primary button:** `bg-primary-gradient` (#7C3AED → #6D28D9), white 13.5px/500 text, `--radius-btn`, inset top
  highlight; hover brightens and adds a violet shadow. The wallet-adapter trigger uses the same recipe.
- **Secondary button (outline):** dark: transparent with hairline border, hover `--border-strong`; light: white with
  `--border-strong` and `--shadow-sm`, hover lavender.
- **Cards:** `bg-card`, 1px `--border`, `rounded-2xl`, `.shadow-card`. Data panels end with the CoinGecko attribution.
- **Stat tiles:** neutral `bg-surface`; tinted only by status (success / danger / warning at ~6% fill, 25% border).
- **Inputs:** 40px, `--input` border, `--ring` focus ring.
- **Header:** sticky, `bg-background/75` + blur, hairline bottom border; active nav item = foreground text with a 1px
  `--brand` underline on the header border; theme menu (Light / Dark / System), devnet badge, wallet button.
- **Charts:** colors only through CSS variables; main series `--chart-1` with gradient area and (dark) soft glow
  (`--chart-glow`), 95% CI band, `--chart-grid` dashed grid, pill legend chips, tooltip card on `--popover`.


## Style Guidelines

**Style:** Minimalism & Swiss Style

**Keywords:** Clean, simple, spacious, functional, white space, high contrast, geometric, sans-serif, grid-based, essential

**Best For:** Enterprise apps, dashboards, documentation sites, SaaS platforms, professional tools

**Key Effects:** Subtle hover (200-250ms), smooth transitions, sharp shadows if any, clear type hierarchy, fast loading

### Page Pattern

**Pattern Name:** App Shell (Sidebar + Filterable Data Table + Detail Panel)

- **Conversion Strategy:** Internal application workflow — optimize for scan speed, keyboard navigation, and data density rather than marketing conversion.
- **CTA Placement:** Toolbar action buttons (no marketing hero or trial CTA)
- **Section Order:** Sidebar / Top Navigation > Filter & Search Bar > KPI / Status Strip > Primary Data Table > Detail Panel

---

## Anti-Patterns (Do NOT Use)

- ❌ Playful design
- ❌ Unclear fees
- ❌ Violet or pink to signal status (alive/dead stay green/red; violet is the brand only)
- ❌ Hard-coded hex colors in components (use the tokens above)


### Additional Forbidden Patterns

- ❌ **Emojis as icons** — Use SVG icons (Heroicons, Lucide, Simple Icons)
- ❌ **Missing cursor:pointer** — All clickable elements must have cursor:pointer
- ❌ **Layout-shifting hovers** — Avoid scale transforms that shift layout
- ❌ **Low contrast text** — Maintain 4.5:1 minimum contrast ratio
- ❌ **Instant state changes** — Always use transitions (150-300ms)
- ❌ **Invisible focus states** — Focus states must be visible for a11y

---

## Pre-Delivery Checklist

Before delivering any UI code, verify:

- [ ] No emojis used as icons (use SVG instead)
- [ ] All icons from consistent icon set (Heroicons/Lucide)
- [ ] `cursor-pointer` on all clickable elements
- [ ] Hover states with smooth transitions (150-300ms)
- [ ] Light mode: text contrast 4.5:1 minimum
- [ ] Focus states visible for keyboard navigation
- [ ] `prefers-reduced-motion` respected
- [ ] Responsive: 375px, 768px, 1024px, 1440px
- [ ] No content hidden behind fixed navbars
- [ ] No horizontal scroll on mobile
