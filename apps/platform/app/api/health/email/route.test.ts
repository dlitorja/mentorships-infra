import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { convexServerCall, resolveBaseUrl } = vi.hoisted(() => ({
  convexServerCall: vi.fn(),
  resolveBaseUrl: vi.fn(),
}));

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall,
  resolveConvexBaseUrl: resolveBaseUrl,
}));

import { GET } from "./route";

const envKeys = [
  "CONVEX_HTTP_KEY",
  "RESEND_API_KEY",
  "EMAIL_FROM_TRANSACTIONAL",
  "EMAIL_FROM",
  "EMAIL_FROM_STAGING",
] as const;
const original = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

function setEnv(values: Partial<Record<(typeof envKeys)[number], string>>) {
  for (const key of envKeys) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
}

describe("GET /api/health/email", () => {
  beforeEach(() => {
    convexServerCall.mockReset();
    resolveBaseUrl.mockReturnValue("https://example.convex.site");
    setEnv({
      CONVEX_HTTP_KEY: "test-key",
      RESEND_API_KEY: "re_test",
      EMAIL_FROM_TRANSACTIONAL: "hello@example.com",
    });
  });

  afterEach(() => {
    setEnv(original);
  });

  it("is healthy when the Convex sender config is complete", async () => {
    convexServerCall.mockResolvedValue({
      resendConfigured: true,
      senderConfigured: true,
    });

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      status: "healthy",
      configured: true,
      convex: { resendConfigured: true, senderConfigured: true },
      web: { resendConfigured: true, senderConfigured: true },
    });
  });

  it("reports an empty transactional sender as unconfigured", async () => {
    setEnv({
      CONVEX_HTTP_KEY: "test-key",
      RESEND_API_KEY: "re_test",
      EMAIL_FROM_TRANSACTIONAL: "",
      EMAIL_FROM: "hello@example.com",
    });
    convexServerCall.mockResolvedValue({
      resendConfigured: true,
      senderConfigured: true,
    });

    const res = await GET();
    const body = await res.json();

    // `resolveFrom("transactional")` returns the empty string, and sendEmail
    // treats that as not configured; the diagnostic must agree.
    expect(body.data.web.senderConfigured).toBe(false);
  });

  it("does not count the staging sender as a transactional sender", async () => {
    setEnv({
      CONVEX_HTTP_KEY: "test-key",
      RESEND_API_KEY: "re_test",
      EMAIL_FROM_STAGING: "staging@example.com",
    });
    convexServerCall.mockResolvedValue({
      resendConfigured: true,
      senderConfigured: true,
    });

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.web.senderConfigured).toBe(false);
    expect(body.data.convex.senderConfigured).toBe(true);
  });

  it("fails with the missing Convex sender", async () => {
    convexServerCall.mockResolvedValue({
      resendConfigured: true,
      senderConfigured: false,
    });

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.data).toMatchObject({
      status: "email_not_configured",
      error: "email_not_configured",
    });
    expect(body.data.missing).toContain("convex.EMAIL_FROM_TRANSACTIONAL");
  });

  it("fails when Convex cannot be reached", async () => {
    convexServerCall.mockRejectedValue(new Error("network"));

    const res = await GET();
    expect(res.status).toBe(503);
    expect((await res.json()).data.error).toBe("convex_unreachable");
  });

  it("is optional without the Convex HTTP key", async () => {
    setEnv({ RESEND_API_KEY: "re_test", EMAIL_FROM_TRANSACTIONAL: "x@y.z" });

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ status: "not_configured", configured: false });
    expect(convexServerCall).not.toHaveBeenCalled();
  });
});
