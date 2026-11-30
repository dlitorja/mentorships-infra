import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const accountsList = vi.fn(async () => ({ data: [] }));
const webhookList = vi.fn(async () => ({ data: [] as Array<{ url: string; livemode: boolean }> }));

vi.mock("@/lib/stripe", () => ({
  stripe: {
    accounts: { list: accountsList },
    webhookEndpoints: { list: webhookList },
  },
}));

describe("GET /api/health/stripe", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    accountsList.mockResolvedValue({ data: [] });
    webhookList.mockResolvedValue({ data: [] });
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_example");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_example");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reports mode and whether this app's webhook is registered", async () => {
    webhookList.mockResolvedValue({
      data: [
        { url: "https://other.example.com/webhook", livemode: false },
        {
          url: "https://dev.mentorships.huckleberry.art/api/webhooks/stripe",
          livemode: false,
        },
      ],
    });

    const { GET } = await import("./route");
    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.stripe.mode).toBe("test");
    expect(body.data.stripe.webhookSecretConfigured).toBe(true);
    expect(body.data.stripe.webhooks).toEqual({
      endpointCount: 2,
      matchingPlatformUrl: true,
      livemode: false,
    });
  });

  it("stays healthy when the key cannot list webhooks", async () => {
    webhookList.mockRejectedValue(new Error("restricted key"));

    const { GET } = await import("./route");
    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.stripe.connected).toBe(true);
    // Unknown, not "missing": a restricted key must not fail the check.
    expect(body.data.stripe.webhooks).toBeNull();
  });

  it("returns 503 without a key", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "");

    const { GET } = await import("./route");
    const response = await GET();

    expect(response.status).toBe(503);
  });
});
