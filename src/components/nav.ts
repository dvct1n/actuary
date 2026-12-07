import { ChartSpline, Droplets, FlaskConical, ReceiptText, Scale, ScanSearch, ShieldAlert, type LucideIcon } from "lucide-react";

export interface NavItem {
  href: string;
  /** Short label for the top bar. */
  label: string;
  /** Full module name, used for page titles and the mobile menu. */
  title: string;
  description: string;
  icon: LucideIcon;
  /** Accent for the module's icon tile: violet is the brand, pink / indigo / teal are category accents (not status). */
  tint: Tint;
  /** Flagship marker shown next to the label (text, so it is never color-only). */
  badge?: "Hot" | "New";
}

export type Tint = "violet" | "pink" | "indigo" | "teal";
/** Icon-tile classes per tint (border, background, icon color); every icon color is >= 4.5:1 in both themes. */
export const TINT_TILE: Record<Tint, string> = {
  violet: "border-brand/20 bg-brand/10 text-brand",
  pink: "border-pink/20 bg-pink/10 text-pink",
  indigo: "border-indigo/20 bg-indigo/10 text-indigo",
  teal: "border-teal/20 bg-teal/10 text-teal",
};
export const TINT_HOVER: Record<Tint, string> = {
  violet: "hover:border-brand/40",
  pink: "hover:border-pink/40",
  indigo: "hover:border-indigo/40",
  teal: "hover:border-teal/40",
};

export const NAV: NavItem[] = [
  { href: "/", label: "Survival", title: "Survival curves", description: "Kaplan–Meier life table of Solana pools.", icon: ChartSpline, tint: "violet" },
  { href: "/backtest", label: "Backtest", title: "Graveyard Backtester", description: "Same strategy, two ledgers: survivors only vs. the full graveyard with costs.", icon: FlaskConical, tint: "pink", badge: "Hot" },
  { href: "/risk", label: "Risk Card", title: "Risk Card", description: "Death probabilities, slippage, fee and a verdict before you swap.", icon: ShieldAlert, tint: "indigo", badge: "Hot" },
  { href: "/autopsy", label: "Autopsy", title: "Wallet Autopsy", description: "How much of a wallet's history went into pools that later died.", icon: ScanSearch, tint: "violet" },
  { href: "/lp", label: "LP Lab", title: "LP Lab", description: "Is the fee yield worth the hazard of providing liquidity?", icon: Droplets, tint: "teal" },
  { href: "/hedge", label: "Hedge & RWA", title: "Hedge & RWA Monitor", description: "Perp funding cost to hedge, and xStocks premium on Solana.", icon: Scale, tint: "indigo" },
  { href: "/receipts", label: "Receipts", title: "Receipts", description: "Hash a result and anchor it on Solana with the Memo program.", icon: ReceiptText, tint: "violet", badge: "New" },
];

/** Small "Hot" / "New" marker for flagship nav items. */
export const NAV_BADGE: Record<NonNullable<NavItem["badge"]>, string> = {
  Hot: "bg-primary-gradient text-primary-foreground",
  New: "border border-brand/40 bg-brand/10 text-brand",
};

export function isActive(path: string, href: string): boolean {
  return href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`);
}
