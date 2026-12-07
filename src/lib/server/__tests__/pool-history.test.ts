// interrogate-2 #1: the Risk Card's dead check pages the OHLCV back to pool creation (one page is only ~182 days).
import { beforeEach, describe, expect, it } from "vitest";
import { DAY } from "@/lib/core";
import type { Candle } from "@/lib/types";
import { HISTORY_MAX_PAGES, HISTORY_PAGE_DAYS, clearPoolHistoryCache, fetchPoolHistory, pagesNeeded } from "../pool-history";

const NOW = 1_796_688_000; // midnight UTC
/** Fake API: daily candles (t = bar open) from `start` to NOW, each page the 183 days before `before`. */
function fakeApi(start: number) {
  const calls: (number | undefined)[] = [];
  const fetchPage = async (before: number | undefined): Promise<Candle[]> => {
    calls.push(before);
    const end = before ?? NOW;
    const out: Candle[] = [];
    for (let t = end - (end % DAY); t >= start && out.length < 183; t -= DAY) if (t < end || before === undefined) out.unshift({ t, o: 1, h: 1, l: 1, c: 1, v: 500 });
    return out;
  };
  return { calls, fetchPage };
}

describe("fetchPoolHistory", () => {
  beforeEach(() => clearPoolHistoryCache());
  it("covers a 2-year-old pool back to creation with no gap, in parallel pages", async () => {
    const created = NOW - 765 * DAY;
    const api = fakeApi(created);
    const h = await fetchPoolHistory("p|base", created, NOW, api.fetchPage);
    expect(api.calls).toHaveLength(5);
    expect(h.complete).toBe(true);
    expect(h.fromT).toBe(created);
    expect(h.candles[0].t).toBe(created);
    for (let i = 1; i < h.candles.length; i++) expect(h.candles[i].t - h.candles[i - 1].t).toBe(DAY);
  });
  it("a young pool needs one page", async () => {
    const api = fakeApi(NOW - 40 * DAY);
    const h = await fetchPoolHistory("y|base", NOW - 40 * DAY, NOW, api.fetchPage);
    expect(api.calls).toEqual([undefined]);
    expect(h).toMatchObject({ complete: true, fromT: NOW - 40 * DAY });
  });
  it("caps very old pools and says the history is incomplete", async () => {
    const created = NOW - 3000 * DAY;
    const api = fakeApi(created);
    const h = await fetchPoolHistory("o|base", created, NOW, api.fetchPage);
    expect(api.calls).toHaveLength(HISTORY_MAX_PAGES);
    expect(h.complete).toBe(false);
    expect(h.fromT).toBeLessThanOrEqual(NOW - HISTORY_MAX_PAGES * HISTORY_PAGE_DAYS * DAY);
    expect(pagesNeeded(created, NOW)).toEqual({ pages: HISTORY_MAX_PAGES, reachesStart: false });
  });
  it("older pages are cached: the next call fetches only the newest page", async () => {
    const created = NOW - 500 * DAY;
    const api = fakeApi(created);
    const a = await fetchPoolHistory("c|base", created, NOW, api.fetchPage);
    const b = await fetchPoolHistory("c|base", created, NOW + 3600, api.fetchPage);
    expect(api.calls).toHaveLength(3 + 1);
    expect(b.cached).toBe(true);
    expect(b.candles.length).toBe(a.candles.length);
  });
});
