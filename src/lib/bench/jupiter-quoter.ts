/**
 * Jupiter lite-api quote client for unattended benchmark runs: ~1 request/s, a hard request budget, retries with exponential
 * backoff on 429 / 5xx / network errors, and a clean abort (JupiterAbort) when the API keeps refusing, so that a 429 storm
 * ends the run instead of writing a record full of holes. Optional same-day cache folder (resume without re-spending
 * requests). fetch / sleep / clock are injectable for tests.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const JUPITER_LITE = "https://lite-api.jup.ag";

export class JupiterAbort extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JupiterAbort";
  }
}

export interface RawQuote {
  ok: boolean;
  error?: string;
  inAmount?: number;
  outAmount?: number;
  labels?: string[];
  ammKeys?: string[];
}

export interface QuoterOptions {
  /** Requests (retries included) after which the run aborts. */
  budget: number;
  minIntervalMs?: number;
  /** Backoff waits before each retry, ms (its length is the number of retries). */
  backoffMs?: number[];
  /** Abort after this many requests in a row that still failed transiently after all retries. */
  maxConsecutiveFailures?: number;
  cacheDir?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (msg: string) => void;
}

const transient = (status: number) => status === 429 || status === 0 || status >= 500;

export class JupiterQuoter {
  requests = 0;
  transientFailures = 0;
  private consecutive = 0;
  private lastAt = 0;
  private readonly o: Required<Omit<QuoterOptions, "cacheDir" | "log">> & Pick<QuoterOptions, "cacheDir" | "log">;

  constructor(opts: QuoterOptions) {
    this.o = {
      minIntervalMs: 1050,
      backoffMs: [5_000, 15_000, 30_000, 60_000],
      maxConsecutiveFailures: 3,
      timeoutMs: 15_000,
      fetchImpl: (...a) => fetch(...a),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      ...opts,
    };
  }

  async get(url: string): Promise<{ status: number; body: unknown }> {
    const file = this.o.cacheDir ? path.join(this.o.cacheDir, `${createHash("sha1").update(url).digest("hex")}.json`) : null;
    if (file) {
      try {
        return JSON.parse(await readFile(file, "utf8"));
      } catch {
        /* not cached */
      }
    }
    for (let attempt = 0; ; attempt++) {
      if (this.requests >= this.o.budget) throw new JupiterAbort(`Jupiter request budget ${this.o.budget} reached`);
      const wait = this.lastAt + this.o.minIntervalMs - this.o.now();
      if (wait > 0) await this.o.sleep(wait);
      this.lastAt = this.o.now();
      this.requests++;
      let status = 0;
      let body: unknown = null;
      try {
        const r = await this.o.fetchImpl(url, { signal: AbortSignal.timeout(this.o.timeoutMs) });
        status = r.status;
        const t = await r.text();
        try {
          body = JSON.parse(t);
        } catch {
          body = { error: t.slice(0, 200) };
        }
      } catch (e) {
        body = { error: String(e).slice(0, 200) };
      }
      if (transient(status)) {
        if (attempt < this.o.backoffMs.length) {
          this.o.log?.(`Jupiter ${status || "network error"}; retry ${attempt + 1}/${this.o.backoffMs.length} in ${this.o.backoffMs[attempt] / 1000} s`);
          await this.o.sleep(this.o.backoffMs[attempt]);
          continue;
        }
        this.transientFailures++;
        if (++this.consecutive >= this.o.maxConsecutiveFailures)
          throw new JupiterAbort(`Jupiter kept failing (${status || "network error"}) for ${this.consecutive} requests in a row after ${this.o.backoffMs.length} retries each`);
        return { status, body };
      }
      this.consecutive = 0;
      const out = { status, body };
      if (file && (status === 200 || status === 400)) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify(out));
      }
      return out;
    }
  }

  /** Best-route quote (quotes only). */
  async quote(inputMint: string, outputMint: string, amount: number): Promise<RawQuote> {
    const u = new URL(`${JUPITER_LITE}/swap/v1/quote`);
    u.searchParams.set("inputMint", inputMint);
    u.searchParams.set("outputMint", outputMint);
    u.searchParams.set("amount", String(Math.max(1, Math.floor(amount))));
    u.searchParams.set("slippageBps", "50");
    const { status, body } = await this.get(u.toString());
    const q = body as { inAmount?: string; outAmount?: string; error?: string; routePlan?: Array<{ swapInfo: { ammKey: string; label: string } }> };
    if (status !== 200 || !q?.outAmount) return { ok: false, error: `${status} ${String(q?.error ?? "").slice(0, 120)}` };
    return {
      ok: true,
      inAmount: Number(q.inAmount),
      outAmount: Number(q.outAmount),
      labels: (q.routePlan ?? []).map((r) => r.swapInfo.label),
      ammKeys: (q.routePlan ?? []).map((r) => r.swapInfo.ammKey),
    };
  }

  /** USD price of a mint from Jupiter's price API (one request; `tag` keeps same-day cache entries apart). */
  async usdPrice(mint: string, tag: string): Promise<number> {
    const { body } = await this.get(`${JUPITER_LITE}/price/v3?ids=${mint}&_d=${tag}`);
    const p = (body as Record<string, { usdPrice?: number }>)?.[mint]?.usdPrice;
    if (typeof p !== "number" || !(p > 0)) throw new JupiterAbort(`no Jupiter price for ${mint}`);
    return p;
  }
}
