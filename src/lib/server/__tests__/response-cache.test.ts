import { describe, expect, it } from "vitest";
import { ResponseCache, cdnHeaders } from "../response-cache";

describe("ResponseCache", () => {
  it("dedups concurrent callers, serves hits within ttl, recomputes after", async () => {
    let t = 0;
    let calls = 0;
    const c = new ResponseCache<number>(1000, 10_000, 10, () => t);
    const f = async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return calls; };
    const [a, b] = await Promise.all([c.get("k", f), c.get("k", f)]);
    expect(calls).toBe(1);
    expect(a.status).toBe("fresh");
    expect(b.status).toBe("hit");
    t = 500;
    expect((await c.get("k", f)).status).toBe("hit");
    t = 1500;
    const r = await c.get("k", f);
    expect(r.status).toBe("fresh");
    expect(r.value).toBe(2);
  });

  it("serves the last good value, marked stale, when a refresh fails; rethrows non-outage errors and old values", async () => {
    let t = 0;
    const c = new ResponseCache<string>(1000, 5000, 10, () => t);
    await c.get("k", async () => "good");
    t = 2000;
    const s = await c.get("k", async () => { throw new Error("HTTP 429"); });
    expect(s).toMatchObject({ value: "good", status: "stale", staleReason: "HTTP 429", computedAt: 0 });
    await expect(c.get("k", async () => { throw new Error("bad input"); }, () => false)).rejects.toThrow("bad input");
    t = 6000;
    await expect(c.get("k", async () => { throw new Error("HTTP 429"); })).rejects.toThrow("HTTP 429");
  });

  it("does not store failures and evicts the oldest entry past maxEntries", async () => {
    const c = new ResponseCache<number>(1000, 5000, 2);
    await expect(c.get("x", async () => { throw new Error("no"); })).rejects.toThrow();
    expect(c.size()).toBe(0);
    for (const k of ["a", "b", "c"]) await c.get(k, async () => 1);
    expect(c.size()).toBe(2);
  });

  it("cdnHeaders: CDN-cacheable when fresh, no-store when stale", () => {
    expect(cdnHeaders(60, 300)["cache-control"]).toBe("public, max-age=0, must-revalidate");
    expect(cdnHeaders(60, 300)["vercel-cdn-cache-control"]).toBe("max-age=60, stale-while-revalidate=300, stale-if-error=1800");
    expect(cdnHeaders(60, 300, { status: "stale", computedAt: 0 })["vercel-cdn-cache-control"]).toBeUndefined();
    expect(cdnHeaders(60, 300, { status: "stale", computedAt: 0 })["cache-control"]).toBe("no-store");
  });
});
