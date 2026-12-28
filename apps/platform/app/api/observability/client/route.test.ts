import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  reportError: vi.fn(),
  protectWithRateLimit: vi.fn(),
  isActiveUser: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({ auth: mocks.auth }));
vi.mock("@/lib/observability", () => ({ reportError: mocks.reportError }));
vi.mock("@/lib/ratelimit", () => ({
  protectWithRateLimit: mocks.protectWithRateLimit,
}));
vi.mock("@/lib/auth-helpers", () => ({
  isActiveUser: (...args: unknown[]) => mocks.isActiveUser(...args),
}));

import { POST } from "./route";

function request(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/observability/client", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/observability/client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.protectWithRateLimit.mockResolvedValue(null);
    mocks.isActiveUser.mockResolvedValue(true);
    mocks.auth.mockResolvedValue({ userId: "user_test" });
  });

  it("rejects an unauthenticated caller", async () => {
    mocks.auth.mockResolvedValue({ userId: null });
    const response = await POST(
      request({ source: "useVideoCall.join", message: "boom", level: "error" })
    );
    expect(response.status).toBe(401);
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  it("rejects a source outside the video-call allowlist", async () => {
    const response = await POST(
      request({ source: "stripe.webhook", message: "boom", level: "error" })
    );
    expect(response.status).toBe(400);
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  it("accepts the other client call-reporting namespaces", async () => {
    for (const source of [
      "videoCallProvider.join.markCallStarted",
      "CallStatusPill.handleConsentResolved",
      "RecordingConsentNotice.resolve",
      "useMidCallRecording.start",
      "useMidCallRecording.stop",
      "StartAdhocButton",
    ]) {
      const response = await POST(
        request({ source, message: "boom", level: "warn", context: {} })
      );
      expect(response.status).toBe(204);
    }
    expect(mocks.reportError).toHaveBeenCalledTimes(6);
  });

  it("forwards a valid event server-side and preserves the error name", async () => {
    const response = await POST(
      request({
        source: "useVideoCall.screen-share.start",
        message: "Call failure: Daily startScreenShare rejected",
        level: "warn",
        timestamp: "2026-12-12T18:00:00.000Z",
        context: {
          event: "call.failure",
          failureKind: "permission-blocked",
          errorName: "NotAllowedError",
          browser: "Chrome",
        },
      })
    );

    expect(response.status).toBe(204);
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
    const args = mocks.reportError.mock.calls[0][0] as {
      source: string;
      error: Error;
      level: string;
      context: Record<string, unknown>;
    };
    expect(args.source).toBe("useVideoCall.screen-share.start");
    expect(args.error.name).toBe("NotAllowedError");
    expect(args.context).toMatchObject({
      failureKind: "permission-blocked",
      clientReported: true,
      clientTimestamp: "2026-12-12T18:00:00.000Z",
    });
  });

  it("accepts nested provider context and a long stack", async () => {
    const response = await POST(
      request({
        source: "useVideoCall.join",
        message: "Call failure: Failed to join video call",
        level: "error",
        context: {
          errorName: "ApiFetchError",
          errorStack: "x".repeat(4000),
          data: { status: 500, body: { code: "token_failed" } },
        },
      })
    );

    expect(response.status).toBe(204);
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
    const args = mocks.reportError.mock.calls[0][0] as {
      context: Record<string, unknown>;
    };
    expect(args.context).toMatchObject({
      errorName: "ApiFetchError",
      data: { status: 500 },
    });
  });

  it("rejects an oversized body by UTF-8 bytes", async () => {
    const response = await POST(
      request({
        source: "useVideoCall.join",
        message: "boom",
        level: "error",
        context: { padding: "x".repeat(40_000) },
      })
    );
    expect(response.status).toBe(413);
    expect(mocks.reportError).not.toHaveBeenCalled();
  });
});

describe("POST /api/observability/client — deleted accounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.protectWithRateLimit.mockResolvedValue(null);
    mocks.auth.mockResolvedValue({ userId: "user_deleted" });
    mocks.isActiveUser.mockResolvedValue(false);
  });

  it("rejects a deleted/revoked account with 403 before reporting", async () => {
    const response = await POST(
      request({ source: "useVideoCall.join", message: "boom", level: "error" })
    );
    expect(response.status).toBe(403);
    expect(mocks.reportError).not.toHaveBeenCalled();
  });
});
