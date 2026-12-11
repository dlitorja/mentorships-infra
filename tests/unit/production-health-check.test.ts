import { describe, expect, it } from "vitest";
import { isHealthyResponse } from "../../src/trigger/production-health-check";

describe("isHealthyResponse", () => {
  it("accepts a wrapped healthy production payload", () => {
    expect(
      isHealthyResponse(200, {
        success: true,
        data: { status: "healthy", environment: "production" },
      }),
    ).toBe(true);
  });

  it("accepts a top-level healthy payload", () => {
    expect(isHealthyResponse(200, { status: "healthy" })).toBe(true);
  });

  it("rejects a non-2xx response even when the body says healthy", () => {
    expect(isHealthyResponse(503, { data: { status: "healthy" } })).toBe(false);
  });

  it("rejects an unhealthy or malformed payload", () => {
    expect(isHealthyResponse(200, { data: { status: "unhealthy" } })).toBe(
      false,
    );
    expect(isHealthyResponse(200, null)).toBe(false);
    expect(isHealthyResponse(200, { data: {} })).toBe(false);
  });
});
