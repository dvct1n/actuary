import type { NextConfig } from "next";

// Raw CoinGecko series (data/snapshots/*.json[.gz]) are never deployed: without them the API serves the derived
// aggregates in data/models and data/precomputed (scripts/precompute.ts). See README, "Data policy".
const DERIVED = ["./data/models/**", "./data/precomputed/**"];

const nextConfig: NextConfig = {
  // The API routes read data/ at runtime with fs; make sure Vercel bundles it.
  outputFileTracingIncludes: {
    "/": [...DERIVED, "./data/benchmarks/jupiter-depth-2026-12-07.json"],
    "/api/survival": DERIVED,
    "/api/backtest": DERIVED,
    "/api/riskcard": DERIVED,
    "/api/actions/riskcard": DERIVED,
    "/api/og/riskcard": DERIVED,
  },
  outputFileTracingExcludes: {
    "*": ["./data/cache/**", "./data/probe/**", "./data/snapshots/*.json", "./data/snapshots/*.json.gz"],
  },
};

export default nextConfig;
