import { pageMetadata } from "@/lib/site-metadata";

export const metadata = pageMetadata("Graveyard Backtester", "Backtest a new-pool strategy twice: survivors only with no costs, and honestly with the graveyard, fees and price impact.", "/backtest");

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
