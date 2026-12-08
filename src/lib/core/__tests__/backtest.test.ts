import { describe, expect, it } from "vitest";
import type { Candle } from "../../types";
import {
  BACKTEST_VERSION,
  HONEST_VARIANT,
  NAIVE_VARIANT,
  expandGrid,
  preparePools,
  runBacktest,
  runVariant,
  sweepBacktest,
  timeSplit,
  type StrategyParams,
} from "../backtest";
import { swapCost } from "../cost";
import { calibratedCost, calibratedFeePct } from "../impact";
import { IMPACT_CALIBRATION } from "../impact-calibration";
import { POINT_IN_TIME_MASK, buildScheduledObservations, maskObservations, predictDeath, trainSurvivalModel, buildTrainingSet, truncatePoolsAt } from "../survival";
import { computeFeatures } from "../features";
import { generateSyntheticPools } from "../synthetic";
import { DAY, MAX_DAILY_TURNOVER, liquidityEstimate, reserveAt, trailingVolumeUsd, type PoolWithHistory } from "../util";

const T0 = 1_700_006_400;
const series = (closes: number[]): Candle[] => closes.map((c, i) => ({ t: T0 + i * DAY, o: c, h: c, l: c, c, v: 1000 }));
const pool = (address: string, closes: number[], reserveUsd: number): PoolWithHistory => ({
  address,
  name: address,
  dex: "raydium",
  baseToken: { address: address + "b", symbol: "B" },
  quoteToken: { address: "q", symbol: "SOL" },
  createdAt: T0,
  reserveUsd,
  volume24hUsd: 1000,
  feeTierPct: 0.25,
  candles: series(closes),
});

describe("backtest - hand-checked single pools", () => {
  const params: StrategyParams = { entryAgeDays: 1, minReserveUsd: 1_000, holdDays: 3, positionUsd: 1_000, initialCapitalUsd: 10_000 };

  it("flat price: naive = 0%, honest = exactly the entry + exit AMM costs", () => {
    const res = runBacktest([pool("FLAT", [1, 1, 1, 1, 1, 1], 100_000)], params, { costModel: "constant-product" });
    expect(res.naive.trades).toBe(1);
    expect(res.naive.totalReturnPct).toBeCloseTo(0, 12);
    // entry: $1,000 into TVL $100k at 0.25% -> mid value v; exit: sell v at mid into the same pool.
    const v = swapCost(1_000, 100_000, 0.25).receivedUsd;
    const back = swapCost(v, 100_000, 0.25).receivedUsd;
    const tr = res.trades.honest[0];
    expect(tr.exitUsd).toBeCloseTo(back, 9);
    expect(tr.exitReason).toBe("time");
    expect(tr.exitT).toBe(T0 + 4 * DAY);
    expect(res.honest.totalReturnPct).toBeCloseTo(((back - 1_000) / 10_000) * 100, 9);
    expect(res.honest.deadTradesPct).toBe(0);
  });

  it("calibrated costs (default): buy curve at entry, sell curve at exit, the DEX family's fee", () => {
    const orca = { ...pool("CLMM", [1, 1, 1, 1, 1, 1], 100_000), dex: "orca", feeTierPct: undefined };
    const res = runBacktest([orca], params);
    const cal = IMPACT_CALIBRATION;
    const fee = calibratedFeePct(cal, "orca");
    const tr = res.trades.honest[0];
    // The family's turnover term (if any) sees the trailing 24h volume at entry.
    const vol = tr.entryVolume24hUsd;
    const e = calibratedCost(1_000, tr.entryLiqUsd, "orca", cal, { side: "buy", feePct: fee, volume24hUsd: vol });
    const v = 1_000 * (1 - e.slippagePct / 100);
    const x = calibratedCost(v, tr.exitLiqUsd, "orca", cal, { side: "sell", feePct: fee, volume24hUsd: vol });
    expect(tr.entryCostPct).toBeCloseTo(e.slippagePct, 9);
    expect(tr.exitUsd).toBeCloseTo(v * (1 - x.slippagePct / 100), 9);
    // Concentrated liquidity is deeper than x*y=k on the TVL: cheaper than the constant-product backtest.
    const cp = runBacktest([orca], params, { costModel: "constant-product" }).trades.honest[0];
    expect(tr.exitUsd).toBeGreaterThan(cp.exitUsd);
  });

  it("a pool that dies: absent from naive, honest marks to the crash and exits into thin liquidity", () => {
    // Snapshot reserve $500 at price 0.01 -> at entry (price 1) proxy TVL = 500*sqrt(1/0.01) = $5,000
    const dead = pool("DEAD", [1, 1, 1, 0.01, 0.01], 500);
    const res = runBacktest([dead], params, { costModel: "constant-product" });
    expect(res.naive.trades).toBe(0);
    expect(res.honest.trades).toBe(1);
    const tr = res.trades.honest[0];
    expect(tr.exitReason).toBe("death");
    expect(tr.poolDied).toBe(true);
    expect(tr.exitT).toBe(T0 + 3 * DAY);
    const v = swapCost(1_000, 5_000, 0.25).receivedUsd;
    const back = swapCost(v * 0.01, 500, 0.25).receivedUsd;
    expect(tr.exitUsd).toBeCloseTo(back, 9);
    expect(tr.returnPct).toBeLessThan(-99);
    expect(res.honest.deadTradesPct).toBe(100);
    expect(res.honest.maxDrawdownPct).toBeGreaterThan(9);
  });

  it("take-profit fills at the TP level, not at a moonshot close; stop-loss fills at the stop or a gapped open", () => {
    const moon = pool("MOON", [1, 1, 1, 1, 1, 1], 1e9);
    moon.candles[2] = { t: T0 + 2 * DAY, o: 1, h: 80, l: 1, c: 75, v: 1000 }; // +7400% close in one bar
    const tp = runBacktest([moon], { ...params, takeProfitPct: 50 }).trades.honest[0];
    expect(tp.exitReason).toBe("tp");
    expect(tp.exitPrice).toBeCloseTo(1.5, 12);
    const gap = pool("GAP", [1, 1, 1, 1, 1, 1], 1e9);
    gap.candles[2] = { t: T0 + 2 * DAY, o: 0.4, h: 0.4, l: 0.3, c: 0.35, v: 1000 }; // gaps below a 20% stop
    const sl = runBacktest([gap], { ...params, stopLossPct: 20 }).trades.honest[0];
    expect(sl.exitReason).toBe("sl");
    expect(sl.exitPrice).toBeCloseTo(0.4, 12);
  });

  it("take-profit and stop-loss on closes", () => {
    const up = runBacktest([pool("UP", [1, 1, 1.2, 1.6, 2], 1e6)], { ...params, takeProfitPct: 50 });
    expect(up.trades.naive[0].exitReason).toBe("tp");
    expect(up.trades.naive[0].exitPrice).toBe(1.6);
    const down = runBacktest([pool("DN", [1, 1, 0.9, 0.6, 2], 1e6)], { ...params, stopLossPct: 30 });
    expect(down.trades.naive[0].exitReason).toBe("sl");
    expect(down.trades.naive[0].returnPct).toBeCloseTo(-40, 9);
  });

  it("min reserve filter and cash constraint", () => {
    expect(runBacktest([pool("SMALL", [1, 1, 1, 1], 500)], params).honest.trades).toBe(0);
    const many = Array.from({ length: 5 }, (_, i) => pool("P" + i, [1, 1, 1, 1, 1], 1e6));
    const r = runBacktest(many, { ...params, initialCapitalUsd: 2_500 });
    expect(r.naive.trades).toBe(2); // only 2 x $1,000 fit in $2,500
  });
});

describe("backtest - synthetic universe with deaths", () => {
  const { pools, endT } = generateSyntheticPools({ n: 300, seed: 5, days: 150 });
  const params: StrategyParams = { entryAgeDays: 2, minReserveUsd: 5_000, holdDays: 14, positionUsd: 1_000, initialCapitalUsd: 1e9 };

  it("honest return <= naive return; graveyard shows up only in honest", () => {
    const res = runBacktest(pools, params, { endT });
    expect(res.naive.trades).toBeGreaterThan(10);
    expect(res.honest.trades).toBeGreaterThan(res.naive.trades);
    expect(res.honest.totalReturnPct).toBeLessThanOrEqual(res.naive.totalReturnPct);
    expect(res.naive.deadTradesPct).toBe(0);
    expect(res.honest.deadTradesPct).toBeGreaterThan(0);
    expect(res.honest.cvar95Pct).toBeGreaterThan(res.naive.cvar95Pct);
    expect(res.universeVersion).toMatch(/^[0-9a-f]{64}$/);
    // deterministic
    expect(runBacktest(pools, params, { endT })).toEqual(res);
  });

  it("time split: model trained before the split; lookahead is refused", () => {
    const split = timeSplit(pools, { trainFrac: 0.5 });
    expect(split.model.trainedUntil).toBe(split.splitT);
    for (const p of split.trainPools) for (const c of p.candles) expect(c.t).toBeLessThanOrEqual(split.splitT);
    const filtered = runBacktest(pools, { ...params, maxP7d: 0.2 }, split.backtestOptions);
    for (const tr of filtered.trades.honest) {
      expect(tr.entryT).toBeGreaterThanOrEqual(split.splitT);
      expect(tr.p7d!).toBeLessThanOrEqual(0.2);
    }
    expect(filtered.params.modelVersion).toBe(split.model.modelVersion);

    const leaky = trainSurvivalModel(buildTrainingSet(pools, 3, { asOf: endT }));
    expect(() => runBacktest(pools, { ...params, maxP7d: 0.2 }, { model: leaky, startT: split.splitT })).toThrow(/lookahead/);
    expect(() => runBacktest(pools, { ...params, maxP7d: 0.2 })).toThrow(/requires/);
  });

  it("time split: the shipped point-in-time recipe, zero weight on every masked feature", () => {
    const split = timeSplit(pools, { trainFrac: 0.5, masked: ["ageDays"] });
    expect(split.maskedFeatures).toEqual([...POINT_IN_TIME_MASK, "ageDays"]);
    // Design columns built from a masked feature carry weight exactly 0 at every horizon.
    const maskedCols = split.model.designNames.map((n, i) => [n, i] as const).filter(([n]) => split.maskedFeatures.some((f) => n.includes(f)));
    expect(maskedCols.map(([n]) => n)).toEqual(expect.arrayContaining(["logLiquidityUsd", "log1p(volToLiq)", "top10HolderPct/100", "mintRenounced", "freezeRenounced", "log1p(ageDays)"]));
    for (const h of ["1", "7", "30"] as const) for (const [, i] of maskedCols) expect(split.model.horizons[h].weights[i]).toBe(0);
    // ... so predictions ignore the masked inputs entirely.
    const f = computeFeatures(pools[0], split.splitT);
    const g = { ...f, logLiquidityUsd: f.logLiquidityUsd + 5, volToLiq: f.volToLiq * 10 + 1, top10HolderPct: 99, mintRenounced: 1 - (f.mintRenounced ?? 0), freezeRenounced: 1 - (f.freezeRenounced ?? 0), ageDays: f.ageDays + 100 };
    expect(predictDeath(split.model, g)).toEqual(predictDeath(split.model, f));
    // Same model as the recipe spelled out (point-in-time labels at the split, scheduled observations, mask).
    const obs = maskObservations(buildScheduledObservations(truncatePoolsAt(pools, split.splitT), split.splitT, { labels: "pointInTime" }), split.maskedFeatures);
    expect(trainSurvivalModel(obs, { trainedUntil: split.splitT }).modelVersion).toBe(split.model.modelVersion);
    // Hindsight labels / no mask (the old timeSplit) would give a different model.
    expect(trainSurvivalModel(buildTrainingSet(truncatePoolsAt(pools, split.splitT), 3, { asOf: split.splitT }), { trainedUntil: split.splitT }).modelVersion).not.toBe(split.model.modelVersion);
  });

  it("parameter sweep covers the grid", () => {
    const grid = { holdDays: [7, 14], minReserveUsd: [1_000, 50_000] };
    expect(expandGrid(params, grid).length).toBe(4);
    const results = sweepBacktest(pools, params, grid, { endT });
    expect(results.length).toBe(4);
    expect(results.map((r) => [r.params.holdDays, r.params.minReserveUsd])).toEqual([
      // keys sorted (holdDays, minReserveUsd); the first key varies slowest
      [7, 1_000],
      [7, 50_000],
      [14, 1_000],
      [14, 50_000],
    ]);
    for (const r of results) expect(r.honest.totalReturnPct).toBeLessThanOrEqual(r.naive.totalReturnPct);
  });
});

describe("backtest v2 methodology (bt2)", () => {
  const params: StrategyParams = { entryAgeDays: 1, holdDays: 3, initialCapitalUsd: 10_000 };

  it("liquidity estimate: sqrt proxy floored at trailing volume / MAX_DAILY_TURNOVER; a reserve history wins", () => {
    // Pumped 100x after day 1: proxy at day 1 = 1e6 * sqrt(1/100) = $100k... make it tiny instead: $10k snapshot -> $1k.
    const p = pool("PUMP", [1, 1, 100], 10_000);
    p.candles[1].v = 50_000; // $50k traded in the 24h up to day 1
    const t = T0 + DAY;
    expect(reserveAt(p, t)).toBeCloseTo(1_000, 9);
    expect(trailingVolumeUsd(p, t)).toBe(50_000);
    expect(liquidityEstimate(p, t)).toBeCloseTo(50_000 / MAX_DAILY_TURNOVER, 9);
    // floor never lowers the proxy
    expect(liquidityEstimate(p, T0 + 2 * DAY)).toBeCloseTo(10_000, 9);
    const withHist = { ...p, reserveHistory: [{ t: T0, reserveUsd: 777 }] };
    expect(liquidityEstimate(withHist, t)).toBe(777);
  });

  it("volume entry filter only uses volume known at entry (no lookahead)", () => {
    const late = pool("LATE", [1, 1, 1, 1, 1], 1e6);
    for (const c of late.candles) c.v = 100;
    late.candles[3].v = 1e7; // huge volume AFTER the day-1 entry
    expect(runBacktest([late], { ...params, minVolume24hUsd: 10_000 }).honest.trades).toBe(0);
    late.candles[1].v = 20_000; // volume of the day that closes at the entry time
    expect(runBacktest([late], { ...params, minVolume24hUsd: 10_000 }).honest.trades).toBe(1);
  });

  it("default sizing is 10% of marked-to-market equity, so a loss shrinks the next position", () => {
    // A: entry day 1 at 1, falls to 0.5 by day 4 (exit). B: created 4 days later, enters after A's exit.
    const a = pool("A", [1, 1, 1, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5], 1e12);
    const b = pool("B", [1, 1, 1, 1, 1], 1e12);
    b.createdAt = T0 + 4 * DAY;
    b.candles = b.candles.map((c, i) => ({ ...c, t: T0 + (4 + i) * DAY }));
    const r = runBacktest([a, b], params);
    const [ta, tb] = r.trades.naive;
    expect(ta.entryUsd).toBeCloseTo(1_000, 9);
    expect(ta.exitUsd).toBeCloseTo(500, 9);
    expect(tb.entryT).toBeGreaterThanOrEqual(ta.exitT);
    expect(tb.entryUsd).toBeCloseTo(0.1 * 9_500, 9);
    expect(r.params.positionFrac).toBe(0.1);
    expect(r.params.backtestVersion).toBe(BACKTEST_VERSION);
    // fixed sizing is still available
    expect(runBacktest([a, b], { ...params, positionUsd: 1_000 }).trades.naive[1].entryUsd).toBe(1_000);
  });

  it("graveyard share counts pools dead by end of data even when they died after the exit", () => {
    // Entered day 1, exits day 4 at the horizon; crashes for good on day 7.
    const later = pool("LATER", [1, 1, 1, 1, 1, 1, 1, 0.001, 0.001, 0.001], 1_000);
    const r = runBacktest([later], { ...params, positionUsd: 1_000 });
    expect(r.naive.trades).toBe(0);
    expect(r.honest.trades).toBe(1);
    expect(r.trades.honest[0].exitReason).toBe("time");
    expect(r.honest.deadTradesPct).toBe(0);
    expect(r.honest.graveyardTradesPct).toBe(100);
  });

  it("naive and honest share entry signals; the difference is only universe, costs and death exits", () => {
    const { pools, endT } = generateSyntheticPools({ n: 200, seed: 11, days: 120 });
    const p: StrategyParams = { entryAgeDays: 2, minVolume24hUsd: 0, holdDays: 10, takeProfitPct: 80, stopLossPct: 40 };
    const pre = preparePools(pools, { endT });
    const n = runVariant(pools, p, { endT }, NAIVE_VARIANT, pre).candidates;
    const h = runVariant(pools, p, { endT }, HONEST_VARIANT, pre).candidates;
    const g = runVariant(pools, p, { endT }, { universe: "all", costs: false, deathExits: false }, pre).candidates;
    const hb = new Map(h.map((x) => [x.address, x]));
    expect(n.length).toBeGreaterThan(5);
    for (const t of n) {
      const x = hb.get(t.address)!;
      expect([x.entryT, x.entryPrice]).toEqual([t.entryT, t.entryPrice]);
      // A survivor can still be declared dead point-in-time during the trade (and recover later): only then do exits differ.
      if (x.exitReason !== "death") expect([x.exitT, x.exitPrice]).toEqual([t.exitT, t.exitPrice]);
      else expect(x.poolDied && x.exitT <= t.exitT).toBe(true);
    }
    expect(g.map((x) => x.address)).toEqual(h.map((x) => x.address)); // same signals with or without costs/death
    for (const x of h) if (!n.some((t) => t.address === x.address)) expect(x.poolDeadByEnd).toBe(true);
    // preparePools only caches; results are identical without it
    expect(runVariant(pools, p, { endT }, HONEST_VARIANT).summary).toEqual(runVariant(pools, p, { endT }, HONEST_VARIANT, pre).summary);
  });

  it("final equity equals start capital plus the sum of trade P&L", () => {
    const { pools, endT } = generateSyntheticPools({ n: 150, seed: 3, days: 120 });
    const r = runBacktest(pools, { entryAgeDays: 2, minVolume24hUsd: 0, holdDays: 14, stopLossPct: 30 }, { endT });
    for (const m of ["naive", "honest"] as const) {
      const s = r[m];
      const pnl = r.trades[m].reduce((a, t) => a + t.exitUsd - t.entryUsd, 0);
      expect(s.equity[s.equity.length - 1].v).toBeCloseTo(10_000 + pnl, 6);
      expect(s.totalReturnPct).toBeCloseTo((pnl / 10_000) * 100, 6);
    }
  });
});

describe("backtest - death dated before the entry bar (exit never precedes entry)", () => {
  const mk = (address: string, bars: Partial<Candle>[]): PoolWithHistory => ({
    ...pool(address, [], 100_000),
    candles: bars.map((b, i) => ({ t: T0 + i * DAY, o: b.c!, h: b.c!, l: b.c!, v: 10_000, ...b }) as Candle),
  });
  const opts = { endT: T0 + 40 * DAY, deathConfig: { minActiveVolumeUsd: 100, censorAtLastActivity: true } };

  it("crash before entry with no later bar: exits at the entry bar and entry price, not before it", () => {
    // day0 c=1, day1 crash to 0.01 (death by the crash rule), day2 entry at 0.009; nothing after.
    const p = mk("PRE", [{ c: 1 }, { c: 0.01 }, { c: 0.009 }]);
    const tr = runBacktest([p], { entryAgeDays: 2, holdDays: 30, minVolume24hUsd: 5_000, positionUsd: 1_000 }, opts).trades.honest[0];
    expect(tr.exitReason).toBe("death");
    expect(tr.exitT).toBe(tr.entryT);
    expect(tr.exitPrice).toBe(0.009);
    expect(tr.poolDied).toBe(true);
  });

  it("inactive death dated before a dust entry bar: exit price comes from the entry bar, not the last active close", () => {
    const p = mk("DUST", [{ c: 1, v: 10_000 }, { c: 2, v: 1 }, { c: 3, v: 1 }]);
    const tr = runBacktest([p], { entryAgeDays: 2, holdDays: 30, positionUsd: 1_000 }, opts).trades.honest[0];
    expect(tr.exitT).toBeGreaterThanOrEqual(tr.entryT);
    expect(tr.exitPrice).toBe(3);
  });

  it("a pool already dead point-in-time at entry is sold at once, at the entry bar (signal kept, not skipped)", () => {
    const p = mk("LATER", [{ c: 1 }, { c: 0.01 }, { c: 0.009 }, { c: 0.008 }]);
    const tr = runBacktest([p], { entryAgeDays: 2, holdDays: 30, minVolume24hUsd: 5_000, positionUsd: 1_000 }, opts).trades.honest[0];
    expect(tr.exitReason).toBe("death");
    expect(tr.exitT).toBe(T0 + 2 * DAY);
    expect(tr.exitPrice).toBe(0.009);
    // bt3 hindsight timing (diagnostics only): exits at the first later bar.
    const h = runBacktest([p], { entryAgeDays: 2, holdDays: 30, minVolume24hUsd: 5_000, positionUsd: 1_000 }, { ...opts, deathExitTiming: "hindsight" }).trades.honest[0];
    expect(h.exitT).toBe(T0 + 3 * DAY);
    expect(h.exitPrice).toBe(0.008);
  });
});
