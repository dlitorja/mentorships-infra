import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const WEBHOOK_ID = "4YD8TESTWEBHOOK861U";

type MockOptions = {
  tokenStatus?: number;
  tokenBody?: Record<string, unknown>;
  webhookStatus?: number;
  webhookBody?: Record<string, unknown>;
};

function mockPayPal({
  tokenStatus = 200,
  tokenBody = { access_token: "token", expires_in: 3600 },
  webhookStatus = 200,
  webhookBody = {
    id: WEBHOOK_ID,
    url: "https://mentorships-edge-functions.example.workers.dev/webhooks/paypal",
    event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }, { name: "PAYMENT.CAPTURE.REFUNDED" }],
  },
}: MockOptions = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/v1/oauth2/token")) {
      return new Response(JSON.stringify(tokenBody), {
        status: tokenStatus,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/v1/notifications/webhooks/")) {
      return new Response(JSON.stringify(webhookBody), {
        status: webhookStatus,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  });
}

describe("GET /api/health/paypal", () => {
  beforeEach(() => {
    vi.stubEnv("PAYPAL_CLIENT_ID", "test-client-id");
    vi.stubEnv("PAYPAL_CLIENT_SECRET", "test-client-secret");
    vi.stubEnv("PAYPAL_MODE", "sandbox");
    vi.stubEnv("PAYPAL_WEBHOOK_ID", WEBHOOK_ID);
    // Clear inherited mode-specific ids; each test opts in.
    vi.stubEnv("PAYPAL_WEBHOOK_ID_LIVE", "");
    vi.stubEnv("PAYPAL_WEBHOOK_ID_SANDBOX", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reports healthy only after a real token AND webhook verification", async () => {
    vi.stubGlobal("fetch", mockPayPal());

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.paypal.connected).toBe(true);
    expect(body.data.paypal.tokenObtained).toBe(true);
    expect(body.data.paypal.webhook.verified).toBe(true);
    expect(body.data.paypal.webhook.url).toContain("/webhooks/paypal");
    expect(body.data.paypal.webhook.eventTypes).toBe(2);
    // The full webhook id is never returned.
    expect(body.data.paypal.webhook.id).not.toBe(WEBHOOK_ID);
    expect(body.data.paypal.webhook.id).toContain("…");
  });

  it("queries the webhook against the configured mode", async () => {
    const fetchMock = mockPayPal();
    vi.stubGlobal("fetch", fetchMock);

    await GET();

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls).toContain(
      `https://api-m.sandbox.paypal.com/v1/notifications/webhooks/${WEBHOOK_ID}`
    );
  });

  it("reports unhealthy when PayPal rejects the credentials", async () => {
    vi.stubGlobal(
      "fetch",
      mockPayPal({
        tokenStatus: 401,
        tokenBody: { error: "invalid_client", debug_id: "debug-123" },
      })
    );

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.data.paypal.connected).toBe(false);
    expect(body.data.paypal.error).toBe("invalid_client");
    expect(body.data.paypal.debugId).toBe("debug-123");
  });

  it("reports unhealthy when the webhook id does not exist in this mode", async () => {
    vi.stubGlobal(
      "fetch",
      mockPayPal({
        webhookStatus: 404,
        webhookBody: { name: "RESOURCE_NOT_FOUND" },
      })
    );

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(503);
    // Credentials are fine; only the webhook binding is wrong.
    expect(body.data.paypal.connected).toBe(true);
    expect(body.data.paypal.tokenObtained).toBe(true);
    expect(body.data.paypal.error).toBe("webhook_not_verified");
    expect(body.data.paypal.webhook.reason).toBe("not_found_in_mode");
  });

  it("reports unhealthy when PAYPAL_WEBHOOK_ID is missing", async () => {
    vi.stubEnv("PAYPAL_WEBHOOK_ID", "");
    const fetchMock = mockPayPal();
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.data.paypal.error).toBe("webhook_missing");
    expect(body.data.paypal.webhook.configured).toBe(false);
    // Token was obtained; no webhook lookup was attempted.
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes("/v1/notifications/webhooks/"))).toBe(false);
  });

  it("reports unhealthy when the webhook lookup is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/v1/oauth2/token")) {
          return new Response(JSON.stringify({ access_token: "token" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        throw new TypeError("fetch failed");
      })
    );

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.data.paypal.webhook.reason).toBe("unreachable");
  });

  it("rejects an invalid PAYPAL_MODE instead of treating it as sandbox", async () => {
    vi.stubEnv("PAYPAL_MODE", "production");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.data.paypal.error).toBe("invalid_mode");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the webhook id for the configured mode", async () => {
    vi.stubEnv("PAYPAL_MODE", "live");
    vi.stubEnv("PAYPAL_WEBHOOK_ID_LIVE", "LIVEID1234567890");
    vi.stubEnv("PAYPAL_WEBHOOK_ID_SANDBOX", "SANDBOXID1234567");
    const fetchMock = mockPayPal({
      webhookBody: {
        id: "LIVEID1234567890",
        url: "https://mentorships-edge-functions.example.workers.dev/webhooks/paypal",
        event_types: [],
      },
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET();
    expect(response.status).toBe(200);

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes("/webhooks/LIVEID1234567890"))).toBe(true);
    expect(urls.some((url) => url.includes("SANDBOXID"))).toBe(false);
  });

  it("falls back to the legacy id when the mode-specific id is empty", async () => {
    vi.stubEnv("PAYPAL_MODE", "sandbox");
    vi.stubEnv("PAYPAL_WEBHOOK_ID_SANDBOX", "");
    const fetchMock = mockPayPal();
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET();
    expect(response.status).toBe(200);

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes(`/webhooks/${WEBHOOK_ID}`))).toBe(true);
  });

  it("returns 503 without attempting a call when config is missing", async () => {
    vi.stubEnv("PAYPAL_CLIENT_ID", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.data.paypal.error).toBe("configuration_missing");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
