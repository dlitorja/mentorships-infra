import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { computeNeetoSignature } from "@/lib/neetocal/signature";
import { __resetNeetoCalFlagCacheForTests } from "@/lib/neetocal/flags";
import { computeNeetoCalPayloadFingerprint } from "@/lib/neetocal/webhookFingerprint";

const mockConvexServerCall = vi.fn();

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall: mockConvexServerCall,
}));

const { POST } = await import("./route");

const SECRET = "whsec_test";
const BODY = JSON.stringify({
  webhook: {
    source: "neetoCal",
    method: "create",
    id: "booking-uuid-1",
    sid: "sid_123",
    hosts: ["instructor@example.test"],
  },
});

function request(options: { signature?: string | null; body?: string } = {}) {
  const headers = new Headers({ "content-type": "application/json" });
  if (options.signature !== null) {
    headers.set(
      "x-neeto-webhook-signature",
      options.signature ?? computeNeetoSignature(options.body ?? BODY, SECRET)
    );
  }
  return new NextRequest("https://platform.test/api/webhooks/neetocal", {
    method: "POST",
    headers,
    body: options.body ?? BODY,
  });
}

function processResult(
  overrides: Partial<{
    status: string;
    processed: boolean;
    quarantineReasonCode: string | null;
  }> = {}
) {
  return {
    updated: true,
    id: "event_1",
    status: "processed",
    processed: true,
    quarantineReasonCode: null,
    error: null,
    mappingSessionId: null,
    ...overrides,
  };
}

describe("POST /api/webhooks/neetocal (quarantine/mapping guardrails)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetNeetoCalFlagCacheForTests();
    vi.stubEnv("NEETOCAL_ENABLED", "true");
    vi.stubEnv("NEETOCAL_WEBHOOK_ENABLED", "true");
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "on");
    vi.stubEnv("NEETOCAL_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "");
    mockConvexServerCall.mockImplementation(async (path: unknown) => {
      if (path === "/neetocal/webhook-events/record") {
        return { duplicate: false, id: "event_1", status: "received" };
      }
      if (path === "/neetocal/webhook-events/process") {
        return processResult();
      }
      return { updated: true };
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetNeetoCalFlagCacheForTests();
  });

  it("ignores deliveries while the feature is disabled", async () => {
    vi.stubEnv("NEETOCAL_ENABLED", "false");
    __resetNeetoCalFlagCacheForTests();

    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ignored: "neetocal_disabled" });
    expect(mockConvexServerCall).not.toHaveBeenCalled();
  });

  it("rejects a bad signature without recording anything", async () => {
    const response = await POST(request({ signature: "sha256=deadbeef" }));
    expect(response.status).toBe(401);
    expect(mockConvexServerCall).not.toHaveBeenCalled();
  });

  it("records a valid wrapper delivery and runs the guardrail processor", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      processed: true,
      status: "processed",
    });

    expect(mockConvexServerCall).toHaveBeenNthCalledWith(
      1,
      "/neetocal/webhook-events/record",
      expect.objectContaining({
        type: "create",
        bookingSid: "sid_123",
        signatureValid: true,
        rawPayload: BODY,
      })
    );
    const recordArgs = mockConvexServerCall.mock.calls[0][1] as Record<string, unknown>;
    expect(recordArgs.providerEventId).toBeUndefined();
    expect(recordArgs.payloadFingerprint).toBe(
      computeNeetoCalPayloadFingerprint(JSON.parse(BODY))
    );
    expect(mockConvexServerCall).toHaveBeenNthCalledWith(
      2,
      "/neetocal/webhook-events/process",
      { id: "event_1" }
    );
    expect(mockConvexServerCall).toHaveBeenCalledTimes(2);
  });

  it("classifies the captured NeetoCal webhook wrapper shape", async () => {
    const wrapperBodies = [
      {
        method: "create",
        type: "create",
        sid: "3g8sxp2",
        id: "booking-uuid-1",
      },
      {
        method: "update",
        type: "update",
        sid: "3g8sxp2",
        id: "booking-uuid-1",
      },
      {
        method: "cancel",
        type: "cancel",
        sid: "3g8sxp2",
        id: "booking-uuid-1",
      },
    ];

    for (const entry of wrapperBodies) {
      mockConvexServerCall.mockClear();
      const body = JSON.stringify({
        webhook: {
          source: "neetoCal",
          method: entry.method,
          id: entry.id,
          sid: entry.sid,
          details: [
            {
              field: "Correlation ID",
              field_code: "correlation_id",
              value: "p0-t3-corr-20261216-0655",
            },
          ],
        },
      });
      const response = await POST(request({ body }));
      expect(response.status).toBe(200);
      expect(mockConvexServerCall).toHaveBeenNthCalledWith(
        1,
        "/neetocal/webhook-events/record",
        expect.objectContaining({
          type: entry.type,
          bookingSid: entry.sid,
          signatureValid: true,
          rawPayload: body,
        })
      );
      // Wrapper payloads share the booking UUID across create/update/cancel,
      // so they must not be treated as a provider event id (dedupe uses hash).
      const args = mockConvexServerCall.mock.calls[0][1] as Record<string, unknown>;
      expect(args.providerEventId).toBeUndefined();
    }
  });

  it("never falls back to the shared booking UUID or root fields when wrapper sid is missing", async () => {
    const body = JSON.stringify({
      id: "root-event-id-ignored",
      booking_id: "root-booking-id-ignored",
      webhook: {
        source: "neetoCal",
        method: "create",
        id: "booking-uuid-only",
        hosts: ["instructor@example.test"],
      },
    });
    mockConvexServerCall.mockImplementation(async (path: unknown) => {
      if (path === "/neetocal/webhook-events/record") {
        return { duplicate: false, id: "event_1", status: "received" };
      }
      if (path === "/neetocal/webhook-events/process") {
        return processResult({
          status: "quarantined",
          processed: false,
          quarantineReasonCode: "missing_correlation",
        });
      }
      return { updated: true };
    });

    const response = await POST(request({ body }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      processed: false,
      status: "quarantined",
      quarantineReasonCode: "missing_correlation",
    });
    const recordArgs = mockConvexServerCall.mock.calls[0][1] as Record<string, unknown>;
    expect(recordArgs.bookingSid).toBeUndefined();
    expect(recordArgs.providerEventId).toBeUndefined();
  });

  it("returns a sanitized quarantine result without raw payload or PII", async () => {
    mockConvexServerCall.mockImplementation(async (path: unknown) => {
      if (path === "/neetocal/webhook-events/record") {
        return { duplicate: false, id: "event_1", status: "received" };
      }
      if (path === "/neetocal/webhook-events/process") {
        return processResult({
          status: "quarantined",
          processed: false,
          quarantineReasonCode: "unknown_booking_sid",
        });
      }
      return { updated: true };
    });

    const response = await POST(request());
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json).toMatchObject({
      ok: true,
      processed: false,
      status: "quarantined",
      quarantineReasonCode: "unknown_booking_sid",
    });
    const serialized = JSON.stringify(json);
    expect(serialized).not.toContain("sid_123");
    expect(serialized).not.toContain("instructor@example.test");
    expect(serialized).not.toContain("booking-uuid-1");
    expect(serialized).not.toContain("rawPayload");
  });

  it("acknowledges a duplicate without running the processor", async () => {
    mockConvexServerCall.mockResolvedValueOnce({
      duplicate: true,
      id: "event_1",
      status: "quarantined",
    });

    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ duplicate: true, id: "event_1" });
    expect(mockConvexServerCall).toHaveBeenCalledTimes(1);
  });

  it("sends the same canonical payload fingerprint for reordered JSON retry bodies", async () => {
    const reorderedBody = JSON.stringify({
      webhook: {
        hosts: ["instructor@example.test"],
        sid: "sid_123",
        id: "booking-uuid-1",
        method: "create",
        source: "neetoCal",
      },
    });
    const first = await POST(request());
    expect(first.status).toBe(200);
    mockConvexServerCall.mockClear();
    const second = await POST(request({ body: reorderedBody }));
    expect(second.status).toBe(200);
    const firstFingerprint = (
      mockConvexServerCall.mock.calls[0][1] as Record<string, unknown>
    ).payloadFingerprint;
    expect(firstFingerprint).toBe(
      computeNeetoCalPayloadFingerprint(JSON.parse(BODY))
    );
    expect(firstFingerprint).toBe(
      computeNeetoCalPayloadFingerprint(JSON.parse(reorderedBody))
    );
  });

  it("marks process failures failed with a sanitized reason and no raw error", async () => {
    mockConvexServerCall.mockImplementation(async (path: unknown) => {
      if (path === "/neetocal/webhook-events/record") {
        return { duplicate: false, id: "event_1", status: "received" };
      }
      if (path === "/neetocal/webhook-events/process") {
        throw new Error("synthetic failure containing student@example.test");
      }
      if (path === "/neetocal/webhook-events/fail") {
        return { updated: true };
      }
      throw new Error("unexpected path");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const response = await POST(request());
      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json).toMatchObject({
        ok: true,
        processed: false,
        status: "failed",
        quarantineReasonCode: "internal_error",
      });
      expect(JSON.stringify(json)).not.toContain("student@example.test");
      expect(mockConvexServerCall).toHaveBeenNthCalledWith(
        3,
        "/neetocal/webhook-events/fail",
        { id: "event_1" }
      );
      const logged = JSON.stringify(errorSpy.mock.calls);
      expect(logged).not.toContain("student@example.test");
      expect(logged).not.toContain("sid_123");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("does not claim failed when conditional fail leaves a committed row untouched", async () => {
    mockConvexServerCall.mockImplementation(async (path: unknown) => {
      if (path === "/neetocal/webhook-events/record") {
        return { duplicate: false, id: "event_1", status: "received" };
      }
      if (path === "/neetocal/webhook-events/process") {
        throw new Error("response lost after commit");
      }
      if (path === "/neetocal/webhook-events/fail") {
        return { updated: false };
      }
      throw new Error("unexpected path");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const response = await POST(request());
      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json).toMatchObject({
        ok: true,
        processed: false,
        status: "unconfirmed",
      });
      expect(json).not.toHaveProperty("quarantineReasonCode");
      expect(mockConvexServerCall).toHaveBeenNthCalledWith(
        3,
        "/neetocal/webhook-events/fail",
        { id: "event_1" }
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("rejects malformed process responses through zod and fails conditionally", async () => {
    mockConvexServerCall.mockImplementation(async (path: unknown) => {
      if (path === "/neetocal/webhook-events/record") {
        return { duplicate: false, id: "event_1", status: "received" };
      }
      if (path === "/neetocal/webhook-events/process") {
        return { unexpected: "shape" };
      }
      if (path === "/neetocal/webhook-events/fail") {
        return { updated: true };
      }
      throw new Error("unexpected path");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const response = await POST(request());
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        processed: false,
        status: "failed",
        quarantineReasonCode: "internal_error",
      });
      expect(mockConvexServerCall).toHaveBeenNthCalledWith(
        3,
        "/neetocal/webhook-events/fail",
        { id: "event_1" }
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("returns 5xx when the ledger write fails so the vendor retries", async () => {
    mockConvexServerCall.mockRejectedValueOnce(new Error("Convex unavailable"));

    const response = await POST(request());
    expect(response.status).toBe(500);
  });

  it("rejects a body over the limit by UTF-8 byte length", async () => {
    const body = JSON.stringify({
      event: "booking_confirmed",
      pad: "😀".repeat(70_000),
    });
    // UTF-16 code units stay under the limit; UTF-8 bytes do not.
    expect(body.length).toBeLessThan(256_000);
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(256_000);

    const response = await POST(request({ body }));
    expect(response.status).toBe(413);
    expect(mockConvexServerCall).not.toHaveBeenCalled();
  });

  it("refuses an enabled route with no webhook secret", async () => {
    vi.stubEnv("NEETOCAL_WEBHOOK_SECRET", "");
    __resetNeetoCalFlagCacheForTests();

    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(mockConvexServerCall).not.toHaveBeenCalled();
  });
});
