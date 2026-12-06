import { describe, expect, it } from "vitest";
import type { Candle } from "../../types";
import { expandGrid, runBacktest, sweepBacktest, timeSplit, type StrategyParams } from "../backtest";
import { swapCost } from "../cost";
import { trainSurvivalModel, buildTrainingSet } from "../survival";
import { generateSyntheticPools } from "../synthetic";
import { DAY, type PoolWithHistory } from "../util";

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
    const res = runBacktest([pool("FLAT", [1, 1, 1, 1, 1, 1], 100_000)], params);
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

  it("a pool that dies: absent from naive, honest marks to the crash and exits into thin liquidity", () => {
    // Snapshot reserve $500 at price 0.01 -> at entry (price 1) proxy TVL = 500*sqrt(1/0.01) = $5,000
    const dead = pool("DEAD", [1, 1, 1, 0.01, 0.01], 500);
    const res = runBacktest([dead], params);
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
    expect(res.dataVersion).toMatch(/^[0-9a-f]{64}$/);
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
