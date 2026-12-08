import { describe, expect, it } from "vitest";
import { isCompleteCard, staleNote } from "../blink";
import type { RiskCardResponse } from "../riskcard";

const card = (reason?: string) => ({ card: { tokenCostUnavailableReason: reason } }) as unknown as RiskCardResponse;

describe("blink card cache helpers", () => {
  it("a card whose pool list failed or came late is not complete", () => {
    expect(isCompleteCard(card())).toBe(true);
    expect(isCompleteCard(card("CoinGecko's pool list for the token did not arrive in time (cached for the next request)"))).toBe(false);
    expect(isCompleteCard(card("CoinGecko's pool list for the token failed"))).toBe(false);
  });
  it("staleNote only for stale cards", () => {
    expect(staleNote({ status: "hit", computedAt: 0 })).toBe("");
    expect(staleNote({ status: "stale", computedAt: Date.UTC(2026, 11, 8, 9, 5) })).toMatch(/last good card, computed 09:05 UTC/);
  });
});
