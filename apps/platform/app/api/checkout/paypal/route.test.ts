import { describe, it, expect, vi, beforeEach } from "vitest";
import { ConvexHttpClient } from "convex/browser";
import { POST } from "./route";
import { makeRequest } from "tests/unit/api-route-utils";
import { getConvexClient } from "@/lib/convex";
import { convexServerCall } from "@/lib/convex-server-call";

vi.mock("@/lib/auth-helpers", () => ({
  isActiveUser: async () => true,
}));

vi.mock("@/lib/convex", () => ({
  getConvexClient: vi.fn(),
}));

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(() => ({ userId: null })),
  clerkClient: vi.fn(() => ({
    users: {
      getUserList: vi.fn(() => ({ data: [] })),
      createUser: vi.fn(() => ({ id: "clerk_user_new" })),
    },
  })),
}));

vi.mock("@mentorships/payments", () => ({
  createPayPalOrder: vi.fn(),
}));

const mockGetConvexClient = vi.mocked(getConvexClient);
const mockConvexServerCall = vi.mocked(convexServerCall);

const convexClient = new ConvexHttpClient("https://example.convex.cloud");
const querySpy = vi.spyOn(convexClient, "query");
const mutationSpy = vi.spyOn(convexClient, "mutation");
const pack = {
  _id: "pack_1",
  name: "5 Pack",
  price: "500.00",
  currency: "usd",
  paypalProductId: "paypal_product_1",
};

function makeCheckoutRequest(): ReturnType<typeof makeRequest> {
  return makeRequest({
    method: "POST",
    url: "https://platform.test/api/checkout/paypal",
    body: {
      packId: "pack_1",
      email: "student@example.test",
      fullName: "Synthetic Student",
    },
  });
}

describe("POST /api/checkout/paypal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConvexClient.mockReturnValue(convexClient);
    querySpy.mockResolvedValue(pack);
    mutationSpy.mockResolvedValue(null);
  });

  it("returns 429 with Retry-After when /orders/create is rate limited", async () => {
    mockConvexServerCall.mockImplementation(async (path: string) => {
      if (path === "/users/deleted-email-status") return { deleted: false };
      if (path === "/orders/create") {
        throw Object.assign(new Error("Convex HTTP 429 at /orders/create"), {
          status: 429,
          retryAfter: 13,
        });
      }
      return { success: true };
    });

    const response = await POST(makeCheckoutRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("13");
    expect(await response.json()).toEqual({
      error: "Too Many Requests",
      code: "RATE_LIMITED",
      retryAfter: 13,
    });
  });

  it("passes a hashed guest checkout key instead of raw email or literal guest", async () => {
    mockConvexServerCall.mockImplementation(async (path: string) => {
      if (path === "/users/deleted-email-status") return { deleted: false };
      if (path === "/orders/create") {
        return { _id: "order_1", status: "pending" };
      }
      return { success: true };
    });
    const { createPayPalOrder } = await import("@mentorships/payments");
    vi.mocked(createPayPalOrder).mockResolvedValueOnce({
      orderId: "paypal_order_1",
      approvalUrl: "https://www.paypal.com/checkoutnow?token=paypal_order_1",
    });

    const response = await POST(makeCheckoutRequest());
    expect(response.status).toBe(200);
    const orderCreateCall = mockConvexServerCall.mock.calls.find(
      ([path]) => path === "/orders/create",
    );
    expect(orderCreateCall).toBeDefined();
    const payload: unknown = orderCreateCall?.[1];
    if (typeof payload !== "object" || payload === null) {
      throw new Error("Expected /orders/create payload object");
    }
    const rateLimitBuyerKey = Reflect.get(payload, "rateLimitBuyerKey");
    expect(typeof rateLimitBuyerKey).toBe("string");
    if (typeof rateLimitBuyerKey !== "string") {
      throw new Error("Expected hashed checkout buyer key");
    }
    expect(rateLimitBuyerKey).toMatch(/^checkout:guest:[a-f0-9]{64}$/);
    expect(rateLimitBuyerKey).not.toContain("student@example.test");
    expect(rateLimitBuyerKey).not.toBe("guest");
  });
});
