import Link from "next/link";
import { ArrowRight } from "lucide-react";
import SurvivalPanel from "@/components/SurvivalPanel";
import { NAV } from "@/components/nav";

const MODULES = NAV.filter((n) => n.href !== "/");

export default function Home() {
  return (
    <div className="space-y-6">
      <section className="border-b pb-6">
        <p className="font-mono text-xs font-medium tracking-[0.16em] text-primary uppercase">Survival analysis · Solana DEX pools</p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-balance sm:text-3xl">Life tables for Solana pools.</h1>
        <p className="mt-3 max-w-3xl text-sm leading-relaxed text-muted-foreground sm:text-base">
          Insurers price death with life tables: how many of a cohort survive to each age. Actuary does the same for
          liquidity pools. A pool &quot;dies&quot; when its liquidity goes to about zero or its price falls 95%. Survival
          analysis on CoinGecko onchain data gives each pool a hazard rate, so backtests count the graveyard
          instead of only the survivors, and every trade gets a death-aware size cap.
        </p>
      </section>
      <SurvivalPanel />
      <section aria-labelledby="modules-h" className="space-y-3">
        <h2 id="modules-h" className="text-sm font-semibold text-muted-foreground">Modules</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {MODULES.map(({ href, title, description, icon: Icon }) => (
            <Link
              key={href}
              href={href}
              className="group flex items-start gap-3 rounded-lg border bg-card p-4 transition-colors hover:border-primary/60 hover:bg-muted/40"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-background text-primary">
                <Icon className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2 text-sm font-semibold">
                  {title}
                  <ArrowRight className="size-4 text-muted-foreground transition-colors group-hover:text-primary" aria-hidden />
                </span>
                <span className="mt-1 block text-sm leading-snug text-muted-foreground">{description}</span>
              </span>
            </Link>
          ))}
        </div>
      </section>
    </div>
  );
}
