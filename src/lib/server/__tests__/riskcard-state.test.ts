// #1 / #7 / #8: dead and silent pools, both-major pools and the verdict reasons of the risk card.
import { describe, expect, it } from "vitest";
import { DAY } from "@/lib/core";
import type { Candle, PoolRecord } from "@/lib/types";
import { getModel } from "../dataset";
import { BOTH_MAJOR_CAVEAT, SILENT_CAUTION_DAYS, SILENT_POOL_CAVEAT, assembleRiskCard, assessVerdict, livePoolState } from "../riskcard";

const NOW = 1_765_000_000 - (1_765_000_000 % DAY); // midnight UTC
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOK = "3sjNoCnkkhWPVXYGDtem8rCciHSGc9jSFZuUAzKbvRVp";

/** Daily closed bars (t = bar close) for `days` days ending at NOW; vol(i) / price(i) by days-before-now i (0 = last bar). */
function bars(days: number, vol: (i: number) => number, price: (i: number) => number = () => 1): Candle[] {
  const out: Candle[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const c = price(i);
    out.push({ t: NOW - i * DAY, o: c, h: c, l: c, c, v: vol(i) });
  }
  return out;
}
const pool = (candles: Candle[], base = TOK, quote = SOL, reserveUsd = 2_000_000): PoolRecord => ({
  address: "Pool1111111111111111111111111111111111111111",
  name: "TOK / SOL",
  dex: "raydium",
  baseToken: { address: base, symbol: "TOK" },
  quoteToken: { address: quote, symbol: "SOL" },
  createdAt: candles.length ? candles[0].t - DAY : NOW - 200 * DAY,
  reserveUsd,
  volume24hUsd: 0,
  candles,
});

describe("livePoolState (app's own death rule, point in time)", () => {
  it("active pool: traded >= $100 on the last closed day", () => {
    const s = livePoolState(pool(bars(60, () => 50_000)), NOW, 100);
    expect(s).toMatchObject({ status: "active", daysSilent: 0, cause: null });
  });
  it("silent but not dead: only dust for 5 days", () => {
    const s = livePoolState(pool(bars(60, (i) => (i < 5 ? 3 : 50_000))), NOW, 100);
    expect(s.status).toBe("silent");
    expect(s.daysSilent).toBe(5);
  });
  it("dead by inactivity: dust-only for more than 14 days (like 9Sig15z… / 64n1xie…)", () => {
    const s = livePoolState(pool(bars(90, (i) => (i < 20 ? 1 : 50_000))), NOW, 100);
    expect(s).toMatchObject({ status: "dead", cause: "inactive", daysSilent: 20 });
    expect(s.sinceT).toBe(NOW - 20 * DAY + DAY);
  });
  it("dead by crash: > 95% below the peak with no recovery", () => {
    const s = livePoolState(pool(bars(60, () => 50_000, (i) => (i < 10 ? 0.01 : 1))), NOW, 100);
    expect(s).toMatchObject({ status: "dead", cause: "crash" });
  });
  it("no active day in the window and the pool is older than 14 days: dead, date unknown (on or before)", () => {
    const p = { ...pool(bars(5, () => 2)), createdAt: NOW - 400 * DAY };
    const s = livePoolState(p, NOW, 100);
    expect(s).toMatchObject({ status: "dead", cause: "inactive", lastActiveT: null, sinceOnOrBefore: true });
  });
  it("a brand-new pool without an active day yet is not called dead", () => {
    const p = { ...pool(bars(3, () => 2)), createdAt: NOW - 3 * DAY };
    expect(livePoolState(p, NOW, 100).status).toBe("silent");
  });
});

describe("assessVerdict reasons", () => {
  it("names the Kelly cap when the size is the only problem (#8)", () => {
    const v = assessVerdict({ p7d: 0.02, priceImpactPct: 0.01, sizeUsd: 100, maxSizeUsd: 38.4, binding: "kelly" });
    expect(v.verdict).toBe("caution");
    expect(v.reasons).toEqual(["CAUTION: size $100 above the illustrative Kelly cap of $38"]);
    expect(assessVerdict({ p7d: 0.02, priceImpactPct: 0.01, sizeUsd: 25, maxSizeUsd: 38.4 })).toEqual({ verdict: "ok", reasons: [] });
  });
  it("dead pool -> BLOCK with an explicit reason even when the model says 1.7%", () => {
    const poolState = livePoolState(pool(bars(90, (i) => (i < 20 ? 1 : 50_000))), NOW, 100);
    const v = assessVerdict({ p7d: 0.017, priceImpactPct: 0.02, sizeUsd: 100, maxSizeUsd: 500, poolState });
    expect(v.verdict).toBe("block");
    expect(v.reasons[0]).toMatch(/^BLOCK: pool already dead\/inactive by the app's own rule \(inactive: no day with >= \$100 volume for 20 days \(dead since \d{4}-\d{2}-\d{2}\)\)/);
  });
  it(`silent >= ${SILENT_CAUTION_DAYS} days -> at least CAUTION; 1-2 days silent alone stays OK`, () => {
    const s3 = livePoolState(pool(bars(60, (i) => (i < SILENT_CAUTION_DAYS ? 0 : 50_000))), NOW, 100);
    expect(assessVerdict({ p7d: 0.02, priceImpactPct: 0.01, poolState: s3 }).verdict).toBe("caution");
    const s1 = livePoolState(pool(bars(60, (i) => (i < 1 ? 0 : 50_000))), NOW, 100);
    expect(assessVerdict({ p7d: 0.02, priceImpactPct: 0.01, poolState: s1 }).verdict).toBe("ok");
  });
  it("null p7d (not applicable) skips the death rules only", () => {
    expect(assessVerdict({ p7d: null, priceImpactPct: 0.01 }).verdict).toBe("ok");
    expect(assessVerdict({ p7d: null, priceImpactPct: 6 }).verdict).toBe("block");
    expect(assessVerdict({ p7d: null, priceImpactPct: NaN }).verdict).toBe("block");
  });
});

describe("assembleRiskCard", async () => {
  const model = await getModel();
  const base = { target: { address: TOK, symbol: "TOK" }, via: "pool" as const, now: NOW, bankrollUsd: 10_000, model, dataVersion: "dv" };
  it("an already-dead pool is BLOCK, sized 0, with the reason surfaced in the card and caveats", () => {
    const r = assembleRiskCard({ ...base, rec: pool(bars(90, (i) => (i < 20 ? 1 : 50_000))), sizeUsd: 100 });
    expect(r.card.verdict).toBe("block");
    expect(r.card.poolState.status).toBe("dead");
    expect(r.card.verdictReasons[0]).toMatch(/already dead/);
    expect(r.card.maxSizeUsd).toBe(0);
    expect(r.caveats[0]).toMatch(/already dead by the app's own rule/);
  });
  it("a silent pool carries the under-prediction caveat", () => {
    const r = assembleRiskCard({ ...base, rec: pool(bars(90, (i) => (i < 5 ? 0 : 50_000))), sizeUsd: 25 });
    expect(r.card.verdict).not.toBe("ok");
    expect(r.caveats).toContain(SILENT_POOL_CAVEAT);
  });
  it("the dead check sees history older than the feature window", () => {
    const hist = bars(400, (i) => (i < 200 ? 1 : 50_000));
    const r = assembleRiskCard({ ...base, rec: pool(hist.slice(-99)), historyCandles: hist, sizeUsd: 25 });
    expect(r.card.poolState).toMatchObject({ status: "dead", cause: "inactive" });
  });
  it("both-major pool (#7): death n/a (null), verdict from cost and size only, caveat", () => {
    const r = assembleRiskCard({ ...base, target: { address: SOL, symbol: "SOL" }, rec: pool(bars(60, () => 5e6), SOL, USDC, 1e8), sizeUsd: 25 });
    expect(r.card.death).toBeNull();
    expect(r.card.verdict).toBe("ok");
    expect(r.caveats).toContain(BOTH_MAJOR_CAVEAT);
  });
});
