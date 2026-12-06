// Form validation shared by the client pages. Values arrive as strings so an empty or invalid entry is
// reported to the user, never silently replaced by a default or clamped.

export const MAX_USD_INPUT = 1e9;

export type LpFieldErrors = { position?: string; days?: string; recovery?: string };

const num = (s: string): number => (s.trim() === "" ? NaN : Number(s));

export function validateLpInputs(position: string, days: string, recovery: string): { errs: LpFieldErrors; ok: boolean } {
  const errs: LpFieldErrors = {};
  const p = num(position);
  const d = num(days);
  const r = num(recovery);
  if (!Number.isFinite(p) || p <= 0) errs.position = "Position must be a number greater than 0.";
  else if (p > MAX_USD_INPUT) errs.position = "Position must be at most $1,000,000,000.";
  if (!Number.isInteger(d) || d < 1 || d > 365) errs.days = "Horizon must be a whole number of days from 1 to 365.";
  if (!Number.isFinite(r) || r < 0 || r > 1) errs.recovery = "Recovery must be between 0 and 1.";
  return { errs, ok: Object.keys(errs).length === 0 };
}

/** Autopsy look-back window: whole days 1..30. */
export function autopsyDaysError(days: string): string | null {
  const d = num(days);
  return Number.isInteger(d) && d >= 1 && d <= 30 ? null : "Days must be a whole number from 1 to 30.";
}

export type HedgeFieldErrors = { notional?: string; days?: string };

/** Hedge inputs: notional finite and > 0 (<= MAX_USD_INPUT), days a whole number >= 1 (<= 365). */
export function validateHedgeInputs(notional: string, days: string): { errs: HedgeFieldErrors; ok: boolean } {
  const errs: HedgeFieldErrors = {};
  const n = num(notional);
  const d = num(days);
  if (!Number.isFinite(n) || n <= 0) errs.notional = "Notional must be a number greater than 0.";
  else if (n > MAX_USD_INPUT) errs.notional = "Notional must be at most $1,000,000,000.";
  if (!Number.isInteger(d) || d < 1 || d > 365) errs.days = "Days must be a whole number from 1 to 365.";
  return { errs, ok: Object.keys(errs).length === 0 };
}
