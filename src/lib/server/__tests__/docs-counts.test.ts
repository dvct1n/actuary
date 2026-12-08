import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");

describe("README exclusion counts match the committed metadata", () => {
  const readme = read("README.md").replace(/\s+/g, " ");
  it("survival model (eval-latest.json, scripts/train.ts)", () => {
    const x = (JSON.parse(read("data/models/eval-latest.json")) as { deaths: { excluded: Record<string, number> } }).deaths.excluded;
    const total = Object.values(x).reduce((a, b) => a + b, 0);
    expect(readme).toContain(`The survival model excludes ${total} of them`);
    expect(readme).toContain(`${x.baseIsMajor} with a major base token, ${x.lateStart} whose first candle is more than 30 days after creation, ${x.neverActive} that were never active`);
    expect(x.noCandles + x.candleBeforeCreation + x.duplicate).toBe(0);
  });
  it("backtest universe (dataset-meta.json, scripts/precompute.ts)", () => {
    const m = JSON.parse(read("data/precomputed/dataset-meta.json")) as { pools: number; universe: { pools: number; excluded: Record<string, number> } };
    const x = m.universe.excluded;
    const total = Object.values(x).reduce((a, b) => a + b, 0);
    expect(total).toBe(m.pools - m.universe.pools);
    expect(readme).toContain(`The backtest universe excludes ${total}`);
    expect(readme).toContain(`${x.baseIsMajor} major base, ${x.lateStart} late start, ${x.neverActive} never active and ${x.noCandles} whose only candle`);
    expect(x.candleBeforeCreation + x.duplicate).toBe(0);
  });
});
