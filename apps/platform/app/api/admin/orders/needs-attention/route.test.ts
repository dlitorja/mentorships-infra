import { describe, it, expect, vi, beforeEach } from "vitest";
import { GET } from "./route";

vi.mock("@/lib/convex", () => ({
  getAuthenticatedConvexClient: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireRoleForApi: vi.fn(async () => undefined),
}));

import { getAuthenticatedConvexClient } from "@/lib/convex";
import { requireRoleForApi } from "@/lib/auth-helpers";

const mockGetClient = vi.mocked(getAuthenticatedConvexClient);
const mockRequireRole = vi.mocked(requireRoleForApi);

/**
 * The banner is the only surface that makes "paid but no pack" visible. It must
 * pass the query result through unchanged and refuse non-admins.
 */
describe("GET /api/admin/orders/needs-attention", () => {
  const query = vi.fn();

  beforeEach(() => {
    query.mockReset();
    mockGetClient.mockReset();
    mockGetClient.mockResolvedValue({ query } as never);
    mockRequireRole.mockReset();
    mockRequireRole.mockResolvedValue(undefined as never);
  });

  it("returns the paid orders that need attention", async () => {
    const items = [
      {
        id: "orders_1",
        userId: "user_buyer",
        provider: "paypal",
        totalAmount: "20.00",
        currency: "usd",
        productId: "products_1",
        providerOrderId: "PAYPAL-1",
        fulfilmentState: "failed",
        fulfilmentError: "Product not found",
        createdAt: Date.now(),
      },
    ];
    query.mockResolvedValue(items);

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ items });
  });

  it("forbids a caller without the admin role", async () => {
    mockRequireRole.mockRejectedValue(new Error("Forbidden"));

    const res = await GET();

    expect(res.status).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });
});
