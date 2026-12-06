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

> Revised 2026-12-06 (visual refresh). Source of truth: CSS variables in `src/app/globals.css`.

| Role | Hex | CSS Variable | Meaning |
|------|-----|--------------|---------|
| Background | `#050705` | `--background` | near-black canvas |
| Surface | `#0A0D0A` | `--surface` | tiles inside cards |
| Card | `#0E120E` | `--card` | card surface, 1px `--border` |
| Border | `#1E271E` | `--border` | low-contrast hairline |
| Foreground | `#F1F5EF` | `--foreground` | text |
| Muted Foreground | `#9BA89B` | `--muted-foreground` | secondary text (>= 4.5:1 on card) |
| Primary | `#3FD13F` | `--primary` | alive / survival / good; CTAs (black text) |
| Destructive | `#FF5C7A` | `--destructive` | dead / graveyard / risk |
| Success text | `#5FE35F` | `--success` | positive numbers |
| Danger text | `#FF6B86` | `--danger` | negative numbers |
| Warning | `#FBBF24` | `--warning` | caution only |
| Violet / Teal | `#A78BFA` / `#2DD4BF` | `--violet` / `--teal` | category accents |
| Charts 1-5 | `#3FD13F #A78BFA #2DD4BF #FF5C7A #F5B83D` | `--chart-1..5` | adjacent pairs pass CVD separation; series also differ by dash |

### Typography

- **Display / UI:** Fredoka (`--font-heading`, `.font-display`): headings, buttons, nav, pills
- **Body:** Nunito (`--font-sans`)
- **Numbers:** JetBrains Mono with tabular figures (`.num`)

### Shape and motion

- Radius base 0.75rem; cards `rounded-2xl`/`rounded-3xl`; buttons, badges, tabs and segmented controls are pills.
- Tinted tiles: green for good, coral for bad, amber for caution, neutral surface otherwise.
- Motion: chart draw-in, hero float, marquee, scroll reveal. All disabled under `prefers-reduced-motion`.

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

| Level | Value | Usage |
|-------|-------|-------|
| `--shadow-sm` | `0 1px 2px rgba(0,0,0,0.05)` | Subtle lift |
| `--shadow-md` | `0 4px 6px rgba(0,0,0,0.1)` | Cards, buttons |
| `--shadow-lg` | `0 10px 15px rgba(0,0,0,0.1)` | Modals, dropdowns |
| `--shadow-xl` | `0 20px 25px rgba(0,0,0,0.15)` | Hero images, featured cards |

---

## Component Specs

### Buttons

```css
/* Primary Button */
.btn-primary {
  background: #8B5CF6;
  color: #000000;
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  transition: all 200ms ease;
  cursor: pointer;
}

.btn-primary:hover {
  opacity: 0.9;
  transform: translateY(-1px);
}

/* Secondary Button */
.btn-secondary {
  background: transparent;
  color: #F59E0B;
  border: 2px solid #F59E0B;
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  transition: all 200ms ease;
  cursor: pointer;
}
```

### Cards

```css
.card {
  background: #0F172A;
  border-radius: 12px;
  padding: 24px;
  box-shadow: var(--shadow-md);
  transition: all 200ms ease;
  cursor: pointer;
}

.card:hover {
  box-shadow: var(--shadow-lg);
  transform: translateY(-2px);
}
```

### Inputs

```css
.input {
  padding: 12px 16px;
  border: 1px solid #E2E8F0;
  border-radius: 8px;
  font-size: 16px;
  transition: border-color 200ms ease;
}

.input:focus {
  border-color: #F59E0B;
  outline: none;
  box-shadow: 0 0 0 3px #F59E0B20;
}
```

### Modals

```css
.modal-overlay {
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
}

.modal {
  background: white;
  border-radius: 16px;
  padding: 32px;
  box-shadow: var(--shadow-xl);
  max-width: 500px;
  width: 90%;
}
```

---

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
- ❌ AI purple/pink gradients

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
