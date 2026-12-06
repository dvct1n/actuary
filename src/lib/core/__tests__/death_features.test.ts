import { describe, expect, it } from "vitest";
import type { Candle, PoolRecord } from "../../types";
import { detectDeath, poolDeath } from "../death";
import { computeFeatures, SECURITY_DEFAULTS } from "../features";
import { DAY, toDailyBars, type PoolWithHistory } from "../util";

const T0 = 1_700_006_400; // day aligned
const series = (closes: number[], vol = 1000): Candle[] =>
  closes.map((c, i) => ({ t: T0 + i * DAY, o: c, h: c, l: c, c, v: vol }));

describe("death detection", () => {
  it(">95% crash with no recovery above 10% of peak -> dead at the crash day", () => {
    const r = detectDeath(series([10, 50, 100, 40, 4, 3, 5, 9]));
    expect(r.died).toBe(true);
    expect(r.deathT).toBe(T0 + 4 * DAY); // close 4 <= 5% of 100
    expect(r.durationDays).toBe(4);
    expect(r.censored).toBe(false);
    expect(r.cause).toBe("crash");
    expect(r.deathPrice).toBe(4);
  });

  it("recovery above 10% of peak means not dead (censored)", () => {
    const r = detectDeath(series([100, 4, 3, 20, 30]));
    expect(r.died).toBe(false);
    expect(r.censored).toBe(true);
    expect(r.durationDays).toBe(4);
  });

  it("a later, sustained crash still counts after a recovery", () => {
    const r = detectDeath(series([100, 4, 20, 2, 1]));
    expect(r.died).toBe(true);
    expect(r.deathT).toBe(T0 + 3 * DAY);
  });

  it("thresholds are configurable", () => {
    expect(detectDeath(series([100, 15, 14]), { config: { crashFrac: 0.2, recoveryFrac: 0.3 } }).died).toBe(true);
    expect(detectDeath(series([100, 15, 14])).died).toBe(false);
  });

  it("liquidity rule: reserve below $1,000 with no recovery", () => {
    const reserves = [0, 1, 2, 3, 4].map((i) => ({ t: T0 + i * DAY, reserveUsd: [50_000, 900, 5_000, 800, 700][i] }));
    const r = detectDeath(series([1, 1, 1, 1, 1]), { reserves });
    expect(r.died).toBe(true);
    expect(r.cause).toBe("liquidity");
    expect(r.deathT).toBe(T0 + 3 * DAY); // day 1 recovered to 5,000; day 3 did not
  });

  it("inactivity rule only with asOf", () => {
    const c = series([1, 1.1, 1.2]);
    expect(detectDeath(c).died).toBe(false);
    const r = detectDeath(c, { asOf: T0 + 30 * DAY });
    expect(r.died).toBe(true);
    expect(r.cause).toBe("inactive");
    expect(r.deathT).toBe(T0 + 3 * DAY);
    const alive = detectDeath(c, { asOf: T0 + 10 * DAY });
    expect(alive.died).toBe(false);
    expect(alive.durationDays).toBe(10);
  });

  it("intraday candles are resampled to daily closes", () => {
    const hourly: Candle[] = [];
    for (let h = 0; h < 72; h++) {
      const c = h < 30 ? 100 : 2;
      hourly.push({ t: T0 + h * 3600, o: c, h: c, l: c, c, v: 10 });
    }
    const bars = toDailyBars(hourly);
    expect(bars.length).toBe(3);
    expect(bars[0].c).toBe(100);
    expect(bars[0].v).toBe(240);
    const r = detectDeath(hourly);
    expect(r.died).toBe(true);
    expect(r.deathT).toBe(bars[1].t);
  });
});

function mkPool(candles: Candle[], extra: Partial<PoolWithHistory> = {}): PoolWithHistory {
  return {
    address: "P1",
    name: "TEST / SOL",
    dex: "raydium",
    baseToken: { address: "b", symbol: "B" },
    quoteToken: { address: "q", symbol: "SOL" },
    createdAt: T0,
    reserveUsd: 100_000,
    volume24hUsd: 0,
    candles,
    ...extra,
  };
}

describe("features", () => {
  it("hand-computed features", () => {
    // closes day0..day8: 1,2,4,4,2,2,4,8,8 ; observe at day 8
    const closes = [1, 2, 4, 4, 2, 2, 4, 8, 8];
    const pool = mkPool(series(closes, 500), {
      security: { top10HolderPct: 30, mintAuthorityRenounced: true, freezeAuthorityRenounced: false },
    });
    const t = T0 + 8 * DAY;
    const f = computeFeatures(pool, t);
    expect(f.ageDays).toBe(8);
    // ret7d = ln(close_8 / close_1) = ln(8/2)
    expect(f.ret7d).toBeCloseTo(Math.log(4), 12);
    // window [t-7d, t] = days 1..8 -> returns ln2, 0, -ln2, 0, ln2, ln2, 0
    const L = Math.log(2);
    const rets = [L, 0, -L, 0, L, L, 0];
    const m = rets.reduce((a, b) => a + b) / 7;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / 6);
    expect(f.vol7d).toBeCloseTo(sd, 12);
    // at the last candle the liquidity proxy equals the snapshot reserve
    expect(f.logLiquidityUsd).toBeCloseTo(Math.log1p(100_000), 12);
    expect(f.logVolume24hUsd).toBeCloseTo(Math.log1p(500), 12);
    expect(f.volToLiq).toBeCloseTo(0.005, 12);
    expect(f.top10HolderPct).toBe(30);
    expect(f.mintRenounced).toBe(1);
    expect(f.freezeRenounced).toBe(0);
    // proxy at day 4 (price 2 vs 8 now): 100,000 * sqrt(2/8) = 50,000
    expect(computeFeatures(pool, T0 + 4 * DAY).logLiquidityUsd).toBeCloseTo(Math.log1p(50_000), 10);
  });

  it("defaults when security data is missing", () => {
    const f = computeFeatures(mkPool(series([1, 1])), T0 + DAY);
    expect(f.top10HolderPct).toBe(SECURITY_DEFAULTS.top10HolderPct);
    expect(f.mintRenounced).toBe(0);
    expect(f.freezeRenounced).toBe(0);
    expect(f.ret7d).toBe(0);
    expect(f.vol7d).toBe(0);
  });

  it("no lookahead: features at t are unaffected by data after t", () => {
    const base = series([1, 1.5, 1.2, 2, 2.5, 1.8, 3, 2.2, 2.4, 2.1]);
    const reserveHistory = base.map((c, i) => ({ t: c.t, reserveUsd: 10_000 + i * 1000 }));
    const t = T0 + 6 * DAY;
    const a = computeFeatures(mkPool(base, { reserveHistory }), t);
    // Wildly change everything after t (prices, volumes, reserves, extra candles, an intraday candle later on day t+1).
    const future = base.map((c) => (c.t > t ? { ...c, c: c.c * 1000, o: 0.001, v: 1e9 } : c));
    future.push({ t: T0 + 20 * DAY, o: 1, h: 1, l: 1, c: 0.0001, v: 5 });
    future.push({ t: t + 1, o: 1, h: 1, l: 1, c: 1e6, v: 1e12 });
    const futureRes = [...reserveHistory.map((r) => (r.t > t ? { ...r, reserveUsd: 1 } : r)), { t: t + 3600, reserveUsd: 5 }];
    const b = computeFeatures(mkPool(future, { reserveHistory: futureRes, reserveUsd: 1 }), t);
    expect(b).toEqual(a);

    // Without a reserve history the sqrt-price proxy is anchored at the snapshot (reserveUsd, last close);
    // candles strictly between t and the last candle still cannot affect it.
    const p1 = mkPool(base);
    const mid = base.map((c, i) => (c.t > t && i < base.length - 1 ? { ...c, c: 999, v: 1e9 } : c));
    expect(computeFeatures(mkPool(mid), t)).toEqual(computeFeatures(p1, t));
  });

  it("poolDeath uses createdAt as start", () => {
    const pool = mkPool(series([100, 3, 2]), { createdAt: T0 - 2 * DAY });
    const r = poolDeath(pool as PoolRecord);
    expect(r.durationDays).toBe(3);
  });
});
