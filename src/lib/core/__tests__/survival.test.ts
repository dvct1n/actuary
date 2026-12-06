import { describe, expect, it } from "vitest";
import {
  auc,
  brier,
  buildTrainingSet,
  calibration,
  conditionalDeathProb,
  deserializeModel,
  evaluateModel,
  kaplanMeier,
  kaplanMeierStratified,
  labelAt,
  medianSurvival,
  predictDeath,
  rawCoefficients,
  serializeModel,
  survivalAt,
  trainLogistic,
  trainSurvivalModel,
  designVector,
  type SurvivalSample,
} from "../survival";
import { computeFeatures } from "../features";
import { generateSyntheticPools } from "../synthetic";
import { mulberry32, randNormal } from "../util";

const s = (durationDays: number, event: boolean): SurvivalSample => ({ durationDays, event });

describe("Kaplan-Meier", () => {
  /*
   * Tiny hand example, n = 6: 1, 2+, 3, 3, 4+, 5   (+ = censored)
   *  t=1: at risk 6, d=1: S = 5/6 = 0.833333;  GW sum = 1/(6*5) = 0.033333; Var = 0.8333^2*0.03333 = 0.023148
   *  t=2: censored (leaves risk set)            -> at risk at t=3 is 4
   *  t=3: at risk 4, d=2: S = 0.8333*(1-2/4) = 0.416667; GW sum += 2/(4*2) = 0.25 -> 0.283333
   *       Var = 0.416667^2 * 0.283333 = 0.049190
   *  t=4: censored; t=5: at risk 1, d=1: S = 0
   */
  it("tiny hand-computed example", () => {
    const km = kaplanMeier([s(1, true), s(2, false), s(3, true), s(3, true), s(4, false), s(5, true)]);
    expect(km.points.map((p) => p.t)).toEqual([0, 1, 3, 5]);
    expect(km.points[1].s).toBeCloseTo(5 / 6, 12);
    expect(km.points[1].variance).toBeCloseTo(0.0231481, 6);
    expect(km.points[2].atRisk).toBe(4);
    expect(km.points[2].events).toBe(2);
    expect(km.points[2].s).toBeCloseTo(0.4166667, 6);
    expect(km.points[2].variance).toBeCloseTo(0.0491898, 6);
    expect(km.points[3].s).toBe(0);
    expect(survivalAt(km, 0.5)).toBe(1);
    expect(survivalAt(km, 2.9)).toBeCloseTo(5 / 6, 12);
    expect(survivalAt(km, 3)).toBeCloseTo(5 / 12, 12);
    expect(medianSurvival(km)).toBe(3);
    // P(die in (1, 3] | alive at 1) = 1 - S(3)/S(1) = 0.5
    expect(conditionalDeathProb(km, 1, 2)).toBeCloseTo(0.5, 12);
  });

  /*
   * Textbook: Freireich et al. 6-MP leukemia arm (Klein & Moeschberger Table 4.1A), weeks in remission:
   * 6,6,6,6+,7,9+,10,10+,11+,13,16,17+,19+,20+,22,23,25+,32+,32+,34+,35+   (n = 21)
   *  t=6:  n=21,d=3: S = 18/21           = 0.8571  GW = 3/(21*18) = .007937          SE = .0764
   *  t=7:  n=17,d=1: S = .8571*16/17     = 0.8067  GW += 1/(17*16) -> .011613        SE = .0869
   *  t=10: n=15,d=1: S = .8067*14/15     = 0.7529  GW += 1/(15*14) -> .016375        SE = .0963
   *  t=13: n=12,d=1: S = .7529*11/12     = 0.6902  GW += 1/(12*11) -> .023951        SE = .1068
   *  t=16: n=11,d=1: S = .6902*10/11     = 0.6275  GW += 1/(11*10) -> .033042        SE = .1141
   *  t=22: n=7, d=1: S = .6275*6/7       = 0.5378  GW += 1/(7*6)   -> .056852        SE = .1282
   *  t=23: n=6, d=1: S = .5378*5/6       = 0.4482  GW += 1/(6*5)   -> .090185        SE = .1346
   */
  it("6-MP textbook dataset", () => {
    const data: [number, boolean][] = [
      [6, true], [6, true], [6, true], [6, false], [7, true], [9, false], [10, true], [10, false], [11, false],
      [13, true], [16, true], [17, false], [19, false], [20, false], [22, true], [23, true], [25, false],
      [32, false], [32, false], [34, false], [35, false],
    ];
    const km = kaplanMeier(data.map(([t, e]) => s(t, e)));
    const expected: [number, number, number, number][] = [
      [6, 21, 0.8571, 0.0764],
      [7, 17, 0.8067, 0.0869],
      [10, 15, 0.7529, 0.0963],
      [13, 12, 0.6902, 0.1068],
      [16, 11, 0.6275, 0.1141],
      [22, 7, 0.5378, 0.1282],
      [23, 6, 0.4482, 0.1346],
    ];
    expect(km.points.length).toBe(8);
    expected.forEach(([t, n, S, se], i) => {
      const p = km.points[i + 1];
      expect(p.t).toBe(t);
      expect(p.atRisk).toBe(n);
      expect(p.s).toBeCloseTo(S, 4);
      expect(Math.sqrt(p.variance)).toBeCloseTo(se, 4);
      expect(p.lower).toBeLessThanOrEqual(p.s);
      expect(p.upper).toBeGreaterThanOrEqual(p.s);
    });
    expect(km.events).toBe(9);
    expect(medianSurvival(km)).toBe(23);
    // plain 95% CI at t=6: 0.8571 +/- 1.96*0.0764
    expect(km.points[1].lower).toBeCloseTo(0.8571 - 1.959964 * 0.07636, 3);
    const ll = kaplanMeier(data.map(([t, e]) => s(t, e)), { ci: "loglog" });
    for (const p of ll.points) {
      expect(p.lower).toBeGreaterThanOrEqual(0);
      expect(p.upper).toBeLessThanOrEqual(1);
    }
  });

  it("stratified KM", () => {
    const samples = [
      { ...s(1, true), g: "a" },
      { ...s(2, true), g: "a" },
      { ...s(10, false), g: "b" },
      { ...s(5, true), g: "b" },
    ];
    const r = kaplanMeierStratified(samples, (x) => x.g);
    expect(Object.keys(r)).toEqual(["a", "b"]);
    expect(survivalAt(r.a, 2)).toBe(0);
    expect(survivalAt(r.b, 5)).toBeCloseTo(0.5, 12);
  });
});

describe("logistic regression", () => {
  it("recovers coefficient signs and magnitudes on synthetic data", () => {
    const rng = mulberry32(123);
    const X: number[][] = [];
    const y: number[] = [];
    for (let i = 0; i < 6000; i++) {
      const x = [randNormal(rng), randNormal(rng) * 3 + 10, randNormal(rng)];
      const eta = -0.5 + 2 * x[0] - 0.5 * (x[1] - 10) + 0 * x[2];
      y.push(rng() < 1 / (1 + Math.exp(-eta)) ? 1 : 0);
      X.push(x);
    }
    const m = trainLogistic(X, y, { l2: 0.01 });
    expect(m.converged).toBe(true);
    const c = rawCoefficients(m);
    expect(c[0]).toBeGreaterThan(0);
    expect(c[1]).toBeLessThan(0);
    expect(c[0]).toBeCloseTo(2, 0);
    expect(c[1]).toBeCloseTo(-0.5, 1);
    expect(Math.abs(c[2])).toBeLessThan(0.15);
  });

  it("degenerate labels give a smoothed constant", () => {
    const m = trainLogistic([[1], [2], [3]], [0, 0, 0]);
    expect(m.weights).toEqual([0]);
    expect(1 / (1 + Math.exp(-m.bias))).toBeCloseTo(0.5 / 4, 12);
  });
});

describe("evaluation metrics", () => {
  it("AUC on a hand example", () => {
    // positives 0.35, 0.8 vs negatives 0.1, 0.4: pairs won = (0.35>0.1) + (0.8>0.1) + (0.8>0.4) = 3 of 4
    expect(auc([0.1, 0.4, 0.35, 0.8], [0, 0, 1, 1])).toBeCloseTo(0.75, 12);
    expect(auc([0.5, 0.5], [0, 1])).toBeCloseTo(0.5, 12); // ties count half
    expect(Number.isNaN(auc([0.1], [1]))).toBe(true);
  });
  it("Brier and calibration", () => {
    // ((0.9-1)^2 + (0.2-0)^2)/2 = (0.01+0.04)/2 = 0.025
    expect(brier([0.9, 0.2], [1, 0])).toBeCloseTo(0.025, 12);
    const cal = calibration([0.05, 0.15, 0.12, 1], [0, 1, 0, 1], 10);
    expect(cal.map((b) => b.count)).toEqual([1, 2, 1]);
    expect(cal[1].observedRate).toBeCloseTo(0.5, 12);
    expect(cal[1].meanPred).toBeCloseTo(0.135, 12);
    expect(cal[2].lo).toBeCloseTo(0.9, 12);
  });
});

describe("survival model on synthetic pools", () => {
  const { pools, endT } = generateSyntheticPools({ n: 400, seed: 11, days: 150, withReserveHistory: true });
  const obs = buildTrainingSet(pools, 2, { asOf: endT });
  const model = trainSurvivalModel(obs);

  it("labels follow the censoring rules", () => {
    const base = { address: "x", t: 0, features: obs[0].features };
    expect(labelAt({ ...base, died: true, daysToEvent: 3 }, 7)).toBe(1);
    expect(labelAt({ ...base, died: true, daysToEvent: 10 }, 7)).toBe(0);
    expect(labelAt({ ...base, died: false, daysToEvent: 10 }, 7)).toBe(0);
    expect(labelAt({ ...base, died: false, daysToEvent: 3 }, 7)).toBeNull();
  });

  it("training set only observes live pools, with point-in-time features", () => {
    expect(obs.length).toBeGreaterThan(1000);
    for (const o of obs.slice(0, 200)) {
      expect(o.daysToEvent).toBeGreaterThan(0);
      const pool = pools.find((p) => p.address === o.address)!;
      const truncated = {
        ...pool,
        candles: pool.candles.filter((c) => c.t <= o.t),
        reserveHistory: pool.reserveHistory!.filter((r) => r.t <= o.t),
      };
      expect(computeFeatures(truncated, o.t)).toEqual(o.features);
    }
  });

  it("recovers the signs of the true hazard effects", () => {
    // design index: 1 = logLiquidity, 4 = top10/100, 5 = mintRenounced, 6 = freezeRenounced
    for (const h of ["7", "30"] as const) {
      const w = model.horizons[h].weights;
      expect(w[4]).toBeGreaterThan(0); // concentrated holders -> more deaths
      expect(w[5]).toBeLessThan(0); // renounced mint -> fewer deaths
      expect(w[6]).toBeLessThan(0); // renounced freeze -> fewer deaths
      expect(w[1]).toBeLessThan(0); // deeper liquidity -> fewer deaths
    }
  });

  it("predictions are monotone in horizon and probabilities", () => {
    for (const o of obs.slice(0, 500)) {
      const p = predictDeath(model, o.features);
      expect(p.p1d).toBeGreaterThanOrEqual(0);
      expect(p.p1d).toBeLessThanOrEqual(p.p7d);
      expect(p.p7d).toBeLessThanOrEqual(p.p30d);
      expect(p.p30d).toBeLessThanOrEqual(1);
    }
  });

  it("has out-of-sample skill on a fresh synthetic universe", () => {
    const test = generateSyntheticPools({ n: 300, seed: 99, days: 150, withReserveHistory: true });
    const ev = evaluateModel(model, buildTrainingSet(test.pools, 3, { asOf: test.endT }));
    const h30 = ev.find((e) => e.horizonDays === 30)!;
    expect(h30.auc).toBeGreaterThan(0.6);
    expect(h30.brier).toBeLessThan(h30.brierBaseline);
  });

  it("serializes with a verifiable modelVersion hash and is deterministic", () => {
    expect(model.modelVersion).toMatch(/^am-[0-9a-f]{16}$/);
    const again = trainSurvivalModel(buildTrainingSet(pools, 2, { asOf: endT }));
    expect(again.modelVersion).toBe(model.modelVersion);
    const round = deserializeModel(serializeModel(model));
    expect(predictDeath(round, obs[0].features)).toEqual(predictDeath(model, obs[0].features));
    const tampered = JSON.parse(serializeModel(model));
    tampered.horizons["7"].bias += 0.1;
    expect(() => deserializeModel(JSON.stringify(tampered))).toThrow(/hash mismatch/);
    expect(designVector(obs[0].features).length).toBe(model.designNames.length);
  });
});
