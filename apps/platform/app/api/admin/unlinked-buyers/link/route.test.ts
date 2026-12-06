import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConvexError } from "convex/values";

const { convexMock } = vi.hoisted(() => ({
  convexMock: { mutation: vi.fn(), query: vi.fn() },
}));
const { requireRoleMock } = vi.hoisted(() => ({ requireRoleMock: vi.fn() }));
const { findClerkUserMock } = vi.hoisted(() => ({ findClerkUserMock: vi.fn() }));

vi.mock("@/lib/convex", () => ({
  getAuthenticatedConvexClient: vi.fn().mockResolvedValue(convexMock),
}));
vi.mock("@/lib/auth-helpers", () => ({ requireRoleForApi: requireRoleMock }));
vi.mock("@/inngest/functions/payments-helpers", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/inngest/functions/payments-helpers")
    >();
  return { ...actual, findClerkUserIdByEmail: findClerkUserMock };
});

import { POST } from "./route";

function request(body: unknown) {
  return new Request("https://example.com/api/admin/unlinked-buyers/link", {
    method: "POST",
    body: JSON.stringify(body),
  }) as never;
}

describe("POST /api/admin/unlinked-buyers/link", () => {
  beforeEach(() => {
    convexMock.mutation.mockReset();
    requireRoleMock.mockReset();
    requireRoleMock.mockResolvedValue({ id: "admin", role: "admin" });
    findClerkUserMock.mockReset();
  });

  it("links the placeholder to the account that owns the address", async () => {
    findClerkUserMock.mockResolvedValue("user_buyer");
    convexMock.mutation.mockResolvedValue({
      sessionPacks: 2,
      seatReservations: 1,
      workspaces: 1,
    });

    const res = await POST(request({ email: "Buyer@Example.com" }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      email: "buyer@example.com",
      clerkUserId: "user_buyer",
      linked: { sessionPacks: 2, seatReservations: 1, workspaces: 1 },
    });
    expect(convexMock.mutation).toHaveBeenCalledWith(expect.anything(), {
      email: "buyer@example.com",
      clerkUserId: "user_buyer",
    });
  });

  it("refuses when no Clerk account owns the address", async () => {
    findClerkUserMock.mockResolvedValue(null);

    const res = await POST(request({ email: "buyer@example.com" }));
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("no_account");
    expect(convexMock.mutation).not.toHaveBeenCalled();
  });

  it("maps a not-yet-synced account to a 409", async () => {
    findClerkUserMock.mockResolvedValue("user_invited");
    convexMock.mutation.mockRejectedValue(
      new Error("ACCOUNT_NOT_SYNCED: that account has not signed in yet")
    );

    const res = await POST(request({ email: "buyer@example.com" }));
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("account_not_synced");
  });

  it("maps structured ConvexError data from production", async () => {
    findClerkUserMock.mockResolvedValue("user_invited");
    convexMock.mutation.mockRejectedValue(
      new ConvexError({
        code: "ACCOUNT_NOT_SYNCED",
        message:
          "That account has not signed in yet, so ownership cannot be confirmed.",
      })
    );

    const res = await POST(request({ email: "buyer@example.com" }));
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toEqual({
      error:
        "That account has not signed in yet, so ownership cannot be confirmed.",
      code: "account_not_synced",
    });
  });

  it("maps the structured email-mismatch refusal", async () => {
    findClerkUserMock.mockResolvedValue("user_other");
    convexMock.mutation.mockRejectedValue(
      new ConvexError({
        code: "EMAIL_MISMATCH",
        message: "Refusing to link: that account uses a different email address.",
      })
    );

    const res = await POST(request({ email: "buyer@example.com" }));
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toEqual({
      error: "Refusing to link: that account uses a different email address.",
      code: "email_mismatch",
    });
  });

  it("rejects an invalid email", async () => {
    const res = await POST(request({ email: "not-an-email" }));
    expect(res.status).toBe(400);
  });
});
