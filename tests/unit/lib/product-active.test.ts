import { describe, expect, it } from "vitest";
import { resolveProductActive } from "../../../apps/platform/lib/products/active";

describe("resolveProductActive", () => {
  it("an explicit toggle wins over the provider flags", () => {
    // Deactivate a fully configured pack without disabling payments.
    expect(resolveProductActive(false, true, true)).toBe(false);
    // Reactivate after a deactivation.
    expect(resolveProductActive(true, true, true)).toBe(true);
  });

  it("falls back to the provider-derived behaviour when omitted", () => {
    expect(resolveProductActive(undefined, true, false)).toBe(true);
    expect(resolveProductActive(undefined, false, true)).toBe(true);
    expect(resolveProductActive(undefined, false, false)).toBe(false);
  });
});
