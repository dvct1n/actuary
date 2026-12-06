// SYNTHETIC DATA - FOR TESTS ONLY. Never use these pools for demo results or receipts.
// Seeded generator of fake pools with a known death mechanism, so tests can check that the
// models recover known structure (signs of effects, survivorship bias, etc.).
import type { Candle, UnixSec } from "../types";
import { clamp, DAY, mulberry32, randNormal, type PoolWithHistory, type ReservePoint } from "./util";

export const SYNTHETIC_LABEL = "SYNTHETIC (test-only)";

export interface SyntheticOptions {
  n?: number;
  seed?: number;
  /** Day-aligned start of the synthetic universe. */
  startT?: UnixSec;
  /** Length of the data window in days. */
  days?: number;
  /** Intercept of the daily death hazard logit (default -4.5). */
  hazardIntercept?: number;
  /** Attach a reserveHistory consistent with the sqrt-price proxy. */
  withReserveHistory?: boolean;
}

export interface SyntheticTruth {
  address: string;
  /** Day index (from creation) of death, or null if survived the window. */
  deathDay: number | null;
  initialLiquidityUsd: number;
}

/**
 * True daily death hazard used by the generator (logit scale):
 *   a + 3.0*(top10/100) - 1.5*mint - 1.0*freeze - 0.5*(ln(liq0) - ln(10k))
 * So: concentrated holders -> riskier; renounced authorities and deeper liquidity -> safer.
 */
export const SYNTHETIC_TRUE_EFFECTS = { top10: 3.0, mint: -1.5, freeze: -1.0, logLiq: -0.5 } as const;

export function generateSyntheticPools(opts: SyntheticOptions = {}): { pools: PoolWithHistory[]; truth: SyntheticTruth[]; endT: UnixSec } {
  const n = opts.n ?? 200;
  const rng = mulberry32(opts.seed ?? 42);
  const startT = opts.startT ?? 1_700_006_400; // 2023-11-15 00:00 UTC (day aligned)
  const days = opts.days ?? 180;
  const endT = startT + days * DAY;
  const a = opts.hazardIntercept ?? -4.5;
  const pools: PoolWithHistory[] = [];
  const truth: SyntheticTruth[] = [];
  for (let i = 0; i < n; i++) {
    const address = `SYNTH${String(i).padStart(5, "0")}`;
    const createdAt = startT + Math.floor(rng() * days * 0.7) * DAY;
    const top10 = 10 + rng() * 85;
    const mint = rng() < 0.6;
    const freeze = rng() < 0.7;
    const liq0 = Math.exp(Math.log(2_000) + rng() * (Math.log(2_000_000) - Math.log(2_000)));
    const eff = SYNTHETIC_TRUE_EFFECTS;
    const logit = a + eff.top10 * (top10 / 100) + eff.mint * (mint ? 1 : 0) + eff.freeze * (freeze ? 1 : 0) + eff.logLiq * (Math.log(liq0) - Math.log(10_000));
    const hazard = 1 / (1 + Math.exp(-logit));
    const sigma = 0.08 + rng() * 0.12;
    const drift = randNormal(rng) * 0.01;
    const p0 = Math.exp(randNormal(rng) * 2) * 1e-3;
    const nDays = Math.floor((endT - createdAt) / DAY) + 1;
    const candles: Candle[] = [];
    const reserves: ReservePoint[] = [];
    let price = p0;
    let deathDay: number | null = null;
    let stopAfter = Number.POSITIVE_INFINITY;
    for (let d = 0; d < nDays; d++) {
      const t = createdAt + d * DAY;
      if (t > endT) break;
      const o = price;
      if (deathDay === null && d > 0 && rng() < hazard) {
        deathDay = d;
        price *= 0.001 + rng() * 0.019; // 98%-99.9% crash
        // Half of dead pools keep printing dust candles for a while, half stop trading soon.
        stopAfter = d + (rng() < 0.5 ? 1 + Math.floor(rng() * 5) : 1_000_000);
      } else if (deathDay === null) {
        price *= Math.exp(drift + sigma * randNormal(rng));
      } else {
        price *= Math.exp(-0.01 + 0.03 * randNormal(rng));
      }
      if (d > stopAfter) break;
      const c = price;
      const wig = Math.abs(randNormal(rng)) * 0.02;
      const reserve = liq0 * Math.sqrt(c / p0);
      const vol = deathDay === null ? reserve * (0.2 + rng() * 2.8) : reserve * rng() * 0.05;
      candles.push({ t, o, h: Math.max(o, c) * (1 + wig), l: Math.min(o, c) * (1 - wig), c, v: vol });
      reserves.push({ t, reserveUsd: reserve });
    }
    const last = candles[candles.length - 1];
    const pool: PoolWithHistory = {
      address,
      name: `${SYNTHETIC_LABEL} SYN${i} / SOL`,
      dex: "synthetic",
      baseToken: { address: `${address}-base`, symbol: `SYN${i}` },
      quoteToken: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" },
      createdAt,
      reserveUsd: liq0 * Math.sqrt(last.c / p0),
      volume24hUsd: last.v,
      feeTierPct: 0.25,
      security: {
        top10HolderPct: clamp(top10, 0, 100),
        mintAuthorityRenounced: mint,
        freezeAuthorityRenounced: freeze,
      },
      candles,
    };
    if (opts.withReserveHistory) pool.reserveHistory = reserves;
    pools.push(pool);
    truth.push({ address, deathDay, initialLiquidityUsd: liq0 });
  }
  return { pools, truth, endT };
}
