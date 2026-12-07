import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { statsView } from "../backtest-stats";

describe("backtest stats view", () => {
  it("reads data/models/stats-latest.json into the page's compact shape", () => {
    const j = JSON.parse(readFileSync(path.join(process.cwd(), "data/models/stats-latest.json"), "utf8"));
    const v = statsView(j)!;
    expect(v.sweep.settings).toBe(192);
    expect(Object.keys(v.sweep.filter).sort()).toEqual(["0.05", "0.1", "0.2"]);
    const f = v.sweep.filter[String(v.sweep.primaryMaxP7d)];
    expect(f.rwPool).toBeLessThanOrEqual(f.rawPool);
    expect(v.representative.honest.ciPool[0]).toBeLessThanOrEqual(v.representative.honest.point);
    expect(v.representative.honest.ciPool[1]).toBeGreaterThanOrEqual(v.representative.honest.point);
    expect(statsView({})).toBeNull();
  });
});
