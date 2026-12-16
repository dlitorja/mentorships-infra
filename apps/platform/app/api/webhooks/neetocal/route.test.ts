import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { computeNeetoSignature } from "@/lib/neetocal/signature";
import { __resetNeetoCalFlagCacheForTests } from "@/lib/neetocal/flags";

const mockConvexServerCall = vi.fn();

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall: mockConvexServerCall,
}));

const { POST } = await import("./route");

const SECRET = "whsec_test";
const BODY = JSON.stringify({
  event: "booking_confirmed",
  data: { booking: { sid: "bk_123" } },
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

describe("POST /api/webhooks/neetocal (P1 scaffold)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetNeetoCalFlagCacheForTests();
    vi.stubEnv("NEETOCAL_ENABLED", "true");
    vi.stubEnv("NEETOCAL_WEBHOOK_ENABLED", "true");
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "on");
    vi.stubEnv("NEETOCAL_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "");
    mockConvexServerCall.mockResolvedValue({
      duplicate: false,
      id: "event_1",
      status: "received",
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

  it("records a valid delivery and marks it processed", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, processed: true });

    expect(mockConvexServerCall).toHaveBeenNthCalledWith(
      1,
      "/neetocal/webhook-events/record",
      expect.objectContaining({
        type: "booking_confirmed",
        bookingSid: "bk_123",
        signatureValid: true,
        rawPayload: BODY,
      })
    );
    expect(mockConvexServerCall).toHaveBeenNthCalledWith(
      2,
      "/neetocal/webhook-events/mark",
      { id: "event_1", status: "processed" }
    );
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

  it("acknowledges a duplicate without re-marking it", async () => {
    mockConvexServerCall.mockResolvedValueOnce({
      duplicate: true,
      id: "event_1",
      status: "processed",
    });

    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ duplicate: true, id: "event_1" });
    expect(mockConvexServerCall).toHaveBeenCalledTimes(1);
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
