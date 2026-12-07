// Point-in-time death labels, features and death-exit timing (bt4).
import { describe, expect, it } from "vitest";
import type { Candle } from "../../types";
import { HONEST_VARIANT, runBacktest, runVariant } from "../backtest";
import { COINGECKO_DEATH_CONFIG, deadSpellAt, deathTimeline, detectDeath, nextDeclarationAfter, poolDeathTimeline } from "../death";
import { computeFeatures } from "../features";
import { POINT_IN_TIME_MASK, buildTrainingSet, designVector, labelAt, maskObservations, predictDeath, trainSurvivalModel } from "../survival";
import { generateSyntheticPools } from "../synthetic";
import { DAY, mulberry32, type PoolWithHistory } from "../util";

const T0 = 1_700_006_400; // day aligned
const CFG = COINGECKO_DEATH_CONFIG; // >= $100 is an active day; 14 silent days = inactive
type Bar = { c: number; v?: number; day?: number };
/** Daily bars; `day` places a bar on that day (default: consecutive). */
function candles(bars: Bar[]): Candle[] {
  let d = -1;
  return bars.map((b) => {
    d = b.day ?? d + 1;
    return { t: T0 + d * DAY, o: b.c, h: b.c, l: b.c, c: b.c, v: b.v ?? 10_000 };
  });
}
const mkPool = (address: string, cs: Candle[]): PoolWithHistory => ({
  address,
  name: address,
  dex: "raydium",
  baseToken: { address: address + "b", symbol: "B" },
  quoteToken: { address: "q", symbol: "SOL" },
  createdAt: T0 - DAY,
  reserveUsd: 100_000,
  volume24hUsd: 10_000,
  feeTierPct: 0.25,
  candles: cs,
});

describe("deathTimeline (point-in-time death state)", () => {
  it("inactivity fires 14 days after the last active day, at the last close before it; a later active day ends it", () => {
    // Active days 0..4, dust on day 10, active again on day 30.
    const cs = candles([{ c: 1 }, { c: 1 }, { c: 1 }, { c: 1 }, { c: 2 }, { c: 3, v: 5, day: 10 }, { c: 4, day: 30 }]);
    const tl = deathTimeline(cs, { asOf: T0 + 40 * DAY, config: CFG });
    expect(tl.spells).toEqual([{ fromT: T0 + 18 * DAY, toT: T0 + 30 * DAY, cause: "inactive", price: 3 }]);
    expect(deadSpellAt(tl, T0 + 18 * DAY - 1)).toBeNull();
    expect(deadSpellAt(tl, T0 + 18 * DAY)?.cause).toBe("inactive");
    expect(deadSpellAt(tl, T0 + 30 * DAY)).toBeNull();
    expect(nextDeclarationAfter(tl, T0 + 5 * DAY)?.fromT).toBe(T0 + 18 * DAY);
  });

  it("a silence still short of 14 days at asOf is not a death", () => {
    const cs = candles([{ c: 1 }, { c: 1 }]);
    expect(deathTimeline(cs, { asOf: T0 + DAY + 14 * DAY - 1, config: CFG }).spells).toEqual([]);
    expect(deathTimeline(cs, { asOf: T0 + DAY + 14 * DAY, config: CFG }).spells).toHaveLength(1);
  });

  it("a crash fires at the close of the >95% drawdown bar and holds until a close is back >= 10% of the peak", () => {
    const cs = candles([{ c: 1 }, { c: 2 }, { c: 0.09 }, { c: 0.1 }, { c: 0.25 }, { c: 0.3 }]);
    const tl = deathTimeline(cs, { asOf: T0 + 5 * DAY, config: CFG });
    expect(tl.spells).toEqual([{ fromT: T0 + 2 * DAY, toT: T0 + 4 * DAY, cause: "crash", price: 0.09 }]);
    // The hindsight rule says the pool never died (it recovered); point-in-time it was dead on days 2-3.
    expect(detectDeath(cs, { asOf: T0 + 5 * DAY, config: CFG }).died).toBe(false);
  });

  it("bonding curve that goes silent near its peak migrates (censored), no death spell", () => {
    const cs = candles([{ c: 1 }, { c: 8 }, { c: 15 }]);
    const tl = deathTimeline(cs, { asOf: T0 + 40 * DAY, config: CFG, bondingCurve: true });
    expect(tl.migratedT).toBe(T0 + 16 * DAY);
    expect(tl.spells).toEqual([]);
  });

  it("matches the hindsight rule judged on truncated data at every moment (random series)", () => {
    const rng = mulberry32(11);
    for (let k = 0; k < 40; k++) {
      const bars: Bar[] = [];
      let day = 0;
      let px = 1;
      for (let i = 0; i < 60; i++) {
        day += rng() < 0.15 ? 1 + Math.floor(rng() * 20) : 1;
        px *= Math.exp((rng() - 0.5) * (rng() < 0.05 ? 8 : 0.6));
        bars.push({ c: px, v: rng() < 0.3 ? rng() * 100 : 1_000, day });
      }
      const cs = candles(bars);
      const asOf = T0 + (day + 20) * DAY;
      const tl = deathTimeline(cs, { asOf, config: CFG });
      for (let t = T0 + DAY / 2; t <= asOf; t += DAY) {
        const h = detectDeath(cs.filter((c) => c.t <= t), { asOf: t, config: CFG });
        expect(deadSpellAt(tl, t) !== null).toBe(h.died);
      }
    }
  });
});

describe("point-in-time labels (buildTrainingSet labels: pointInTime)", () => {
  // Active 0..4, then silent: inactive from day 18 (= day 4 + 14). Data until day 40.
  const silent = mkPool("SIL", candles([{ c: 1 }, { c: 1 }, { c: 1 }, { c: 1 }, { c: 1 }]));
  const asOf = T0 + 40 * DAY;

  it("keeps the silent days before the declaration, labels them with the declaration time, and stops at it", () => {
    const obs = buildTrainingSet([silent], 1, { asOf, deathConfig: CFG, labels: "pointInTime" });
    expect(obs.map((o) => (o.t - T0) / DAY)).toEqual([...Array(18).keys()]);
    const day11 = obs.find((o) => o.t === T0 + 11 * DAY)!;
    expect(day11.features.daysSilent).toBe(7);
    expect(day11.died).toBe(true);
    expect(day11.daysToEvent).toBe(7);
    expect(labelAt(day11, 7)).toBe(1);
    expect(labelAt(obs.find((o) => o.t === T0 + 10 * DAY)!, 7)).toBe(0);
    // The hindsight set stops at the last candle and dates the death at day 5.
    const hs = buildTrainingSet([silent], 1, { asOf, deathConfig: CFG });
    expect(hs.map((o) => (o.t - T0) / DAY)).toEqual([0, 1, 2, 3, 4]);
  });

  it("labels depend only on data up to t + h (a later recovery does not change them); dead days are skipped", () => {
    // Crash on day 3; one pool recovers on day 20, the other never does.
    const base = [{ c: 1 }, { c: 1 }, { c: 1 }, { c: 0.01 }, ...Array.from({ length: 16 }, () => ({ c: 0.01 }))];
    const a = mkPool("A", candles([...base, { c: 1 }, { c: 1 }]));
    const b = mkPool("B", candles([...base, { c: 0.01 }, { c: 0.01 }]));
    const end = T0 + 21 * DAY;
    const oa = buildTrainingSet([a], 1, { asOf: end, deathConfig: CFG, labels: "pointInTime" });
    const ob = buildTrainingSet([b], 1, { asOf: end, deathConfig: CFG, labels: "pointInTime" });
    const before = (os: typeof oa) => os.filter((o) => o.t < T0 + 3 * DAY).map((o) => [o.t, labelAt(o, 1), labelAt(o, 7)]);
    expect(before(oa)).toEqual(before(ob));
    expect(before(oa)).toEqual([[T0, 0, 1], [T0 + DAY, 0, 1], [T0 + 2 * DAY, 1, 1]]);
    // A is alive again from day 20 and observed then; B is never observed while dead.
    expect(oa.some((o) => o.t >= T0 + 20 * DAY)).toBe(true);
    expect(ob.every((o) => o.t < T0 + 3 * DAY)).toBe(true);
  });
});

describe("point-in-time features", () => {
  const cs = candles([{ c: 1 }, { c: 4 }, { c: 2 }, { c: 1, v: 50 }, { c: 1, v: 0 }]);
  const p = mkPool("F", cs);

  it("daysSilent, drawdownFromPeak, daysSincePeak", () => {
    const f = computeFeatures(p, T0 + 6 * DAY);
    expect(f.daysSilent).toBe(4); // last >= $100 day is day 2
    expect(f.drawdownFromPeak).toBeCloseTo(0.75, 12);
    expect(f.daysSincePeak).toBe(5);
    expect(computeFeatures(p, T0 + 2 * DAY)).toMatchObject({ daysSilent: 0, drawdownFromPeak: 0.5, daysSincePeak: 1 });
  });

  it("use only candles <= t: a different future gives the same unmasked features", () => {
    const other = mkPool("G", [...cs.slice(0, 3), { t: T0 + 3 * DAY, o: 100, h: 100, l: 100, c: 100, v: 1e6 }]);
    const t = T0 + 2 * DAY;
    // The liquidity proxy is anchored at the last candle (snapshot), so it differs: it is masked (POINT_IN_TIME_MASK).
    const unmasked = (f: ReturnType<typeof computeFeatures>) => designVector({ ...f, logLiquidityUsd: 0, volToLiq: 0 });
    expect(unmasked(computeFeatures(other, t))).toEqual(unmasked(computeFeatures(p, t)));
    expect(computeFeatures(other, t).logLiquidityUsd).not.toBe(computeFeatures(p, t).logLiquidityUsd);
  });
});

describe("bt4 death exits (point-in-time)", () => {
  const opts = (endDay: number) => ({ endT: T0 + endDay * DAY, deathConfig: CFG });
  const params = { entryAgeDays: 2, holdDays: 30, minVolume24hUsd: 5_000, positionUsd: 1_000 };

  it("inactivity exit happens 14 days after the last active day, at the last close before it (not at the hindsight date)", () => {
    // Created day -1; entry day 1 (age 2) at 2; last active day 4 (close 3); dust on day 8 (close 2.5).
    const p = mkPool("INACT", candles([{ c: 1 }, { c: 2 }, { c: 2 }, { c: 2 }, { c: 3 }, { c: 2.5, v: 1, day: 8 }]));
    const tr = runBacktest([p], params, opts(40)).trades.honest[0];
    expect(tr.exitReason).toBe("death");
    expect(tr.exitT).toBe(T0 + 18 * DAY);
    expect(tr.exitPrice).toBe(2.5);
    expect(tr.poolDied).toBe(true);
    // bt3 (hindsight) dated it at the last active day + 1 and sold at the dust bar of day 8.
    const h = runBacktest([p], params, { ...opts(40), deathExitTiming: "hindsight" }).trades.honest[0];
    expect(h.exitT).toBe(T0 + 8 * DAY);
  });

  it("crash exit at the close of the crash bar, before the stop", () => {
    const p = mkPool("CRASH", candles([{ c: 1 }, { c: 2 }, { c: 2 }, { c: 0.05 }, { c: 1 }, { c: 2 }]));
    const tr = runBacktest([p], { ...params, stopLossPct: 20 }, opts(6)).trades.honest[0];
    expect(tr).toMatchObject({ exitReason: "death", exitT: T0 + 3 * DAY, exitPrice: 0.05 });
  });

  it("two pools identical up to day t get the same decision at t (exit and filter), whatever happens after", () => {
    // Identical through day 11 (crash on day 11); A recovers on day 12, B never does.
    const head = [{ c: 1 }, { c: 2 }, { c: 2 }, ...Array.from({ length: 8 }, () => ({ c: 2 })), { c: 0.02 }];
    const a = mkPool("A", candles([...head, { c: 1.5 }, { c: 1.6 }]));
    const b = mkPool("B", candles([...head, { c: 0.02 }, { c: 0.02 }]));
    const ta = runVariant([a], params, opts(13), HONEST_VARIANT).trades[0];
    const tb = runVariant([b], params, opts(13), HONEST_VARIANT).trades[0];
    expect(ta).toMatchObject({ exitReason: "death", exitT: T0 + 11 * DAY, exitPrice: 0.02 });
    // The decision is identical. (Costs are not: they use the TVL proxy anchored at the end of the data, see METHODOLOGY.)
    const decision = (x: typeof ta) => [x.entryT, x.entryPrice, x.exitT, x.exitPrice, x.exitReason, x.poolDied];
    expect(decision(ta)).toEqual(decision(tb));
    // Same death state at t for both, from timelines built on all their data.
    for (let d = 0; d <= 11; d++) {
      const t = T0 + d * DAY;
      // (toT, when the spell ends, is the future and may differ.)
      const st = (p: PoolWithHistory) => {
        const s = deadSpellAt(poolDeathTimeline(p, { asOf: T0 + 13 * DAY, config: CFG }), t);
        return s && [s.fromT, s.cause, s.price];
      };
      expect(st(a)).toEqual(st(b));
    }
    // Hindsight timing (bt3) treats them differently: A never died, so it is not force-sold on day 11.
    const ha = runVariant([a], params, { ...opts(13), deathExitTiming: "hindsight" }, HONEST_VARIANT).trades[0];
    const hb = runVariant([b], params, { ...opts(13), deathExitTiming: "hindsight" }, HONEST_VARIANT).trades[0];
    expect(ha.exitReason).not.toBe("death");
    expect(hb.exitReason).toBe("death");
    // The survival filter's p7d at entry is the same too.
    const { pools, endT } = generateSyntheticPools({ n: 60, seed: 5, days: 120 });
    const obs = maskObservations(buildTrainingSet(pools, 3, { asOf: endT, deathConfig: CFG, labels: "pointInTime" }), POINT_IN_TIME_MASK);
    const model = trainSurvivalModel(obs, { trainedUntil: T0 });
    const pa = predictDeath(model, computeFeatures(a, T0 + DAY)).p7d;
    expect(predictDeath(model, computeFeatures(b, T0 + DAY)).p7d).toBe(pa);
    const fa = runVariant([a], { ...params, maxP7d: 1 }, { ...opts(13), model, startT: T0 }, HONEST_VARIANT).trades[0];
    const fb = runVariant([b], { ...params, maxP7d: 1 }, { ...opts(13), model, startT: T0 }, HONEST_VARIANT).trades[0];
    expect(fa.p7d).toBe(fb.p7d);
  });
});
