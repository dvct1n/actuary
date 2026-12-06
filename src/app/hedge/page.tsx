import { Suspense } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import HedgeClient from "./HedgeClient";
import { pageMetadata } from "@/lib/site-metadata";

export const metadata = pageMetadata("Hedge & RWA Monitor", "What it costs to hedge a Solana token with perpetuals, and whether tokenized stocks (xStocks) trade at a premium or discount.", "/hedge");

export default function Page() {
  return (
    <Suspense fallback={<div className="space-y-4" aria-busy="true"><Skeleton className="h-16" /><Skeleton className="h-96" /></div>}>
      <HedgeClient />
    </Suspense>
  );
}
