// Risk page paper trades (client). Pure helpers so the "record exactly what was analyzed" rule is testable.

/** The form values the user typed. */
export interface RiskInputs {
  input: string;
  size: string;
  unit: "SOL" | "USD";
  bankroll: string;
}

/** What the last Analyze actually evaluated: the form values plus the sizes derived from them. */
export interface AnalyzedInputs extends RiskInputs {
  /** Size sent to Jupiter for the quote, in SOL. */
  sizeSol: number;
  /** Size sent to /api/riskcard (cents). */
  sizeUsd: number;
}

export interface PaperTrade {
  at: string;
  mint: string;
  solIn: number;
  /** USD size the verdict was computed for (absent on trades stored before it was recorded). */
  usdIn?: number;
  outAmount: string;
  verdict: string;
  override: boolean;
}

/** true when any form field differs from what was analyzed: the card, quote and verdict no longer describe the form. */
export function inputsChanged(analyzed: RiskInputs | null, now: RiskInputs): boolean {
  if (!analyzed) return true;
  return (
    analyzed.input.trim() !== now.input.trim() ||
    analyzed.size.trim() !== now.size.trim() ||
    analyzed.unit !== now.unit ||
    analyzed.bankroll.trim() !== now.bankroll.trim()
  );
}

/** Paper trade for the analyzed size and quote, never the live form value. */
export function paperTradeFrom(
  a: AnalyzedInputs,
  card: { mint: string; verdict: string },
  quoteOutAmount: string | null,
  override: boolean,
  at = new Date(),
): PaperTrade {
  return {
    at: at.toISOString(),
    mint: card.mint,
    solIn: Math.round(a.sizeSol * 1e4) / 1e4,
    usdIn: a.sizeUsd,
    outAmount: quoteOutAmount ?? "n/a",
    verdict: card.verdict,
    override,
  };
}
