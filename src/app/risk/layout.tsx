import { pageMetadata } from "@/lib/site-metadata";

export const metadata = pageMetadata("Risk Card", "Death probabilities, slippage, fee and a verdict for a Solana token or pool before you swap, with a death-aware size cap.", "/risk");

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
