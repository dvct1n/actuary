import { redirect } from "next/navigation";

/** Shareable page URL that /actions.json maps to the Blink: /risk/<pool or mint> -> /risk?pool=... */
export default async function Page({ params }: { params: Promise<{ pool: string }> }) {
  const { pool } = await params;
  redirect(`/risk?pool=${encodeURIComponent(pool)}`);
}
