import type { RiskCard } from "@/lib/types";

const pct = (x: number, d = 2) => `${(x * 100).toFixed(d)}%`;
const usd = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

function Gauge({ label, p }: { label: string; p: number }) {
  const color = p > 0.5 ? "#f87171" : p > 0.2 ? "#fbbf24" : "#34d399";
  return (
    <div>
      <div className="flex justify-between font-mono text-xs"><span className="text-zinc-400">{label}</span><span>{pct(p)}</span></div>
      <div className="mt-1 h-2 rounded bg-zinc-800"><div className="h-2 rounded" style={{ width: `${Math.min(100, p * 100)}%`, background: color }} /></div>
    </div>
  );
}

export const VERDICT_STYLE = {
  ok: "border-emerald-700 text-emerald-400",
  caution: "border-amber-700 text-amber-400",
  block: "border-red-700 text-red-400",
} as const;

export default function RiskCardView({ card }: { card: RiskCard }) {
  const rows: [string, string][] = [
    ["Pool", `${card.pool.name} (${card.pool.dex})`],
    ["Reserve", usd(card.pool.reserveUsd)],
    ["Slippage (size)", `${card.slippagePct.toFixed(3)}%`],
    ["Price impact", `${card.priceImpactPct.toFixed(3)}%`],
    ["Fee", `${card.feePct}%`],
    ["Max size (death-aware)", usd(card.maxSizeUsd)],
    ["Data version", card.dataVersion],
    ["Model version", card.modelVersion],
  ];
  return (
    <div className="space-y-4">
      <div className={`inline-block rounded border px-3 py-1 font-mono text-sm uppercase ${VERDICT_STYLE[card.verdict]}`}>
        verdict: {card.verdict}
      </div>
      <div className="space-y-2">
        <Gauge label="P(death) 1d" p={card.death.p1d} />
        <Gauge label="P(death) 7d" p={card.death.p7d} />
        <Gauge label="P(death) 30d" p={card.death.p30d} />
      </div>
      <table className="w-full text-sm">
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k} className="border-t border-zinc-800"><td className="py-1 text-zinc-400">{k}</td><td className="py-1 text-right font-mono">{v}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
