import { describe, expect, it } from "vitest";
import {
  DRIVE_BASE_PATH,
  DRIVE_BASE_URL,
  DRIVE_CANONICAL_ORIGIN,
  driveUrl,
  isDriveZonePath,
  withDriveBasePath,
} from "../drive-urls";

describe("drive-urls", () => {
  it("mounts at /drive", () => {
    expect(DRIVE_BASE_PATH).toBe("/drive");
  });

  it("defaults the canonical origin to the platform domain", () => {
    // The environment variables are unset in unit tests. Production overrides
    // them on Vercel; the fallback is the target URL from the cutover plan.
    expect(DRIVE_CANONICAL_ORIGIN).toBe("https://mentorships.huckleberry.art");
    expect(DRIVE_BASE_URL).toBe("https://mentorships.huckleberry.art/drive");
  });

  it("prefixes root-relative app paths exactly once", () => {
    expect(withDriveBasePath("/api/files")).toBe("/drive/api/files");
    expect(withDriveBasePath("/drive/api/files")).toBe("/drive/api/files");
    expect(withDriveBasePath("https://example.com/api")).toBe("https://example.com/api");
  });

  it("prefixes the Clerk auth and fallback paths for the zone", () => {
    // ClerkProvider uses these for its own route matching and history
    // navigation; without /drive the sign-in page renders blank and the
    // post-auth redirect lands on origin-root /dashboard (404 on the zone).
    expect(withDriveBasePath("/sign-in")).toBe("/drive/sign-in");
    expect(withDriveBasePath("/sign-up")).toBe("/drive/sign-up");
    expect(withDriveBasePath("/dashboard")).toBe("/drive/dashboard");
  });

  it("builds absolute zone URLs", () => {
    expect(driveUrl("/sign-up")).toBe("https://mentorships.huckleberry.art/drive/sign-up");
    expect(driveUrl("shared/token")).toBe(
      "https://mentorships.huckleberry.art/drive/shared/token"
    );
  });

  it("detects only paths inside the zone", () => {
    expect(isDriveZonePath("/drive")).toBe(true);
    expect(isDriveZonePath("/drive/")).toBe(true);
    expect(isDriveZonePath("/drive/dashboard")).toBe(true);
    expect(isDriveZonePath("/drivez")).toBe(false);
    expect(isDriveZonePath("/dashboard")).toBe(false);
    expect(isDriveZonePath("/")).toBe(false);
  });
});
