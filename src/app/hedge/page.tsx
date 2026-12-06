import { Suspense } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import HedgeClient from "./HedgeClient";

export const metadata = { title: "Hedge & RWA Monitor — Actuary" };

export default function Page() {
  return (
    <Suspense fallback={<div className="space-y-4" aria-busy="true"><Skeleton className="h-16" /><Skeleton className="h-96" /></div>}>
      <HedgeClient />
    </Suspense>
  );
}
