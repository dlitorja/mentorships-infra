import { beforeEach, describe, expect, it, vi } from "vitest";

const { convexServerCallMock } = vi.hoisted(() => ({
  convexServerCallMock: vi.fn(),
}));
const { requireRoleMock } = vi.hoisted(() => ({ requireRoleMock: vi.fn() }));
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
vi.mock("@/lib/auth-helpers", () => ({ requireRoleForApi: requireRoleMock }));
vi.mock("@/lib/clerk-magic-links", () => ({
  resolveClerkClient: resolveClerkClientMock,
  createSignInUrlForUser: createSignInUrlMock,
}));
vi.mock("@/inngest/functions/payments-helpers", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/inngest/functions/payments-helpers")
    >();
  return { ...actual, findClerkUserIdByEmail: findClerkUserMock };
});
vi.mock("@/lib/email", () => ({
  sendEmail: sendEmailMock,
  getBaseUrl: getBaseUrlMock,
}));
vi.mock("@/lib/observability", () => ({
  reportError: vi.fn().mockResolvedValue(undefined),
}));

import { POST } from "./route";

const params = Promise.resolve({ id: "orders_1" });

describe("POST /api/admin/orders/[id]/resend-confirmation", () => {
  beforeEach(() => {
    convexServerCallMock.mockReset();
    requireRoleMock.mockReset();
    requireRoleMock.mockResolvedValue({ id: "admin", role: "admin" });
    findClerkUserMock.mockReset();
    createSignInUrlMock.mockReset();
    resolveClerkClientMock.mockReset();
    sendEmailMock.mockReset();
    getBaseUrlMock.mockReset();
    getBaseUrlMock.mockReturnValue("https://example.com");
  });

  it("re-sends the confirmation for a paid guest order", async () => {
    convexServerCallMock.mockImplementation(
      async (path: string, _args: any) => {
        if (path === "/orders/get-by-id-internal") {
          return {
            _id: "orders_1",
            userId: "email:buyer@example.com",
            status: "paid",
            totalAmount: "20.00",
            currency: "usd",
            provider: "stripe",
            providerOrderId: "cs_test_1",
            productSnapshot: {
              sessionsPerPack: 3,
              instructorId: "instructors_1",
            },
          };
        }
        if (path === "/instructors/get-name-by-id") return "Grace";
        return { updated: true };
      }
    );
    findClerkUserMock.mockResolvedValue("user_1");
    createSignInUrlMock.mockResolvedValue({
      ok: true,
      url: "https://clerk.example/ticket",
    });
    sendEmailMock.mockResolvedValue({ ok: true, id: "email_1" });

    const res = await POST({} as any, { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ sent: true });
    expect(sendEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "buyer@example.com",
        subject: "Your mentorship purchase is confirmed",
      })
    );
    expect(convexServerCallMock).toHaveBeenCalledWith(
      "/orders/set-sign-in-link-status",
      expect.objectContaining({ id: "orders_1", status: "sent" })
    );
  });

  it("refuses a non-paid order", async () => {
    convexServerCallMock.mockResolvedValueOnce({
      _id: "orders_1",
      userId: "email:buyer@example.com",
      status: "pending",
    });

    const res = await POST({} as any, { params });

    expect(res.status).toBe(409);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("forbids a non-admin", async () => {
    requireRoleMock.mockRejectedValue(new Error("Forbidden"));

    const res = await POST({} as any, { params });

    expect(res.status).toBe(403);
  });
});
