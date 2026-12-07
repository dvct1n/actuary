// Pathological-pool detector from CoinGecko fields only (no Jupiter): flags pools whose reported reserve is probably not
// tradable depth (one side nearly empty or priced far from the reserve CoinGecko reports, or a transfer-fee token).
// Thresholds were chosen on the TRAIN pools of the Jupiter benchmark (9 pathological of 147) and validated on its test
// pools (scripts/jupiter-benchmark.ts, docs/METHODOLOGY.md "Cost model vs Jupiter"). Pure.
import { dexFamilyFromCoinGecko } from "./impact";

export interface DepthCheckInput {
  reserveUsd: number;
  volume24hUsd: number;
  /** CoinGecko dex id (the turnover rule applies to full-range pools only). */
  dex?: string;
  /** Fully diluted value of the token being traded (null when unknown or when it is not the pool's base token). */
  fdvUsd?: number | null;
  /** 24h price change of the pool, %. */
  chg24?: number | null;
}

export interface DepthCheck {
  suspect: boolean;
  /** Short reasons, one per rule that fired. */
  reasons: string[];
}

/** Thresholds (see the file header). */
export const DEPTH_CHECK_RULE = {
  /** Reported reserve above this multiple of the token's fully diluted value (a pool cannot hold much more than the supply). */
  maxReserveToFdv: 1.2,
  /** 24h price change at or below this (%): a collapse that usually leaves one side of the pool empty. */
  minChange24Pct: -90,
  /**
   * Full-range pools (constant product, DAMM): 24h volume above this multiple of the reserve together with a 24h price
   * change above `pumpChange24Pct`: a pump that drained one side faster than CoinGecko's reserve caught up.
   */
  maxTurnover: 20,
  pumpChange24Pct: 100,
  /**
   * Almost the whole supply in a pool that barely trades, after a jump: reserve >= this multiple of FDV, 24h volume below
   * `minTurnover` x reserve and a 24h price change above `pumpChange24Pct`. Weakest evidence: added for 3 train pools (FluxBeam,
   * two of them on one token) whose $1 round trip lost 99%.
   */
  idleReserveToFdv: 0.9,
  minTurnover: 0.1,
} as const;

export function depthCheck(x: DepthCheckInput, rule: typeof DEPTH_CHECK_RULE = DEPTH_CHECK_RULE): DepthCheck {
  const reasons: string[] = [];
  const fdv = x.fdvUsd ?? null;
  if (fdv !== null && fdv > 0 && x.reserveUsd > rule.maxReserveToFdv * fdv)
    reasons.push(`reported reserve is ${(x.reserveUsd / fdv).toFixed(1)}x the token's fully diluted value`);
  if (x.chg24 != null && x.chg24 <= rule.minChange24Pct) reasons.push(`price fell ${Math.abs(x.chg24).toFixed(0)}% in 24h`);
  const fam = x.dex ? dexFamilyFromCoinGecko(x.dex) : null;
  const turnover = x.reserveUsd > 0 ? x.volume24hUsd / x.reserveUsd : 0;
  if ((fam === "cpmm" || fam === "damm") && turnover > rule.maxTurnover && x.chg24 != null && x.chg24 > rule.pumpChange24Pct)
    reasons.push(`24h volume is ${turnover.toFixed(0)}x the reserve after a ${x.chg24.toFixed(0)}% 24h pump`);
  if (fdv !== null && fdv > 0 && x.reserveUsd >= rule.idleReserveToFdv * fdv && x.reserveUsd <= rule.maxReserveToFdv * fdv && turnover < rule.minTurnover && x.chg24 != null && x.chg24 > rule.pumpChange24Pct)
    reasons.push(`the pool holds about the token's whole fully diluted value but traded ${(turnover * 100).toFixed(1)}% of its reserve in 24h after a ${x.chg24.toFixed(0)}% move`);
  return { suspect: reasons.length > 0, reasons };
}
