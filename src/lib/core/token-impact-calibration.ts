// PLACEHOLDER until scripts/jupiter-token-benchmark.ts --write-calibration=1 runs.
import type { TokenImpactCalibration } from "./token-impact";

export const TOKEN_IMPACT_CALIBRATION: TokenImpactCalibration = {
  version: "placeholder",
  fittedOn: "2026-12-07",
  depthMultiplier: 1,
  majorHopPct: 0.01,
  otherHopPct: 0.25,
  minReserveUsd: 1000,
  otherQuote: "base-only",
  epsPct: 0.02,
  bandLevel: 0.9,
  band: { impact: [-1, 1], n: 0 },
  trainTokens: 0,
  calTokens: 0,
};
