import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRoleForApi: vi.fn(),
  auth: vi.fn(),
  getUser: vi.fn(),
  convexServerCall: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireRoleForApi: mocks.requireRoleForApi,
}));
vi.mock("@clerk/nextjs/server", () => ({
  auth: mocks.auth,
  clerkClient: async () => ({ users: { getUser: mocks.getUser } }),
}));
vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall: mocks.convexServerCall,
}));

import { POST } from "./route";

function clerkUser(email: string | null) {
  return {
    emailAddresses: email
      ? [{ id: "em_1", emailAddress: email }]
      : [],
    primaryEmailAddressId: email ? "em_1" : null,
  };
}

describe("POST /api/admin/convex/seed-role", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireRoleForApi.mockResolvedValue(undefined);
    mocks.auth.mockResolvedValue({ userId: "user_admin" });
    mocks.getUser.mockResolvedValue(clerkUser("Admin@Example.com"));
    mocks.convexServerCall.mockResolvedValue({ _id: "users_1", role: "admin" });
  });

  it("refuses an unauthenticated caller", async () => {
    mocks.auth.mockResolvedValue({ userId: null });
    const res = await POST();
    expect(res.status).toBe(401);
    expect(mocks.convexServerCall).not.toHaveBeenCalled();
  });

  it("refuses a caller without the admin role", async () => {
    const { ForbiddenError } = await import("@/lib/errors");
    mocks.requireRoleForApi.mockRejectedValue(new ForbiddenError("Forbidden"));
    const res = await POST();
    expect(res.status).toBe(403);
    expect(mocks.convexServerCall).not.toHaveBeenCalled();
  });

  it("refuses bootstrap when Clerk cannot resolve an email", async () => {
    mocks.getUser.mockResolvedValue(clerkUser(null));
    const res = await POST();
    expect(res.status).toBe(502);
    expect(mocks.convexServerCall).not.toHaveBeenCalled();
  });

  it("returns 502 when the Clerk lookup itself rejects", async () => {
    mocks.getUser.mockRejectedValue(new Error("clerk unavailable"));
    const res = await POST();
    expect(res.status).toBe(502);
    expect(mocks.convexServerCall).not.toHaveBeenCalled();
  });

  it("returns 409 when a users row already exists", async () => {
    mocks.convexServerCall.mockRejectedValue(
      new Error("Convex HTTP 409 at /users/bootstrap-admin-role: Refusing bootstrap: a users row already exists")
    );
    const res = await POST();
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining("Refusing bootstrap"),
    });
  });

  it("bootstraps with the normalized Clerk email and returns the admin row", async () => {
    const res = await POST();
    expect(res.status).toBe(200);
    expect(mocks.requireRoleForApi).toHaveBeenCalledWith("admin", {
      skipConvexAdminCheck: true,
    });
    expect(mocks.convexServerCall).toHaveBeenCalledWith(
      "/users/bootstrap-admin-role",
      expect.objectContaining({
        userId: "user_admin",
        actorId: "user_admin",
        email: "Admin@Example.com",
      })
    );
    await expect(res.json()).resolves.toMatchObject({
      success: true,
      user: { id: "users_1", role: "admin" },
    });
  });
});
