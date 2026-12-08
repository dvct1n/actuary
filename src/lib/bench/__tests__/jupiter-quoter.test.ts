import { describe, expect, it } from "vitest";
import { JupiterAbort, JupiterQuoter } from "../jupiter-quoter";

function fakeFetch(statuses: number[], body: unknown = { inAmount: "100", outAmount: "250", routePlan: [{ swapInfo: { ammKey: "K", label: "Raydium" } }] }) {
  let i = 0;
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(String(url));
    const s = statuses[Math.min(i++, statuses.length - 1)];
    return new Response(JSON.stringify(s === 200 ? body : { error: "rate limited" }), { status: s });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const opts = (f: typeof fetch, extra: Partial<ConstructorParameters<typeof JupiterQuoter>[0]> = {}) => {
  const slept: number[] = [];
  let t = 0;
  return {
    slept,
    q: new JupiterQuoter({ budget: 100, cacheDir: null, fetchImpl: f, sleep: async (ms) => void slept.push(ms), now: () => (t += 2000), ...extra }),
  };
};

describe("JupiterQuoter", () => {
  it("parses a quote", async () => {
    const { f } = fakeFetch([200]);
    const { q } = opts(f);
    const r = await q.quote("A", "B", 100.7);
    expect(r).toMatchObject({ ok: true, inAmount: 100, outAmount: 250, labels: ["Raydium"], ammKeys: ["K"] });
    expect(q.requests).toBe(1);
  });
  it("retries a 429 with backoff, then succeeds", async () => {
    const { f } = fakeFetch([429, 429, 200]);
    const { q, slept } = opts(f);
    expect((await q.quote("A", "B", 1)).ok).toBe(true);
    expect(q.requests).toBe(3);
    expect(slept.filter((x) => x >= 5000)).toEqual([5000, 15000]);
  });
  it("aborts cleanly on a 429 storm instead of returning holes", async () => {
    const { f } = fakeFetch([429]);
    const { q } = opts(f, { backoffMs: [1, 1], maxConsecutiveFailures: 3 });
    const r1 = await q.quote("A", "B", 1);
    expect(r1.ok).toBe(false);
    await q.quote("A", "B", 1);
    await expect(q.quote("A", "B", 1)).rejects.toBeInstanceOf(JupiterAbort);
    expect(q.requests).toBe(9);
  });
  it("a success resets the consecutive-failure count; a 400 is not retried", async () => {
    const { f } = fakeFetch([500, 200, 500, 400]);
    const { q } = opts(f, { backoffMs: [], maxConsecutiveFailures: 2 });
    expect((await q.quote("A", "B", 1)).ok).toBe(false);
    expect((await q.quote("A", "B", 1)).ok).toBe(true);
    expect((await q.quote("A", "B", 1)).ok).toBe(false);
    expect((await q.quote("A", "B", 1)).ok).toBe(false);
    expect(q.transientFailures).toBe(2);
  });
  it("stops at the request budget", async () => {
    const { f } = fakeFetch([200]);
    const { q } = opts(f, { budget: 2 });
    await q.quote("A", "B", 1);
    await q.quote("A", "B", 2);
    await expect(q.quote("A", "B", 3)).rejects.toThrow(/budget/);
  });
  it("spaces requests by the minimum interval", async () => {
    const { f } = fakeFetch([200]);
    const slept: number[] = [];
    const q = new JupiterQuoter({ budget: 10, cacheDir: null, fetchImpl: f, sleep: async (ms) => void slept.push(ms), now: () => 5000, minIntervalMs: 1050 });
    await q.quote("A", "B", 1);
    await q.quote("A", "B", 1);
    expect(slept).toEqual([1050]);
  });
});
