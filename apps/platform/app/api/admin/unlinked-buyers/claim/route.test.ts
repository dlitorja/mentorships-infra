import { beforeEach, describe, expect, it, vi } from "vitest";

const { requireRoleMock } = vi.hoisted(() => ({ requireRoleMock: vi.fn() }));
const { findClerkUserMock } = vi.hoisted(() => ({ findClerkUserMock: vi.fn() }));
const { createSignInUrlMock } = vi.hoisted(() => ({
  createSignInUrlMock: vi.fn(),
}));
const { invitationMock } = vi.hoisted(() => ({ invitationMock: vi.fn() }));
const { sendEmailMock, getBaseUrlMock } = vi.hoisted(() => ({
  sendEmailMock: vi.fn(),
  getBaseUrlMock: vi.fn(),
}));
const { rateLimitMock } = vi.hoisted(() => ({ rateLimitMock: vi.fn() }));

vi.mock("@/lib/auth-helpers", () => ({ requireRoleForApi: requireRoleMock }));
vi.mock("@/inngest/functions/payments-helpers", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/inngest/functions/payments-helpers")
    >();
  return { ...actual, findClerkUserIdByEmail: findClerkUserMock };
});
vi.mock("@/lib/clerk-magic-links", () => ({
  createSignInUrlForUser: createSignInUrlMock,
}));
vi.mock("@/lib/clerk-invitations", () => ({
  createStudentClerkInvitation: invitationMock,
}));
vi.mock("@/lib/email", () => ({
  sendEmail: sendEmailMock,
  getBaseUrl: getBaseUrlMock,
}));
vi.mock("@/lib/ratelimit", () => ({ protectWithRateLimit: rateLimitMock }));
vi.mock("@/lib/observability", () => ({
  reportError: vi.fn().mockResolvedValue(undefined),
}));

import { POST } from "./route";

function request(body: unknown) {
  return new Request("https://example.com/api/admin/unlinked-buyers/claim", {
    method: "POST",
    body: JSON.stringify(body),
  }) as never;
}

describe("POST /api/admin/unlinked-buyers/claim", () => {
  beforeEach(() => {
    requireRoleMock.mockReset();
    requireRoleMock.mockResolvedValue({ id: "admin", role: "admin" });
    findClerkUserMock.mockReset();
    createSignInUrlMock.mockReset();
    invitationMock.mockReset();
    sendEmailMock.mockReset();
    getBaseUrlMock.mockReset();
    getBaseUrlMock.mockReturnValue("https://example.com");
    rateLimitMock.mockReset();
    rateLimitMock.mockResolvedValue(null);
  });

  it("emails a sign-in link when the address already has an account", async () => {
    findClerkUserMock.mockResolvedValue("user_buyer");
    createSignInUrlMock.mockResolvedValue({
      ok: true,
      url: "https://clerk.example/sign-in?token=abc",
    });
    sendEmailMock.mockResolvedValue({ ok: true, id: "email_1" });

    const res = await POST(request({ email: "buyer@example.com" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, mode: "signin" });
    expect(sendEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "buyer@example.com",
        subject: "Your mentorship sessions are ready",
      })
    );
    expect(invitationMock).not.toHaveBeenCalled();
  });

  it("sends an invitation when the buyer never signed up", async () => {
    findClerkUserMock.mockResolvedValue(null);
    invitationMock.mockResolvedValue({ success: true, invitationId: "inv_1" });

    const res = await POST(request({ email: "buyer@example.com" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ ok: true, mode: "invitation" });
    expect(invitationMock).toHaveBeenCalledWith({
      emailAddress: "buyer@example.com",
      redirectUrl: "https://example.com/sign-up-redirect",
      ignoreExisting: true,
    });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("reports a failed email send without claiming success", async () => {
    findClerkUserMock.mockResolvedValue("user_buyer");
    createSignInUrlMock.mockResolvedValue({
      ok: true,
      url: "https://clerk.example/sign-in?token=abc",
    });
    sendEmailMock.mockResolvedValue({ ok: false, error: "provider down" });

    const res = await POST(request({ email: "buyer@example.com" }));
    expect(res.status).toBe(502);
  });

  it("returns the rate-limit response when limited", async () => {
    const limited = new Response(JSON.stringify({ error: "limited" }), {
      status: 429,
    });
    rateLimitMock.mockResolvedValue(limited);

    const res = await POST(request({ email: "buyer@example.com" }));
    expect(res.status).toBe(429);
    expect(findClerkUserMock).not.toHaveBeenCalled();
  });
});
