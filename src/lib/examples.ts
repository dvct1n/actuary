// One-click examples for a first visit (judges included). Addresses are public Solana pools / a public wallet. The state
// labels describe the pool as of 2026-12-08; the app recomputes everything live, so a verdict can change over time.

export type ExampleTone = "danger" | "warning" | "success" | "neutral";

export interface Example {
  label: string;
  /** One line on what the example shows. */
  note: string;
  address: string;
  tone: ExampleTone;
}

/** Risk Card examples, one per verdict path. Same size and bankroll for all, so repeat visits share the server/CDN cache. */
export const RISK_EXAMPLES: Example[] = [
  { label: "Dead pool", note: "LILPEPE/SOL: $182M peak daily volume, silent for over a year", address: "HH3Mk1NLwgB54c8CpuU5VZhyLjVGU5pq9n2UVyi3BBcx", tone: "danger" },
  { label: "Crashed, still trading", note: "ZEREBRO/SOL: down more than 95% from its peak", address: "3sjNoCnkkhWPVXYGDtem8rCciHSGc9jSFZuUAzKbvRVp", tone: "warning" },
  { label: "Healthy pool", note: "JUP/SOL on Meteora: deep and active", address: "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg", tone: "success" },
];
export const EXAMPLE_SIZE_USD = 500;
export const EXAMPLE_BANKROLL_USD = 10_000;

export function riskExampleHref(e: Example): string {
  return `/risk?pool=${e.address}&sizeUsd=${EXAMPLE_SIZE_USD}&bankrollUsd=${EXAMPLE_BANKROLL_USD}`;
}

export const LP_EXAMPLES: Example[] = [
  { label: "Healthy pool", note: "JUP/SOL on Meteora", address: "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg", tone: "success" },
  { label: "Crashed pool", note: "ZEREBRO/SOL on Raydium", address: "3sjNoCnkkhWPVXYGDtem8rCciHSGc9jSFZuUAzKbvRVp", tone: "warning" },
];

export const AUTOPSY_EXAMPLES: Example[] = [
  { label: "Active trader", note: "A public Solana wallet with dozens of swaps in the last 30 days", address: "F7p3dFrjRTbtRp8FRF6qHLomXbKRBzpvBLjtQcfcgmNe", tone: "neutral" },
];
