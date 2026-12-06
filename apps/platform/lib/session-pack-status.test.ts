import { describe, expect, it } from "vitest";
import { sessionPackStatusLabel } from "./session-pack-status";

describe("sessionPackStatusLabel", () => {
  it("never renders a pack as Expired (D-2)", () => {
    expect(sessionPackStatusLabel("active")).toBe("Active");
    expect(sessionPackStatusLabel("depleted")).toBe("All sessions used");
    expect(sessionPackStatusLabel("expired")).toBe("Seat released");
    expect(sessionPackStatusLabel("refunded")).toBe("Refunded");
    expect(sessionPackStatusLabel("refunded")).not.toContain("Expired");
  });
});
