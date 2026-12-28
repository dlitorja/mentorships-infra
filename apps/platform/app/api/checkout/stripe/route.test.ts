import { describe, it, expect, vi, beforeEach } from "vitest";
import { POST } from "./route";
import { makeRequest } from "tests/unit/api-route-utils";
import { getConvexClient } from "@/lib/convex";
import { stripe } from "@/lib/stripe";
import { convexServerCall } from "@/lib/convex-server-call";

vi.mock("@/lib/auth-helpers", () => ({
  isActiveUser: async () => true,
}));

vi.mock("@/lib/convex", () => ({
  getConvexClient: vi.fn(),
}));

vi.mock("@/lib/stripe", () => ({
  stripe: {
    checkout: {
      sessions: {
        create: vi.fn(),
      },
    },
    prices: {
      retrieve: vi.fn(),
    },
  },
}));

vi.mock("@/lib/clerk-magic-links", () => ({
  sendEmailLinkForUser: vi.fn(),
}));

vi.mock("@/lib/email", () => ({
  sendEmail: vi.fn(),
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

const mockGetConvexClient = vi.mocked(getConvexClient);
const mockStripeCheckoutCreate = vi.mocked(stripe.checkout.sessions.create);
const mockStripePricesRetrieve = vi.mocked(stripe.prices.retrieve);
const mockConvexServerCall = vi.mocked(convexServerCall);

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall: vi.fn(),
}));

const convexClient = {
  query: vi.fn(),
  mutation: vi.fn(),
};

const validBody = {
  packId: "pack_1",
  email: "student@example.com",
  fullName: "Student Name",
};

const pack = {
  _id: "pack_1",
  name: "5 Pack",
  price: "500.00",
  currency: "usd",
  stripePriceId: "price_123",
};

const order = {
  _id: "order_1",
  userId: "guest",
  status: "pending",
};

function makeCheckoutRequest(body: object = validBody) {
  return makeRequest({ method: "POST", url: "https://platform.test/api/checkout/stripe", body });
}

describe("POST /api/checkout/stripe", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConvexClient.mockReturnValue(convexClient);
    convexClient.query.mockResolvedValue(pack);
    convexClient.mutation.mockImplementation((api: any, args: any) => {
      if (args.provider) return order; // createOrder (no longer takes a status arg)
      if (args.status === "failed") return { ...order, status: "failed" }; // updateOrder
      return null;
    });
    mockConvexServerCall.mockImplementation(async (path: string) => {
      if (path === "/users/deleted-email-status") return { deleted: false };
      return order;
    });
    mockStripePricesRetrieve.mockResolvedValue({
      unit_amount: 50000,
      currency: "usd",
    });
    mockStripeCheckoutCreate.mockResolvedValue({
      url: "https://checkout.stripe.com/session_123",
    });
  });

  it("returns 400 for invalid request body", async () => {
    const response = await POST(makeCheckoutRequest({ packId: "" }));
    expect(response.status).toBe(400);
    const json = await response.json();
    expect(json.error).toBe("Invalid request");
  });

  it("returns 404 when pack is not found", async () => {
    convexClient.query.mockResolvedValueOnce(null);
    const response = await POST(makeCheckoutRequest());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Pack not found" });
  });

  it("returns 400 when pack has no stripe price id", async () => {
    convexClient.query.mockResolvedValueOnce({ ...pack, stripePriceId: null });
    const response = await POST(makeCheckoutRequest());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Stripe price ID not configured for this pack",
    });
  });

  it("returns 400 for guest checkout without email or full name", async () => {
    const response = await POST(makeCheckoutRequest({ packId: "pack_1" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Email and full name are required",
    });
  });

  it("refuses checkout when the Convex price and Stripe price disagree", async () => {
    mockStripePricesRetrieve.mockResolvedValueOnce({
      unit_amount: 45000,
      currency: "usd",
    });

    const response = await POST(makeCheckoutRequest());

    expect(response.status).toBe(409);
    expect(mockStripeCheckoutCreate).not.toHaveBeenCalled();
  });

  it("returns 403 for guest checkout whose email belongs to a deleted account", async () => {
    mockConvexServerCall.mockResolvedValueOnce({ deleted: true });
    const response = await POST(makeCheckoutRequest());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Account is inactive or deleted",
    });
    expect(mockStripeCheckoutCreate).not.toHaveBeenCalled();
  });

  it("creates Stripe checkout session for guest user", async () => {
    const response = await POST(makeCheckoutRequest());
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.url).toBe("https://checkout.stripe.com/session_123");
    expect(mockStripeCheckoutCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "payment",
        line_items: [{ price: "price_123", quantity: 1 }],
        metadata: expect.objectContaining({
          order_id: "order_1",
          pack_id: "pack_1",
        }),
      }),
      expect.objectContaining({
        idempotencyKey: "checkout-session:order_1",
      })
    );
  });

  it("creates Stripe checkout session for authenticated user", async () => {
    const { auth } = await import("@clerk/nextjs/server");
    vi.mocked(auth).mockResolvedValueOnce({ userId: "clerk_user_123" });

    const response = await POST(makeCheckoutRequest());
    expect(response.status).toBe(200);
    expect(mockStripeCheckoutCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ user_id: "clerk_user_123" }),
      }),
      expect.objectContaining({
        idempotencyKey: expect.stringContaining("checkout-session:"),
      })
    );
  });

  it("applies promotion code when provided", async () => {
    const response = await POST(makeCheckoutRequest({ ...validBody, promotionCode: "PROMO50" }));
    expect(response.status).toBe(200);
    const sessionParams = mockStripeCheckoutCreate.mock.calls[0][0];
    expect(sessionParams.discounts).toEqual([{ promotion_code: "PROMO50" }]);
    expect(sessionParams.allow_promotion_codes).toBe(false);
  });

  it("returns 429 with Retry-After when /orders/create is rate limited", async () => {
    mockConvexServerCall.mockImplementation(async (path: string) => {
      if (path === "/users/deleted-email-status") return { deleted: false };
      if (path === "/orders/create") {
        throw Object.assign(new Error("Convex HTTP 429 at /orders/create"), {
          status: 429,
          retryAfter: 11,
        });
      }
      return order;
    });

    const response = await POST(makeCheckoutRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("11");
    expect(await response.json()).toEqual({
      error: "Too Many Requests",
      code: "RATE_LIMITED",
      retryAfter: 11,
    });
    expect(mockStripeCheckoutCreate).not.toHaveBeenCalled();
  });

  it("returns 500 when Stripe session creation fails", async () => {
    mockStripeCheckoutCreate.mockRejectedValueOnce(new Error("Stripe error"));
    const response = await POST(makeCheckoutRequest());
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Checkout failed" });
    expect(convexClient.mutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: "order_1",
        status: "failed",
        failureMessage: "Stripe error",
      })
    );
  });
});
