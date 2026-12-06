import { pageMetadata } from "@/lib/site-metadata";

export const metadata = pageMetadata("Wallet Autopsy", "What a wallet’s recent Solana swaps cost versus the market, and how much capital went into pools that later died.", "/autopsy");

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
