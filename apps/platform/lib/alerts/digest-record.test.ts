import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { convexServerCall } = vi.hoisted(() => ({ convexServerCall: vi.fn() }));

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall,
  ConvexServerCallError: class ConvexServerCallError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = "ConvexServerCallError";
      this.status = status;
    }
  },
}));

import { recordOpsAlertForDigest } from "@/lib/ops-alerts";

const originalFetch = global.fetch;

beforeEach(() => {
  convexServerCall.mockReset();
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe("recordOpsAlertForDigest", () => {
  it("records a warning row without posting to Discord", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    convexServerCall
      .mockResolvedValueOnce({ recorded: true, deduped: false, alertId: "a1" })
      .mockResolvedValueOnce({ updated: true });

    const result = await recordOpsAlertForDigest({
      severity: "warning",
      event: "posthog.digest.checkout_error",
      message: "PostHog low-severity batch item",
      source: "posthog.alert-policy",
      dedupeKey: "posthog.digest:group",
      entityId: "ws_42",
      context: { requestId: "req-1", workspaceId: "ws_42" },
    });

    expect(result.recorded).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(convexServerCall).toHaveBeenNthCalledWith(
      1,
      "/ops-alerts/record",
      expect.objectContaining({
        severity: "warning",
        event: "posthog.digest.checkout_error",
        dedupeKey: "posthog.digest:group",
      })
    );
    expect(convexServerCall).toHaveBeenNthCalledWith(
      2,
      "/ops-alerts/mark-delivered",
      { id: "a1", delivered: true, error: undefined }
    );
  });

  it("fails closed when the store is unreachable", async () => {
    convexServerCall.mockRejectedValueOnce(new Error("offline"));
    await expect(
      recordOpsAlertForDigest({
        severity: "warning",
        event: "posthog.digest.checkout_error",
        message: "digest item",
      })
    ).resolves.toEqual({
      recorded: false,
      deduped: false,
      reason: "record_failed",
    });
  });
});
