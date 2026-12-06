import { ChartSpline, Droplets, FlaskConical, ReceiptText, Scale, ScanSearch, ShieldAlert, type LucideIcon } from "lucide-react";

export interface NavItem {
  href: string;
  /** Short label for the top bar. */
  label: string;
  /** Full module name, used for page titles and the mobile menu. */
  title: string;
  description: string;
  icon: LucideIcon;
}

export const NAV: NavItem[] = [
  { href: "/", label: "Survival", title: "Survival curves", description: "Kaplan–Meier life table of Solana pools.", icon: ChartSpline },
  { href: "/backtest", label: "Backtest", title: "Graveyard Backtester", description: "Same strategy, two ledgers: survivors only vs. the full graveyard with costs.", icon: FlaskConical },
  { href: "/risk", label: "Risk Card", title: "Risk Card", description: "Death probabilities, slippage, fee and a verdict before you swap.", icon: ShieldAlert },
  { href: "/autopsy", label: "Autopsy", title: "Wallet Autopsy", description: "How much of a wallet's history went into pools that later died.", icon: ScanSearch },
  { href: "/lp", label: "LP Lab", title: "LP Lab", description: "Is the fee yield worth the hazard of providing liquidity?", icon: Droplets },
  { href: "/hedge", label: "Hedge & RWA", title: "Hedge & RWA Monitor", description: "Perp funding cost to hedge, and xStocks premium on Solana.", icon: Scale },
  { href: "/receipts", label: "Receipts", title: "Receipts", description: "Hash a result and anchor it on Solana with the Memo program.", icon: ReceiptText },
];

export function isActive(path: string, href: string): boolean {
  return href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`);
}
