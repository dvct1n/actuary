// #1 / #7 / #8: dead and silent pools, both-major pools and the verdict reasons of the risk card.
import { describe, expect, it } from "vitest";
import { DAY, computeFeatures } from "@/lib/core";
import type { Candle, PoolRecord } from "@/lib/types";
import { getModel } from "../dataset";
import type { JupiterCost } from "../jupiter-cost";
import { ACTIVE_TRADING, BOTH_MAJOR_CAVEAT, LEARNED_DEPTH_AS_FALLBACK, NO_EDGE_NOTE, TOKEN_WIDE_AS_FALLBACK, SILENT_CAUTION_DAYS, SILENT_NO_MODEL_CAVEAT, SILENT_POOL_CAVEAT, assembleRiskCard, assessVerdict, costCaveats, livePoolState, sizingSummary } from "../riskcard";
import { LEARNED_DEPTH_CALIBRATION, SIZING_TABLE, sizingBucket } from "@/lib/core";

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
    expect(v.reasons).toEqual(["CAUTION: size $100 above the empirical Kelly cap of $38"]);
    expect(assessVerdict({ p7d: 0.02, priceImpactPct: 0.01, sizeUsd: 25, maxSizeUsd: 38.4 })).toEqual({ verdict: "ok", reasons: [] });
  });
  it("no positive edge (empirical Kelly 0) is a note, not a verdict change", () => {
    const v = assessVerdict({ p7d: 0.02, priceImpactPct: 0.01, sizeUsd: 25, maxSizeUsd: 0, binding: "kelly", noEdge: true });
    expect(v).toEqual({ verdict: "ok", reasons: [] });
    // The impact cap binding keeps its own wording.
    expect(assessVerdict({ p7d: 0.02, priceImpactPct: 0.01, sizeUsd: 100, maxSizeUsd: 40, binding: "impact", noEdge: false }).reasons).toEqual([
      "CAUTION: size $100 above the 2% price-impact cap of $40",
    ]);
  });
  it("dead pool -> BLOCK with an explicit reason even when the model says 1.7%", () => {
    const poolState = livePoolState(pool(bars(90, (i) => (i < 20 ? 1 : 50_000))), NOW, 100);
    const v = assessVerdict({ p7d: 0.017, priceImpactPct: 0.02, sizeUsd: 100, maxSizeUsd: 500, poolState });
    expect(v.verdict).toBe("block");
    expect(v.reasons[0]).toMatch(/^BLOCK: pool already dead\/inactive by the app's own rule \(inactive: no day with >= \$100 volume for 20 days \(dead since \d{4}-\d{2}-\d{2}\)\)/);
  });
  it("one full silent day is already CAUTION, quoting the model's P(death 30d); a pool that traded yesterday stays OK (interrogate-2 #2)", () => {
    expect(SILENT_CAUTION_DAYS).toBe(1);
    for (const days of [1, 2]) {
      const s = livePoolState(pool(bars(60, (i) => (i < days ? 0 : 50_000))), NOW, 100);
      expect(s).toMatchObject({ status: "silent", daysSilent: days });
      const v = assessVerdict({ p7d: 0.02, p30d: 0.6, priceImpactPct: 0.01, poolState: s });
      expect(v.verdict).toBe("caution");
      expect(v.reasons[0]).toMatch(/^CAUTION: pool silent, no day with >= \$100 volume for \d days? .*; P\(death 30d\) 60\.0% \(silence counts toward the 14-day inactivity rule\)$/);
      expect(v.reasons[0]).not.toMatch(/under-predicts/);
    }
    const active = livePoolState(pool(bars(60, () => 50_000)), NOW, 100);
    expect(active).toMatchObject({ status: "active", daysSilent: 0 });
    expect(assessVerdict({ p7d: 0.02, priceImpactPct: 0.01, poolState: active })).toEqual({ verdict: "ok", reasons: [] });
    // Dust on the last closed day only: silent 1 day.
    const dust = livePoolState(pool(bars(60, (i) => (i === 0 ? 50 : 50_000))), NOW, 100);
    expect(dust.daysSilent).toBe(1);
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
  it("a silent pool carries the point-in-time caveat", () => {
    const r = assembleRiskCard({ ...base, rec: pool(bars(90, (i) => (i < 5 ? 0 : 50_000))), sizeUsd: 25 });
    expect(r.card.verdict).not.toBe("ok");
    expect(r.caveats).toContain(SILENT_POOL_CAVEAT);
  });
  it("live features match training: computed on the full history, daysSilent equals the dead/silent check's", () => {
    // Peak 10 at 300 days ago (outside the 100-day window), price 2 since; silent for the last 3 days.
    const hist = bars(400, (i) => (i < 3 ? 0 : 50_000), (i) => (i === 300 ? 10 : 2));
    const r = assembleRiskCard({ ...base, rec: pool(hist.slice(-99)), historyCandles: hist, sizeUsd: 25 });
    expect(r.card.features.daysSilent).toBe(3);
    expect(r.card.features.daysSilent).toBe(r.card.poolState.daysSilent);
    expect(r.card.features.drawdownFromPeak).toBeCloseTo(0.8, 12);
    expect(r.card.features.daysSincePeak).toBe(300);
    expect(r.card.features).toEqual(computeFeatures({ ...pool(hist.slice(-99)), candles: hist }, NOW));
  });
  it("the dead check sees history older than the feature window", () => {
    const hist = bars(400, (i) => (i < 200 ? 1 : 50_000));
    const r = assembleRiskCard({ ...base, rec: pool(hist.slice(-99)), historyCandles: hist, sizeUsd: 25 });
    expect(r.card.poolState).toMatchObject({ status: "dead", cause: "inactive" });
  });
  it("both-major silent pool: neutral inactivity reason and caveat, no mention of the model (interrogate-2 #5)", () => {
    const r = assembleRiskCard({ ...base, target: { address: SOL, symbol: "SOL" }, rec: pool(bars(60, (i) => (i < 2 ? 0 : 5e6)), SOL, USDC, 1e8), sizeUsd: 25 });
    expect(r.card.death).toBeNull();
    expect(r.card.verdict).toBe("caution");
    expect(r.caveats).toContain(SILENT_NO_MODEL_CAVEAT);
    expect(r.caveats).not.toContain(SILENT_POOL_CAVEAT);
    // No claim about the death model (the cost caveats name the cost model, which does apply to both-major pools).
    const cost = new Set(costCaveats(r.card));
    for (const t of [...r.caveats.filter((c) => c !== BOTH_MAJOR_CAVEAT && !cost.has(c)), ...r.card.verdictReasons]) expect(t).not.toMatch(/model/i);
  });
  it("crash-dead but actively trading -> CAUTION with the crash date; same pool not trading -> BLOCK (interrogate-2 #1)", () => {
    // Peak 1.0 until 300 days ago, then 0.01 (a 99% crash, never back above 10%), still trading $50k a day.
    const hist = bars(700, () => 50_000, (i) => (i < 300 ? 0.01 : 1));
    const trading = { ...pool(hist.slice(-99)), volume24hUsd: 228_000 };
    const r = assembleRiskCard({ ...base, rec: trading, historyCandles: hist, coverage: { fromT: hist[0].t - DAY, complete: true }, sizeUsd: 25 });
    expect(r.card.poolState).toMatchObject({ status: "crashed", cause: "crash", historyComplete: true, windowDays: 700 });
    expect(r.card.verdict).toBe("caution");
    expect(r.card.verdictReasons[0]).toMatch(
      /^CAUTION: crashed >95% from its all-time peak on \d{4}-\d{2}-\d{2} and never recovered above 10%; still trading, so not blocked/,
    );
    // Not treated as dead for sizing: the bucket's empirical Kelly applies (0 when the bucket has no replicated edge).
    expect(r.card.sizing?.status).not.toBe("dead");
    expect(r.card.maxSizeUsd).toBeCloseTo(Math.min((r.card.sizing?.fraction ?? 0) * r.bankrollUsd, r.kelly.impactCapUsd), 9);
    // Low 24h volume: not "actively trading" -> BLOCK.
    const quiet = assembleRiskCard({ ...base, rec: { ...trading, volume24hUsd: 5_000 }, historyCandles: hist, sizeUsd: 25 });
    expect(quiet.card.poolState).toMatchObject({ status: "dead", cause: "crash" });
    expect(quiet.card.verdict).toBe("block");
    // Only 4 of the last 7 days with >= $100: -> BLOCK.
    const sparse = bars(700, (i) => (i < 7 && i % 2 === 1 ? 0 : 50_000), (i) => (i < 300 ? 0.01 : 1));
    const s = assembleRiskCard({ ...base, rec: { ...trading }, historyCandles: sparse, sizeUsd: 25 });
    expect(s.card.poolState.activity?.activeDaysLast7).toBe(ACTIVE_TRADING.minActiveDays - 1);
    expect(s.card.verdict).toBe("block");
  });
  it("only the last ~182 days (old behaviour) would miss the crash; the full history catches it", () => {
    const hist = bars(700, () => 50_000, (i) => (i < 300 ? 0.01 : i < 400 ? 1 : 30));
    const recent = hist.slice(-182);
    expect(livePoolState({ ...pool(recent), volume24hUsd: 0 }, NOW, 182).status).not.toBe("dead");
    expect(livePoolState({ ...pool(hist), volume24hUsd: 0 }, NOW, 700)).toMatchObject({ status: "dead", cause: "crash" });
  });
  it("both-major pool (#7): death n/a (null), verdict from cost and size only, caveat", () => {
    const r = assembleRiskCard({ ...base, target: { address: SOL, symbol: "SOL" }, rec: pool(bars(60, () => 5e6), SOL, USDC, 1e8), sizeUsd: 25 });
    expect(r.card.death).toBeNull();
    expect(r.card.verdict).toBe("ok");
    expect(r.caveats).toContain(BOTH_MAJOR_CAVEAT);
    // No sizing table for majors: no Kelly cap, only the impact cap.
    expect(r.card.sizing?.status).toBe("not-applicable");
    expect(r.kelly.kellyUsd).toBeNull();
    expect(r.card.maxSizeUsd).toBe(r.kelly.impactCapUsd);
    expect(r.kelly.binding).toBe("impact");
  });
  it("a live long-tail pool is sized from its empirical bucket; no replicated edge -> $0 and the no-edge CAUTION", () => {
    const r = assembleRiskCard({ ...base, rec: pool(bars(60, () => 50_000)), sizeUsd: 25 });
    const sz = r.card.sizing!;
    expect(sz.method).toBe("empirical-kelly");
    expect(sz.bucket).toBe(sizingBucket({ ageDays: r.card.features.ageDays, volume24hUsd: Math.expm1(r.card.features.logVolume24hUsd), p7d: r.card.death!.p7d }));
    const row = SIZING_TABLE.buckets[sz.bucket!];
    expect(sz.fraction).toBe(row.fraction);
    expect(sz.before?.n).toBe(row.train.n);
    expect(sz.after?.n).toBe(row.test.n);
    expect(r.card.maxSizeUsd).toBeCloseTo(Math.min(row.fraction * r.bankrollUsd, r.kelly.impactCapUsd), 9);
    if (row.fraction === 0) {
      expect(sz.text).toMatch(/^No positive edge found historically for pools like this .*Any size is speculation\.$/);
      expect(r.card.verdictReasons.join(" ")).not.toMatch(/no positive edge/);
      expect(r.caveats).toContain(NO_EDGE_NOTE);
    } else expect(sz.text).toMatch(/^Empirical half-Kelly/);
  });
  it("sizingSummary wording per status", () => {
    expect(sizingSummary({ status: "dead" })).toMatchObject({ fraction: 0, bucket: null });
    expect(sizingSummary({ status: "not-applicable" })).toMatchObject({ fraction: null, status: "not-applicable" });
    for (const k of Object.keys(SIZING_TABLE.buckets)) {
      const b = SIZING_TABLE.buckets[k];
      // fraction > 0 only for replicated buckets.
      expect(b.fraction > 0).toBe(b.status === "replicated");
    }
  });

  // Jupiter-primary cost: the verdict and the impact cap use the live quote; the model estimate and band ride along.
  const jup = (o: Partial<JupiterCost> = {}): JupiterCost => ({
    inputMint: SOL,
    inputSymbol: "SOL",
    inputUsd: 200,
    sizeUsd: 25,
    quote: { inputMint: SOL, outputMint: TOK, inAmount: "125000000", outAmount: "999", priceImpactPct: "0.001", slippageBps: 50 },
    priceImpactPct: 0.01,
    jupiterFieldImpactPct: 0.1,
    impactMethod: "vs-1usd-quote",
    slippagePct: 0.3,
    routeLabels: ["Raydium"],
    impactCapUsd: 12_345,
    impactCapMethod: "jupiter-search",
    impactCapQuotedImpactPct: 1.9,
    quotes: 5,
    latencyMs: 400,
    ...o,
  });
  const healthy = () => pool(bars(90, () => 50_000));
  it("uses the Jupiter quote for the verdict and the impact cap when present", () => {
    const r = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 25, jupiter: jup() });
    expect(r.card.costSource).toBe("jupiter");
    expect(r.card.priceImpactPct).toBe(0.01);
    expect(r.card.slippagePct).toBe(0.3);
    expect(r.kelly.impactCapUsd).toBe(12_345);
    expect(r.card.jupiter?.withinModelBand).toBe(true);
    expect(r.jupiterQuote?.outAmount).toBe("999");
    expect(r.card.modelCost?.family).toBe("cpmm");
    expect(r.caveats.some((c) => /live Jupiter quotes/.test(c))).toBe(true);
    const big = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 25, jupiter: jup({ priceImpactPct: 6, slippagePct: 6.3 }) });
    expect(big.card.verdict).toBe("block");
    expect(big.card.verdictReasons.join(" ")).toMatch(/price impact 6\.00% \(Jupiter quote\) > 5%/);
    expect(big.card.jupiter?.withinModelBand).toBe(false);
    expect(big.caveats.some((c) => /On-chain depth differs from the TVL-based estimate/.test(c))).toBe(true);
  });
  it("a high fee shows up as all-in cost: CAUTION above 2%, BLOCK above 5%, even with no impact", () => {
    const c = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 25, jupiter: jup({ priceImpactPct: 0, slippagePct: 3.4 }) });
    expect(c.card.verdict).toBe("caution");
    expect(c.card.verdictReasons.join(" ")).toMatch(/all-in cost 3\.40% \(Jupiter quote\)/);
    const b = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 25, jupiter: jup({ priceImpactPct: 0, slippagePct: 7 }) });
    expect(b.card.verdict).toBe("block");
  });
  it("falls back to the calibrated model without Jupiter, and says so", () => {
    const r = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 25, jupiter: null });
    expect(r.card.costSource).toBe("model");
    expect(r.card.jupiter).toBeNull();
    expect(r.jupiterQuote).toBeNull();
    expect(r.card.priceImpactPct).toBeCloseTo(r.card.modelCost!.priceImpactPct, 12);
    expect(r.kelly.impactCapUsd).toBeCloseTo(r.card.modelCost!.impactCapUsd, 6);
    expect(r.caveats.some((c) => /No live Jupiter quote/.test(c))).toBe(true);
  });

  // Token-wide model: the card's pool plus the token's other pools (CoinGecko list).
  const others = [
    { address: "Orca1111111111111111111111111111111111111111", dex: "orca", reserveUsd: 3_000_000, volume24hUsd: 2e6, baseMint: TOK, quoteMint: SOL },
    { address: "Dlmm1111111111111111111111111111111111111111", dex: "meteora", reserveUsd: 800_000, volume24hUsd: 1e6, baseMint: TOK, quoteMint: USDC },
    { address: "Dust1111111111111111111111111111111111111111", dex: "raydium", reserveUsd: 200, volume24hUsd: 0, baseMint: TOK, quoteMint: SOL },
  ];
  it("token-wide estimate: all pools, reference only; the single-pool model is the fallback and drives the divergence flag", () => {
    // A gate no token reaches: the learned depth is shown but the token-wide model is the fallback (as for a long-tail token).
    const noLearned = { ...LEARNED_DEPTH_CALIBRATION, gate: { minTotalReserveUsd: 1e15 } };
    const single = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 50_000, jupiter: null });
    const r = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 50_000, jupiter: null, tokenPools: others, learnedCalibration: noLearned });
    expect(r.card.learnedCost?.applies).toBe(false);
    const t = r.card.tokenCost!;
    expect(t.venues).toBe(3); // the card's own pool is added; the dust pool is dropped
    expect(t.droppedVenues).toBe(1);
    expect(TOKEN_WIDE_AS_FALLBACK).toBe(false);
    expect(r.card.modelBasis).toBe("single-pool");
    expect(r.card.priceImpactPct).toBeCloseTo(single.card.priceImpactPct, 12);
    expect(t.priceImpactPct).toBeLessThan(single.card.priceImpactPct);
    expect(r.kelly.impactCapUsd).toBeCloseTo(single.kelly.impactCapUsd, 6);
    expect(t.impactCapUsd).toBeGreaterThan(single.kelly.impactCapUsd);
    expect(t.impactBandPct[0]).toBeLessThanOrEqual(t.priceImpactPct);
    expect(r.caveats.some((c) => /For reference only/.test(c) && /token-wide estimate over all 3 pools/.test(c))).toBe(true);
    expect(single.card.modelBasis).toBe("single-pool");
    // With Jupiter: the verdict uses Jupiter; withinTokenBand is reported, the flag uses the single-pool band.
    const inside = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 50_000, tokenPools: others, learnedCalibration: noLearned, jupiter: jup({ priceImpactPct: t.priceImpactPct }) });
    expect(inside.card.priceImpactPct).toBe(t.priceImpactPct);
    expect(inside.card.jupiter?.withinTokenBand).toBe(true);
    expect(inside.caveats.some((c) => /On-chain depth differs/.test(c))).toBe(!inside.card.jupiter?.withinModelBand);
    const off = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 50_000, tokenPools: others, learnedCalibration: noLearned, jupiter: jup({ priceImpactPct: 40 }) });
    expect(off.card.jupiter?.withinTokenBand).toBe(false);
    expect(off.caveats.some((c) => /over all 3 pools/.test(c) && /On-chain depth differs/.test(c))).toBe(false);
    expect(off.caveats.some((c) => /differs from the TVL-based estimate/.test(c))).toBe(!off.card.jupiter?.withinModelBand);
    // A pool list with only the card's pool: one venue, same impact as the single-pool family curve.
    const alone = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 50_000, jupiter: null, tokenPools: [] });
    expect(alone.card.tokenCost?.venues).toBe(1);
  });

  it("learned depth: reference only even for a liquid token (lost on clean held-out tokens); the single-pool model is the fallback", () => {
    const r = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 50_000, jupiter: null, tokenPools: others });
    const l = r.card.learnedCost!;
    expect(l.venues).toBe(3);
    expect(LEARNED_DEPTH_AS_FALLBACK).toBe(false);
    expect(l.applies).toBe(false); // $5.8M of venues clears the $1M gate, but v3 is off as a fallback
    expect(r.card.modelBasis).toBe("single-pool");
    expect(r.card.priceImpactPct).toBeCloseTo(r.card.modelCost!.priceImpactPct, 12);
    expect(l.impactBandPct[0]).toBeLessThanOrEqual(l.priceImpactPct);
    expect(l.impactBandPct[1]).toBeGreaterThanOrEqual(l.priceImpactPct);
    expect(l.slippagePct).toBeGreaterThanOrEqual(l.priceImpactPct);
    expect(r.caveats.some((c) => /learned-depth estimate/.test(c) && /reference only/.test(c))).toBe(true);
    // With Jupiter: the verdict uses Jupiter; withinLearnedBand is still reported for reference.
    const inside = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 50_000, tokenPools: others, jupiter: jup({ priceImpactPct: l.priceImpactPct }) });
    expect(inside.card.costSource).toBe("jupiter");
    expect(inside.card.jupiter?.withinLearnedBand).toBe(true);
    expect(inside.caveats.some((c) => /On-chain depth differs/.test(c))).toBe(!inside.card.jupiter?.withinModelBand);
    const off = assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 50_000, tokenPools: others, jupiter: jup({ priceImpactPct: 90 }) });
    expect(off.card.jupiter?.withinLearnedBand).toBe(false);
    // The flag follows the fallback model (single-pool), not the reference-only learned depth.
    expect(off.caveats.some((c) => /differs from the learned-depth estimate/.test(c))).toBe(false);
    expect(off.caveats.some((c) => /differs from the TVL-based estimate/.test(c))).toBe(!off.card.jupiter?.withinModelBand);
    // A long-tail token (venues below the gate): the learned depth is reference only, the single-pool model is the fallback.
    const small = [{ ...others[0], reserveUsd: 200_000 }];
    const t = assembleRiskCard({ ...base, rec: { ...healthy(), reserveUsd: 300_000 }, sizeUsd: 5_000, jupiter: null, tokenPools: small });
    expect(t.card.learnedCost?.applies).toBe(false);
    expect(t.card.modelBasis).toBe("single-pool");
    // Without the pool list there is no learned-depth estimate.
    expect(assembleRiskCard({ ...base, rec: healthy(), sizeUsd: 50_000, jupiter: null }).card.learnedCost).toBeNull();
  });
});
