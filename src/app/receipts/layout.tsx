import { pageMetadata } from "@/lib/site-metadata";

export const metadata = pageMetadata("Receipts", "Hash a result and anchor it on Solana devnet through the Memo program, then verify it later.", "/receipts");

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
