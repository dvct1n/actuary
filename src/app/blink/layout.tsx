import { pageMetadata } from "@/lib/site-metadata";

export const metadata = pageMetadata("Blink preview", "Open an Actuary Blink the way a Blink client does: read the Solana Action, show the card, and sign the devnet receipt with your wallet.", "/blink");

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
