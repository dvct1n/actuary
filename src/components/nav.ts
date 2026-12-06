import { ChartSpline, Droplets, FlaskConical, ReceiptText, Scale, ScanSearch, ShieldAlert, type LucideIcon } from "lucide-react";

export interface NavItem {
  href: string;
  /** Short label for the top bar. */
  label: string;
  /** Full module name, used for page titles and the mobile menu. */
  title: string;
  description: string;
  icon: LucideIcon;
  /** Accent for the module's icon tile: green = alive/good, pink = graveyard/risk, violet and teal = categories. */
  tint: Tint;
}

export type Tint = "green" | "pink" | "violet" | "teal";
/** Icon-tile classes per tint (border, background, icon color). */
export const TINT_TILE: Record<Tint, string> = {
  green: "border-primary/25 bg-primary/10 text-primary",
  pink: "border-destructive/25 bg-destructive/10 text-[#ff5c7a]",
  violet: "border-violet/25 bg-violet/10 text-violet",
  teal: "border-teal/25 bg-teal/10 text-teal",
};
export const TINT_HOVER: Record<Tint, string> = {
  green: "hover:border-primary/40",
  pink: "hover:border-destructive/40",
  violet: "hover:border-violet/40",
  teal: "hover:border-teal/40",
};

export const NAV: NavItem[] = [
  { href: "/", label: "Survival", title: "Survival curves", description: "Kaplan–Meier life table of Solana pools.", icon: ChartSpline, tint: "green" },
  { href: "/backtest", label: "Backtest", title: "Graveyard Backtester", description: "Same strategy, two ledgers: survivors only vs. the full graveyard with costs.", icon: FlaskConical, tint: "pink" },
  { href: "/risk", label: "Risk Card", title: "Risk Card", description: "Death probabilities, slippage, fee and a verdict before you swap.", icon: ShieldAlert, tint: "green" },
  { href: "/autopsy", label: "Autopsy", title: "Wallet Autopsy", description: "How much of a wallet's history went into pools that later died.", icon: ScanSearch, tint: "violet" },
  { href: "/lp", label: "LP Lab", title: "LP Lab", description: "Is the fee yield worth the hazard of providing liquidity?", icon: Droplets, tint: "teal" },
  { href: "/hedge", label: "Hedge & RWA", title: "Hedge & RWA Monitor", description: "Perp funding cost to hedge, and xStocks premium on Solana.", icon: Scale, tint: "violet" },
  { href: "/receipts", label: "Receipts", title: "Receipts", description: "Hash a result and anchor it on Solana with the Memo program.", icon: ReceiptText, tint: "green" },
];

export function isActive(path: string, href: string): boolean {
  return href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`);
}
