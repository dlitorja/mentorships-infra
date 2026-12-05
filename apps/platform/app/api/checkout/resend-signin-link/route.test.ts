import { beforeEach, describe, expect, it, vi } from "vitest";

const { convexServerCallMock } = vi.hoisted(() => ({
  convexServerCallMock: vi.fn(),
}));
const { findClerkUserMock } = vi.hoisted(() => ({ findClerkUserMock: vi.fn() }));
const { createSignInUrlMock, resolveClerkClientMock } = vi.hoisted(() => ({
  createSignInUrlMock: vi.fn(),
  resolveClerkClientMock: vi.fn(),
}));
const { sendEmailMock, getBaseUrlMock } = vi.hoisted(() => ({
  sendEmailMock: vi.fn(),
  getBaseUrlMock: vi.fn(),
}));

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall: convexServerCallMock,
}));
vi.mock("@/lib/ratelimit", () => ({
  protectWithRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/clerk-magic-links", () => ({
  resolveClerkClient: resolveClerkClientMock,
  createSignInUrlForUser: createSignInUrlMock,
}));
vi.mock("@/inngest/functions/payments-helpers", () => ({
  findClerkUserIdByEmail: findClerkUserMock,
}));
vi.mock("@/lib/email", () => ({
  sendEmail: sendEmailMock,
  getBaseUrl: getBaseUrlMock,
}));
vi.mock("@/lib/observability", () => ({
  reportError: vi.fn().mockResolvedValue(undefined),
}));

import { POST } from "./route";

function request(body: unknown): Request {
  return new Request("http://localhost/api/checkout/resend-signin-link", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/checkout/resend-signin-link", () => {
  beforeEach(() => {
    convexServerCallMock.mockReset();
    findClerkUserMock.mockReset();
    createSignInUrlMock.mockReset();
    resolveClerkClientMock.mockReset();
    sendEmailMock.mockReset();
    getBaseUrlMock.mockReset();
    getBaseUrlMock.mockReturnValue("https://example.com");
  });

  it("sends a fresh link to the matching email-order owner", async () => {
    convexServerCallMock.mockImplementation(async (path: string) => {
      if (path === "/orders/get-by-id-internal") {
        return {
          _id: "orders_1",
          userId: "email:buyer@example.com",
          status: "paid",
        };
      }
      return { updated: true };
    });
    findClerkUserMock.mockResolvedValue("user_1");
    createSignInUrlMock.mockResolvedValue({
      ok: true,
      url: "https://clerk.example/ticket",
    });
    sendEmailMock.mockResolvedValue({ ok: true, id: "email_1" });

    const res = await POST(
      request({ orderId: "orders_1", email: "Buyer@Example.com" }) as any
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(convexServerCallMock).toHaveBeenCalledWith(
      "/orders/set-sign-in-link-status",
      expect.objectContaining({ id: "orders_1", status: "sent" })
    );
  });

  it("does nothing when the email does not own the order", async () => {
    convexServerCallMock.mockResolvedValueOnce({
      _id: "orders_1",
      userId: "email:owner@example.com",
      status: "paid",
    });

    const res = await POST(
      request({ orderId: "orders_1", email: "attacker@example.com" }) as any
    );

    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("does not send when no Clerk account exists for a guest email", async () => {
    convexServerCallMock.mockResolvedValueOnce({
      _id: "orders_1",
      userId: "email:guest@example.com",
      status: "paid",
    });
    findClerkUserMock.mockResolvedValue(null);

    const res = await POST(
      request({ orderId: "orders_1", email: "guest@example.com" }) as any
    );

    expect(res.status).toBe(200);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});
