import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM build script, no type declarations.
import { validateProductionUrl } from "../scripts/check-build-env.mjs";

describe("production build URL guard", () => {
  it("skips non-production builds", () => {
    expect(validateProductionUrl({ VERCEL_ENV: "preview" })).toEqual({
      ok: true,
      skipped: true,
    });
    expect(validateProductionUrl({})).toEqual({ ok: true, skipped: true });
  });

  it("rejects a missing URL in a production build", () => {
    expect(
      validateProductionUrl({ VERCEL_ENV: "production" })
    ).toEqual({ ok: false, reason: "missing" });
  });

  it("rejects the redacted placeholder that shipped dead email links", () => {
    expect(
      validateProductionUrl({
        VERCEL_ENV: "production",
        NEXT_PUBLIC_URL: "[SENSITIVE]",
      })
    ).toEqual({ ok: false, reason: "not_absolute_http_url" });
  });

  it("rejects a relative or non-http value", () => {
    expect(
      validateProductionUrl({
        VERCEL_ENV: "production",
        NEXT_PUBLIC_URL: "dev.mentorships.huckleberry.art",
      })
    ).toEqual({ ok: false, reason: "not_absolute_http_url" });
  });

  it("rejects a parsed URL with no real host", () => {
    for (const value of ["https://?x", "https://%20", "mailto:user@example.com"]) {
      expect(
        validateProductionUrl({
          VERCEL_ENV: "production",
          NEXT_PUBLIC_URL: value,
        })
      ).toEqual({ ok: false, reason: "not_absolute_http_url" });
    }
  });

  it("accepts an absolute https URL", () => {
    expect(
      validateProductionUrl({
        VERCEL_ENV: "production",
        NEXT_PUBLIC_URL: "https://mentorships.huckleberry.art",
      })
    ).toEqual({
      ok: true,
      url: "https://mentorships.huckleberry.art",
    });
  });
});
