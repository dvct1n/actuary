import { describe, expect, it } from "vitest";
import { RateLimiter } from "@/lib/coingecko";
import type { Candle } from "@/lib/types";
import { minuteReference, windowCovers } from "../autopsy";

/** What CoinGecko's minute OHLCV returns: the latest `limit` candles with t <= toTs (before_timestamp is inclusive). */
const api = (series: Candle[], toTs: number, limit: number) => series.filter((c) => c.t <= toTs).slice(-limit);

function series(seed: number, n: number): Candle[] {
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const out: Candle[] = [];
  let t = 1_700_000_000 - (1_700_000_000 % 60);
  for (let i = 0; i < n; i++) {
    t += 60 * (1 + Math.floor(rnd() ** 3 * 30)); // sparse: gaps of 1-30 minutes
    const p = 1 + rnd();
    out.push({ t, o: p, h: p * 1.01, l: p * 0.99, c: p * (1 + (rnd() - 0.5) / 50), v: 1 });
  }
  return out;
}

describe("autopsy minute-candle windows", () => {
  it("a window request prices every swap it covers exactly like the per-swap request", () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const s = series(seed, 3000);
      const lo = s[0].t;
      const hi = s[s.length - 1].t;
      const swaps = Array.from({ length: 60 }, (_, i) => lo + Math.floor(((hi - lo) * (i * 7919 % 60)) / 60) + (i % 3) * 17).sort((a, b) => b - a);
      for (const limit of [1000, 200, 30]) {
        let left = [...swaps];
        let requests = 0;
        while (left.length) {
          const top = Math.floor(left[0] / 60) * 60;
          const w = api(s, top + 600, limit);
          requests++;
          const rest: number[] = [];
          for (const t of left) {
            const minute = Math.floor(t / 60) * 60;
            if (t === left[0] || windowCovers(w.length, limit, w[0]?.t, minute)) {
              const perSwap = minuteReference(api(s, minute + 600, 14), minute);
              expect(minuteReference(w, minute)).toBe(perSwap);
            } else rest.push(t);
          }
          expect(rest.length).toBeLessThan(left.length);
          left = rest;
        }
        if (limit === 1000) expect(requests).toBeLessThan(swaps.length);
      }
    }
  });
  it("minuteReference: mean of the previous close and the next open, both within 10 minutes", () => {
    const c = (t: number, o: number, cl: number): Candle => ({ t, o, h: Math.max(o, cl), l: Math.min(o, cl), c: cl, v: 1 });
    expect(minuteReference([c(0, 1, 2), c(120, 4, 5)], 60)).toBe(3);
    expect(minuteReference([c(0, 1, 2), c(60, 9, 9), c(120, 4, 5)], 60)).toBe(3); // the trade's own minute is ignored
    expect(minuteReference([c(0, 1, 2)], 60)).toBeNull();
    expect(minuteReference([c(0, 1, 2), c(720, 4, 5)], 60)).toBeNull(); // next candle 11 min later
    expect(minuteReference([c(-660, 1, 2), c(120, 4, 5)], 60)).toBeNull(); // previous candle 12 min earlier
  });
  it("windowCovers: whole history, or the window reaches back before the swap's minute", () => {
    expect(windowCovers(10, 1000, 500, 100)).toBe(true);
    expect(windowCovers(1000, 1000, 50, 100)).toBe(true);
    expect(windowCovers(1000, 1000, 100, 100)).toBe(false);
    expect(windowCovers(1000, 1000, undefined, 100)).toBe(false);
  });
});

describe("RateLimiter burst", () => {
  const run = async (burst: number, n: number) => {
    let t = 1_000_000;
    const starts: number[] = [];
    const lim = new RateLimiter(100, () => t, async (ms) => void (t += ms), burst);
    for (let i = 0; i < n; i++) {
      await lim.take();
      starts.push(t);
    }
    return starts.map((x) => x - 1_000_000);
  };
  it("burst 1 is plain spacing", async () => {
    expect(await run(1, 4)).toEqual([0, 100, 200, 300]);
  });
  it("burst B starts B requests at once, then spaces", async () => {
    expect(await run(3, 6)).toEqual([0, 0, 0, 100, 200, 300]);
  });
});
