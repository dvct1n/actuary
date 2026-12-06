import { pageMetadata } from "@/lib/site-metadata";

export const metadata = pageMetadata("LP Lab", "Is providing liquidity to a Solana pool worth it after impermanent loss and the risk that the pool dies?", "/lp");

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
