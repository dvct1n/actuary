/**
 * Decompose the gap between the naive (survivors-only, no costs) and honest backtests on real data.
 *
 *   npx tsx scripts/diagnose-backtest.ts                 # default params (the ones that looked suspicious)
 *   npx tsx scripts/diagnose-backtest.ts --minReserveUsd=20000 --entryAgeDays=3 --holdDays=14 --tp=50 --sl=20
 *   npx tsx scripts/diagnose-backtest.ts --minVolume24hUsd=20000   # v2 entry filter instead of the reserve proxy
 *   npx tsx scripts/diagnose-backtest.ts --minVolume24hUsd=20000 --entryAgeDays=2 --holdDays=30 --tp=0 --sl=0 --testWindow
 *       (the bt3 story's representative setting; the bt2 one used --minVolume24hUsd=50000)
 *       (--testWindow: only entries after the survival model's out-of-time split, as in scripts/graveyard-story.ts)
 *
 * Prints markdown tables:
 *  1. Signal-level ladder (every candidate trade at a fixed $1,000, no cash limit): naive -> + graveyard
 *     -> + death exits -> + costs = honest, so each step isolates ONE effect.
 *  2. The same ladder through the cash-limited portfolio (what the UI shows).
 *  3. Attribution of the honest portfolio's P&L (survivor vs graveyard price P&L, AMM costs, death exits).
 *  4. Consistency checks (same signals in both modes, equity curve = sum of trade P&L).
 *  5. The liquidity proxy: how often the sqrt-price proxy is implausibly small, and the entry-filter leak.
 * Runs with the bt1 settings (sqrt-proxy costs, fixed $ sizing), bt2 (constant-product costs), bt3 (calibrated per-DEX
 * costs; bt1-bt3 with hindsight-dated death exits) and the bt4 defaults (death exits when the rule fires point-in-time).
 * --bt3Only: skip the bt1 and bt2 sections.
 */
import {
  DAY,
  HONEST_VARIANT,
  MAX_DAILY_TURNOVER,
  NAIVE_VARIANT,
  reserveAt,
  runVariant,
  toDailyBars,
  trailingVolumeUsd,
  type BacktestOptions,
  type StrategyParams,
  type Trade,
  type TradePath,
  type Variant,
} from "../src/lib/core";
import { getUniverse } from "../src/lib/server/dataset";
import { DEATH_CFG, TRAIN_FRAC } from "../src/lib/server/split";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=") || "true"];
  }),
) as Record<string, string>;
const n = (k: string, d?: number) => (args[k] !== undefined ? Number(args[k]) : d);

const base: StrategyParams = {
  entryAgeDays: n("entryAgeDays", 3)!,
  holdDays: n("holdDays", 14)!,
  takeProfitPct: n("tp", 50) || undefined, // --tp=0 / --sl=0 disable
  stopLossPct: n("sl", 20) || undefined,
};
if (args.minVolume24hUsd) base.minVolume24hUsd = n("minVolume24hUsd");
else base.minReserveUsd = n("minReserveUsd", 20_000);

const f1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : String(x));
const usd = (x: number) => (x < 0 ? "-$" : "$") + Math.abs(Math.round(x)).toLocaleString("en-US");
const q = (xs: number[], fs = [0.1, 0.5, 0.9]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? fs.map((f) => s[Math.floor(f * (s.length - 1))]) : fs.map(() => NaN);
};
const pnl = (t: Trade) => t.exitUsd - t.entryUsd;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

const LADDER: { label: string; v: Variant }[] = [
  { label: "1. naive: survivors, no costs", v: NAIVE_VARIANT },
  { label: "2. + graveyard pools (no costs, no death exits)", v: { universe: "all", costs: false, deathExits: false } },
  { label: "3. + forced death exits", v: { universe: "all", costs: false, deathExits: true } },
  { label: "4. + AMM fee & impact = honest", v: HONEST_VARIANT },
  { label: "(survivors + costs only)", v: { universe: "survivors", costs: true, deathExits: false } },
];

function section(title: string, p: StrategyParams, opts: BacktestOptions, pools: Parameters<typeof runVariant>[0]) {
  console.log(`\n## ${title}\n`);
  console.log("params:", JSON.stringify(p), "costLiquidity:", opts.costLiquidity ?? "estimate");

  // 1. Signal level: unlimited capital, fixed $1,000 per signal.
  const sig = { ...p, positionUsd: 1_000, initialCapitalUsd: 1e12 };
  console.log("\n### 1. Signal level (every signal, $1,000 each, no cash limit)\n");
  console.log("| step | signals | in graveyard pools | death exits | mean trade % | total P&L | step effect |");
  console.log("|---|---|---|---|---|---|---|");
  let prev: number | null = null;
  for (const { label, v } of LADDER) {
    const r = runVariant(pools, sig, opts, v);
    const tot = sum(r.trades.map(pnl));
    const eff = prev === null || label.startsWith("(") ? "" : usd(tot - prev);
    console.log(
      `| ${label} | ${r.trades.length} | ${r.trades.filter((t) => t.poolDeadByEnd).length} | ${r.trades.filter((t) => t.exitReason === "death").length} | ${f1(r.summary.avgTradeReturnPct ?? 0)} | ${usd(tot)} | ${eff} |`,
    );
    if (!label.startsWith("(")) prev = tot;
  }

  // 2. Portfolio level.
  console.log("\n### 2. Cash-limited portfolio ($10,000 start)\n");
  const sizings: { name: string; p: StrategyParams }[] = [
    { name: "fixed $1,000", p: { ...p, positionUsd: 1_000 } },
    { name: "10% of equity", p: { ...p, positionUsd: undefined, positionFrac: 0.1 } },
  ];
  console.log("| sizing | step | candidates | taken | total return % | max DD % | CVaR95 % | dead-in-trade % | graveyard % |");
  console.log("|---|---|---|---|---|---|---|---|---|");
  for (const s of sizings)
    for (const { label, v } of LADDER) {
      const r = runVariant(pools, s.p, opts, v);
      console.log(
        `| ${s.name} | ${label} | ${r.candidates.length} | ${r.summary.trades} | ${f1(r.summary.totalReturnPct)} | ${f1(r.summary.maxDrawdownPct)} | ${f1(r.summary.cvar95Pct)} | ${f1(r.summary.deadTradesPct)} | ${f1(r.summary.graveyardTradesPct ?? 0)} |`,
      );
    }

  // 3. Attribution of the honest fixed-$ portfolio P&L.
  const hp = { ...p, positionUsd: 1_000 };
  const H = runVariant(pools, hp, opts, HONEST_VARIANT);
  const N = runVariant(pools, hp, opts, NAIVE_VARIANT);
  const mid = (t: Trade) => t.entryUsd * (t.exitPrice / t.entryPrice - 1); // P&L at mid, no costs
  const cost = (t: Trade) => mid(t) - pnl(t);
  const surv = H.trades.filter((t) => !t.poolDeadByEnd);
  const grave = H.trades.filter((t) => t.poolDeadByEnd);
  const deathEx = H.trades.filter((t) => t.exitReason === "death");
  console.log("\n### 3. Honest portfolio P&L attribution (fixed $1,000, $10,000 start)\n");
  console.log("| component | trades | USD | % of start capital |");
  console.log("|---|---|---|---|");
  const row = (k: string, nn: number, x: number) => console.log(`| ${k} | ${nn} | ${usd(x)} | ${f1(x / 100)} |`);
  row("(a) price P&L, pools alive at end", surv.length, sum(surv.map(mid)));
  row("(a) price P&L, pools dead by end (excluded from naive)", grave.length, sum(grave.map(mid)));
  row("    of which: trades closed by a death exit", deathEx.length, sum(deathEx.map(mid)));
  row("(b) entry + exit AMM fee & impact", H.trades.length, -sum(H.trades.map(cost)));
  row("= honest total P&L", H.trades.length, sum(H.trades.map(pnl)));
  row("naive total P&L (for reference)", N.trades.length, sum(N.trades.map(pnl)));
  console.log(
    `\n(d) portfolio: honest took ${H.trades.length} of ${H.candidates.length} signals (cash ran short for the rest);` +
      ` naive took ${N.trades.length} of ${N.candidates.length}. Last honest entry ${new Date(Math.max(...H.trades.map((t) => t.entryT)) * 1000).toISOString().slice(0, 10)}.`,
  );
  const ec = H.trades.map((t) => t.entryCostPct);
  const xc = H.trades.map((t) => t.exitCostPct);
  console.log(`entry cost % p10/p50/p90 ${q(ec).map(f1).join("/")}, exit cost % ${q(xc).map(f1).join("/")}`);

  // 4. Consistency checks.
  console.log("\n### 4. Consistency checks\n");
  const allSig = runVariant(pools, { ...p, positionUsd: 1_000, initialCapitalUsd: 1e12 }, opts, HONEST_VARIANT).candidates;
  const naiveSig = runVariant(pools, { ...p, positionUsd: 1_000, initialCapitalUsd: 1e12 }, opts, NAIVE_VARIANT).candidates;
  const byAddr = new Map<string, TradePath>(allSig.map((t) => [t.address, t]));
  let sameEntry = 0;
  let sameExit = 0;
  for (const t of naiveSig) {
    const h = byAddr.get(t.address);
    if (h && h.entryT === t.entryT && h.entryPrice === t.entryPrice) sameEntry++;
    if (h && h.exitT === t.exitT && h.exitPrice === t.exitPrice) sameExit++;
  }
  console.log(`naive signals present in honest with identical entry: ${sameEntry}/${naiveSig.length}; identical exit: ${sameExit}/${naiveSig.length}`);
  console.log(`honest-only signals (pools dead by end of data): ${allSig.length - naiveSig.length}; all of them dead by end: ${allSig.filter((t) => !naiveSig.some((x) => x.address === t.address)).every((t) => t.poolDeadByEnd)}`);
  for (const [name, r] of [["naive", N], ["honest", H]] as const) {
    const fin = r.summary.equity[r.summary.equity.length - 1].v;
    const expect = 10_000 + sum(r.trades.map(pnl));
    console.log(`${name}: final equity ${fin.toFixed(2)} vs start + sum(trade P&L) ${expect.toFixed(2)}; totalReturnPct ${r.summary.totalReturnPct.toFixed(2)} vs ${((expect / 10_000 - 1) * 100).toFixed(2)}`);
  }
}

function proxyReport(pools: Parameters<typeof runVariant>[0], p: StrategyParams, endT: number, startT?: number) {
  console.log("\n## 5. Liquidity proxy (sqrt-price, anchored at the snapshot reserve)\n");
  const sig = runVariant(pools, { ...p, minReserveUsd: undefined, minVolume24hUsd: undefined, positionUsd: 1_000, initialCapitalUsd: 1e12 }, { endT, deathConfig: DEATH_CFG, startT }, HONEST_VARIANT).candidates;
  const byAddr = new Map(pools.map((x) => [x.address, x]));
  const rows = sig.map((t) => {
    const pool = byAddr.get(t.address)!;
    const bars = toDailyBars(pool.candles);
    const prox = reserveAt(pool, t.entryT);
    const vol = trailingVolumeUsd(pool, t.entryT, 1);
    return { dead: t.poolDeadByEnd, prox, vol, later: bars[bars.length - 1].c / t.entryPrice, tooSmall: prox < vol / MAX_DAILY_TURNOVER };
  });
  console.log("| group | signals | proxy TVL p10/p50/p90 | 24h vol p10/p50/p90 | price end/entry p50 | proxy < vol/5 | proxy>=$20k | vol>=$20k |");
  console.log("|---|---|---|---|---|---|---|---|");
  for (const [k, rs] of [["alive at end", rows.filter((r) => !r.dead)], ["dead by end", rows.filter((r) => r.dead)]] as const) {
    console.log(
      `| ${k} | ${rs.length} | ${q(rs.map((r) => r.prox)).map(usd).join(" / ")} | ${q(rs.map((r) => r.vol)).map(usd).join(" / ")} | ${q(rs.map((r) => r.later), [0.5]).map((x) => x.toFixed(3))} | ${rs.filter((r) => r.tooSmall).length} | ${rs.filter((r) => r.prox >= 20_000).length} | ${rs.filter((r) => r.vol >= 20_000).length} |`,
    );
  }
  const pumped = rows.filter((r) => r.later > 3);
  console.log(`\nsignals whose price later rose >3x: ${pumped.length}; proxy below vol/5 among them: ${pumped.filter((r) => r.tooSmall).length}`);
  console.log(
    "Reading: the proxy filter keeps a pool only if its END-of-data reserve, scaled back by sqrt(price), clears the bar." +
      " Pools whose LP was later pulled (most of the graveyard) are dropped by information from the future; a volume filter has no such leak.",
  );
}

async function main() {
  const u = await getUniverse();
  let startT: number | undefined;
  if (args.testWindow) {
    // Same split time as lib/server/split.ts makeSplit (no model needed here).
    let tMin = Infinity;
    for (const p of u.pools) if (p.candles.length) tMin = Math.min(tMin, p.candles[0].t);
    startT = Math.floor((tMin + (u.asOf - tMin) * TRAIN_FRAC) / DAY) * DAY;
    console.log(`test window: entries from ${new Date(startT * 1000).toISOString().slice(0, 10)}`);
  }
  // bt1-bt3 dated death exits with hindsight; bt4 (the default) exits when the rule fires point-in-time.
  const hs = { deathExitTiming: "hindsight" } as const;
  const opts1: BacktestOptions = { endT: u.asOf, deathConfig: DEATH_CFG, costLiquidity: "sqrtProxy", costModel: "constant-product", startT, ...hs };
  const opts2: BacktestOptions = { endT: u.asOf, deathConfig: DEATH_CFG, costModel: "constant-product", startT, ...hs };
  const opts3: BacktestOptions = { endT: u.asOf, deathConfig: DEATH_CFG, startT, ...hs };
  const opts4: BacktestOptions = { endT: u.asOf, deathConfig: DEATH_CFG, startT };
  console.log(`# Backtest diagnosis — ${u.pools.length} pools, asOf ${new Date(u.asOf * 1000).toISOString()}`);
  if (!args.bt3Only) {
    section("bt1 settings (sqrt-proxy costs, constant product, as originally shipped)", base, opts1, u.pools);
    section("bt2 (proxy floored by volume, constant-product costs)", base, opts2, u.pools);
  }
  section("bt3 (bt2 + costs from the per-DEX model calibrated on Jupiter quotes; death exits dated with hindsight)", base, opts3, u.pools);
  section("bt4 defaults (bt3 with point-in-time death exits)", base, opts4, u.pools);
  proxyReport(u.pools, base, u.asOf, startT);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
