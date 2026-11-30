import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

describe("GET /api/health/paypal", () => {
  beforeEach(() => {
    vi.stubEnv("PAYPAL_CLIENT_ID", "test-client-id");
    vi.stubEnv("PAYPAL_CLIENT_SECRET", "test-client-secret");
    vi.stubEnv("PAYPAL_MODE", "sandbox");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reports healthy only after a real token is obtained", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.paypal.connected).toBe(true);
    expect(body.data.paypal.tokenObtained).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api-m.sandbox.paypal.com/v1/oauth2/token",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("reports unhealthy when PayPal rejects the credentials", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ error: "invalid_client", debug_id: "debug-123" }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        )
      )
    );

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.data.paypal.connected).toBe(false);
    expect(body.data.paypal.error).toBe("invalid_client");
    expect(body.data.paypal.debugId).toBe("debug-123");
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
