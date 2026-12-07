// Input validation of the API routes. Every case here is rejected before any network or data access.
import { describe, expect, it } from "vitest";
import { POST as backtestPost } from "../backtest/route";
import { GET as riskcardGet } from "../riskcard/route";
import { GET as lpGet } from "../lp/route";
import { GET as autopsyGet } from "../autopsy/route";
import { GET as hedgeGet } from "../hedge/route";
import { POST as actionsPost } from "../actions/riskcard/route";

const POOL = "3sjNoCnkkhWPVXYGDtem8rCciHSGc9jSFZuUAzKbvRVp";
const get = (fn: (r: Request) => Promise<Response>, qs: string) => fn(new Request(`http://x/api?${qs}`));

describe("POST /api/backtest body", () => {
  for (const body of ["null", "[]", "3", "\"x\""]) {
    it(`${body} -> 400 JSON`, async () => {
      const r = await backtestPost(new Request("http://x/api/backtest", { method: "POST", body }));
      expect(r.status).toBe(400);
      expect((await r.json()).error).toMatch(/object/);
    });
  }
  it("invalid JSON -> 400", async () => {
    expect((await backtestPost(new Request("http://x/api/backtest", { method: "POST", body: "{" }))).status).toBe(400);
  });
});

describe("USD amount caps", () => {
  for (const v of ["1e999", "Infinity", "NaN", "0", "-1", "1000000001"]) {
    it(`/api/riskcard sizeUsd=${v} and bankrollUsd=${v} -> 400`, async () => {
      expect((await get(riskcardGet, `pool=${POOL}&sizeUsd=${v}`)).status).toBe(400);
      expect((await get(riskcardGet, `pool=${POOL}&bankrollUsd=${v}`)).status).toBe(400);
    });
    it(`/api/lp positionUsd=${v} -> 400`, async () => {
      expect((await get(lpGet, `pool=${POOL}&positionUsd=${v}`)).status).toBe(400);
    });
  }
  it("/api/riskcard with a major quote asset mint -> 400 with a clear message", async () => {
    const r = await get(riskcardGet, "pool=So11111111111111111111111111111111111111112");
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/major quote asset/);
  });
});

describe("other query validation", () => {
  it("/api/autopsy days must be a whole number in [1, 30] (no silent clamp)", async () => {
    for (const d of ["0", "-5", "31", "2.5", "abc"]) expect((await get(autopsyGet, `wallet=${POOL}&days=${d}`)).status).toBe(400);
  });
  it("/api/hedge rejects non-finite / non-positive notional and days < 1", async () => {
    expect((await get(hedgeGet, "notionalUsd=Infinity")).status).toBe(400);
    expect((await get(hedgeGet, "notionalUsd=0")).status).toBe(400);
    expect((await get(hedgeGet, "days=0.5")).status).toBe(400);
  });
});

describe("POST /api/backtest parameter types (#6)", () => {
  for (const body of [{ holdDays: "seven", survivalFilter: "true" }, { sweep: { holdDays: ["7"] } }, { survivalThreshold: "0.9" }]) {
    it(`${JSON.stringify(body)} -> 400`, async () => {
      const r = await backtestPost(new Request("http://x/api/backtest", { method: "POST", body: JSON.stringify(body) }));
      expect(r.status).toBe(400);
      expect((await r.json()).error).toMatch(/must/);
    });
  }
});

describe("POST /api/actions/riskcard account (#10)", () => {
  for (const account of [123, null, "", "not-base58-0OIl", "1".repeat(31), "1".repeat(45), ["F7p3dFrjRTbtRp8FRF6qHLomXbKRBzpvBLjtQcfcgmNe"]]) {
    it(`account ${JSON.stringify(account)} -> 400`, async () => {
      const r = await actionsPost(new Request(`http://x/api/actions/riskcard?pool=${POOL}`, { method: "POST", body: JSON.stringify({ account }) }));
      expect(r.status).toBe(400);
      expect((await r.json()).message).toMatch(/account/);
    });
  }
});
