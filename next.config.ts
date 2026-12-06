import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The API routes read data/ at runtime with fs; make sure Vercel bundles it.
  outputFileTracingIncludes: {
    "/api/survival": ["./data/snapshots/**", "./data/models/**"],
    "/api/backtest": ["./data/snapshots/**", "./data/models/**"],
    "/api/riskcard": ["./data/snapshots/**", "./data/models/**"],
    "/api/actions/riskcard": ["./data/snapshots/**", "./data/models/**"],
    "/api/og/riskcard": ["./data/snapshots/**", "./data/models/**"],
  },
  outputFileTracingExcludes: {
    "*": ["./data/cache/**", "./data/probe/**"],
  },
};

export default nextConfig;
