// Actuary quantitative core. Pure TypeScript, deterministic, no network.
export * from "./util";
export * from "./death";
export * from "./features";
export * from "./survival";
export * from "./cost";
export * from "./risk";
export * from "./backtest";
export * from "./receipt";
export * from "./strict-json";
/** SYNTHETIC test-only data generator, namespaced so it is never mistaken for real data. */
export * as synthetic from "./synthetic";
export * from "./impact";
export * from "./impact-calibration";
export * from "./depth-check";
export * from "./token-impact";
export * from "./token-impact-calibration";
export * from "./sizing";
export * from "./stats";
export * from "./sizing-table";
export * from "./learned-depth";
export * from "./learned-depth-calibration";
