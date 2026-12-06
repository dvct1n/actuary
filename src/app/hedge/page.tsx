import { Suspense } from "react";
import HedgeClient from "./HedgeClient";

export const metadata = { title: "Hedge & RWA Monitor — Actuary" };

export default function Page() {
  return (
    <Suspense fallback={<p className="text-sm text-zinc-500">Loading…</p>}>
      <HedgeClient />
    </Suspense>
  );
}
