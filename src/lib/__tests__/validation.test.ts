import { describe, expect, it } from "vitest";
import { autopsyDaysError, validateHedgeInputs, validateLpInputs } from "../validation";

describe("form validation (no silent clamps)", () => {
  it("LP inputs", () => {
    expect(validateLpInputs("1000", "30", "0").ok).toBe(true);
    expect(validateLpInputs("-50", "30", "0").errs.position).toBeDefined();
    expect(validateLpInputs("", "30", "0").errs.position).toBeDefined();
    expect(validateLpInputs("2e9", "30", "0").errs.position).toBeDefined();
    expect(validateLpInputs("1000", "0", "0").errs.days).toBeDefined();
    expect(validateLpInputs("1000", "2.5", "0").errs.days).toBeDefined();
    expect(validateLpInputs("1000", "30", "1.5").errs.recovery).toBeDefined();
    expect(validateLpInputs("1000", "30", "-0.1").errs.recovery).toBeDefined();
  });
  it("autopsy days", () => {
    expect(autopsyDaysError("30")).toBeNull();
    for (const d of ["0", "-3", "31", "", "abc", "2.5"]) expect(autopsyDaysError(d)).not.toBeNull();
  });
  it("hedge inputs", () => {
    expect(validateHedgeInputs("1000", "30").ok).toBe(true);
    expect(validateHedgeInputs("0", "30").errs.notional).toBeDefined();
    expect(validateHedgeInputs("Infinity", "30").errs.notional).toBeDefined();
    expect(validateHedgeInputs("1000", "0").errs.days).toBeDefined();
    expect(validateHedgeInputs("1000", "0.5").errs.days).toBeDefined();
  });
});
