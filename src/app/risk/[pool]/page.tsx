import { redirect } from "next/navigation";

/** Shareable page URL that /actions.json maps to the Blink: /risk/<pool or mint>?sizeUsd=..&bankrollUsd=.. -> /risk?pool=...&... */
export default async function Page({ params, searchParams }: { params: Promise<{ pool: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { pool } = await params;
  const sp = await searchParams;
  const q = new URLSearchParams({ pool });
  for (const k of ["sizeUsd", "bankrollUsd"]) {
    // A repeated key keeps its first value, the same one URLSearchParams.get() gives the Action API and the Risk page.
    const raw = sp[k];
    const v = Array.isArray(raw) ? raw[0] : raw;
    if (typeof v === "string" && v) q.set(k, v);
  }
  redirect(`/risk?${q.toString()}`);
}
