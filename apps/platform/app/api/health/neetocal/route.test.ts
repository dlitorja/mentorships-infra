import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetNeetoCalFlagCacheForTests } from "@/lib/neetocal/flags";

const mockConvexServerCall = vi.fn();

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall: mockConvexServerCall,
}));

const { GET } = await import("./route");

describe("GET /api/health/neetocal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetNeetoCalFlagCacheForTests();
    vi.stubEnv("NEETOCAL_ENABLED", "true");
    vi.stubEnv("NEETOCAL_WEBHOOK_ENABLED", "true");
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "on");
    vi.stubEnv("NEETOCAL_SUBDOMAIN", "example");
    vi.stubEnv("NEETOCAL_API_KEY", "test_key");
    vi.stubEnv("NEETOCAL_WEBHOOK_SECRET", "whsec_test");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "");
    mockConvexServerCall.mockResolvedValue({
      lastEvent: null,
      recentQuarantinedCount: 0,
      recentQuarantinedCapped: false,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetNeetoCalFlagCacheForTests();
  });

  it("reports disabled without calling Convex when the kill switch is off", async () => {
    vi.stubEnv("NEETOCAL_ENABLED", "false");
    __resetNeetoCalFlagCacheForTests();

    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toMatchObject({ status: "disabled" });
    expect(body.data).not.toHaveProperty("configured");
    expect(body.data).not.toHaveProperty("lastEvent");
    expect(mockConvexServerCall).not.toHaveBeenCalled();
  });

  it("reports healthy without exposing configuration or ledger detail", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toMatchObject({ status: "healthy" });
    expect(body.data).not.toHaveProperty("configured");
    expect(body.data).not.toHaveProperty("lastEvent");
    expect(body.data).not.toHaveProperty("recentQuarantinedCount");
    expect(mockConvexServerCall).toHaveBeenCalledWith(
      "/neetocal/webhook-events/health",
      {}
    );
  });

  it("reports unhealthy when the webhook secret is missing, without naming it", async () => {
    vi.stubEnv("NEETOCAL_WEBHOOK_SECRET", "");
    __resetNeetoCalFlagCacheForTests();

    const response = await GET();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.data).toMatchObject({ status: "unhealthy" });
    expect(body.data).not.toHaveProperty("error");
  });

  it("reports unhealthy when the ledger is unreachable, without internal detail", async () => {
    mockConvexServerCall.mockRejectedValueOnce(new Error("Convex down"));

    const response = await GET();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.data).toMatchObject({ status: "unhealthy" });
    expect(body.data).not.toHaveProperty("error");
  });
});
