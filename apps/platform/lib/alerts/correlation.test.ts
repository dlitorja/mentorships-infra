import { describe, expect, it } from "vitest";
import {
  POSTHOG_APP_VERSION_KEY,
  REQUEST_ID_HEADER,
  resolveCorrelation,
  resolveReleaseIdentity,
  toAxiomCorrelationFields,
  toPostHogCorrelationProperties,
} from "./correlation";

describe("shared PostHog/Axiom correlation", () => {
  it("resolves request id, release SHA, and $app_version consistently", () => {
    const env = {
      VERCEL_GIT_COMMIT_SHA: "abc123def456",
      NEXT_PUBLIC_APP_VERSION: "1.2.3",
    };
    const context = resolveCorrelation(
      { requestId: "req-123", headers: { [REQUEST_ID_HEADER]: "req-header" } },
      env
    );

    expect(context).toEqual({
      requestId: "req-123",
      releaseSha: "abc123def456",
      appVersion: "1.2.3",
    });
    expect(toPostHogCorrelationProperties(context)).toEqual({
      requestId: "req-123",
      releaseSha: "abc123def456",
      [POSTHOG_APP_VERSION_KEY]: "1.2.3",
    });
    expect(toAxiomCorrelationFields(context)).toEqual(
      toPostHogCorrelationProperties(context)
    );
  });

  it("uses the x-request-id header when no explicit request id is supplied", () => {
    const headers = new Headers({ [REQUEST_ID_HEADER]: "req-from-header" });
    const context = resolveCorrelation({ headers }, {});
    expect(context.requestId).toBe("req-from-header");
  });

  it("generates a safe request id and uses release SHA as app version fallback", () => {
    const context = resolveCorrelation({}, { VERCEL_GIT_COMMIT_SHA: "deadbeef" });
    expect(context.requestId).toMatch(/^[A-Za-z0-9_.:@/-]{8,160}$/);
    expect(context.releaseSha).toBe("deadbeef");
    expect(context.appVersion).toBe("deadbeef");
  });

  it("uses explicitly read public release values when server env is absent", () => {
    const identity = resolveReleaseIdentity(
      { publicReleaseSha: "public-release-sha", publicAppVersion: "9.9.9" },
      {}
    );
    expect(identity).toEqual({
      releaseSha: "public-release-sha",
      appVersion: "9.9.9",
    });

    const props = toPostHogCorrelationProperties(
      resolveCorrelation(
        {
          requestId: "req-public",
          publicReleaseSha: "public-release-sha",
          publicAppVersion: "9.9.9",
        },
        {}
      )
    );
    expect(props).toEqual({
      requestId: "req-public",
      releaseSha: "public-release-sha",
      $app_version: "9.9.9",
    });
  });

  it("keeps server release SHA precedence over public fallback values", () => {
    expect(
      resolveReleaseIdentity(
        { publicReleaseSha: "public-release-sha", publicAppVersion: "9.9.9" },
        { VERCEL_GIT_COMMIT_SHA: "server-release-sha", APP_VERSION: "1.0.0" }
      )
    ).toEqual({
      releaseSha: "server-release-sha",
      appVersion: "1.0.0",
    });
  });

  it("rejects placeholder/invalid correlation values instead of emitting them", () => {
    const identity = resolveReleaseIdentity(
      { appVersion: "[SENSITIVE]", releaseSha: "<sha>" },
      { VERCEL_GIT_COMMIT_SHA: "  ", NEXT_PUBLIC_APP_VERSION: "your_version" }
    );
    expect(identity).toEqual({ releaseSha: "unknown", appVersion: "unknown" });

    const context = resolveCorrelation(
      { requestId: "   " },
      { VERCEL_GIT_COMMIT_SHA: "bad value with spaces" }
    );
    expect(context.requestId).not.toBe("   ");
    expect(context.releaseSha).toBe("unknown");
  });
});
