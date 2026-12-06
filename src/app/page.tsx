import Link from "next/link";
import { Panel } from "@/components/Attribution";
import { SurvivalChart } from "@/components/Charts";
import { placeholderSurvival } from "@/lib/solana/placeholders";

const MODULES = [
  ["/backtest", "Graveyard Backtester", "Same strategy, two ledgers: survivors only vs. the full graveyard with costs."],
  ["/risk", "Risk Card", "Death probabilities, slippage, fee and a verdict before you swap."],
  ["/autopsy", "Wallet Autopsy", "How much of your history was spent in pools that later died."],
  ["/lp", "LP Lab", "Is the fee yield worth the hazard of providing liquidity?"],
  ["/receipts", "Receipts", "Hash a result and anchor it on Solana with the Memo program."],
] as const;

export default function Home() {
  return (
    <div className="space-y-8">
      <section>
        <h1 className="text-3xl font-bold tracking-tight">Life tables for Solana pools.</h1>
        <p className="mt-3 max-w-3xl text-zinc-400">
          Insurers price death with life tables: how many of a cohort survive to each age. Actuary does the same for
          liquidity pools. A pool &quot;dies&quot; when its liquidity goes to about zero or its price falls 95%. Survival
          analysis on CoinGecko onchain data gives each pool a hazard rate, so backtests count the graveyard
          instead of only the survivors, and every trade gets a death-aware size cap.
        </p>
      </section>
      <Panel title="Survival curve S(t), Kaplan–Meier" badge>
        <SurvivalChart points={placeholderSurvival()} />
        <p className="text-xs text-zinc-500">Illustrative shape only. Live curve will come from /api/survival once core and CoinGecko data are wired.</p>
      </Panel>
      <div className="grid gap-4 md:grid-cols-3">
        {MODULES.map(([href, t, d]) => (
          <Link key={href} href={href} className="rounded-lg border border-zinc-800 p-4 hover:border-emerald-600">
            <div className="font-semibold">{t}</div>
            <div className="mt-1 text-sm text-zinc-400">{d}</div>
          </Link>
        ))}
      </div>
    </div>
  );
}
