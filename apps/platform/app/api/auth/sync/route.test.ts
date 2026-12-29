import { beforeEach, describe, expect, it, vi } from "vitest";

const { authMock, getTokenMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  getTokenMock: vi.fn(),
}));
const { clerkClientMock, getUserMock, updateUserMetadataMock } = vi.hoisted(() => ({
  clerkClientMock: vi.fn(),
  getUserMock: vi.fn(),
  updateUserMetadataMock: vi.fn(),
}));
const { convexMutationMock, setAuthMock } = vi.hoisted(() => ({
  convexMutationMock: vi.fn(),
  setAuthMock: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: authMock,
  clerkClient: clerkClientMock,
}));
vi.mock("@/lib/convex", () => ({
  getConvexClient: () => ({
    setAuth: setAuthMock,
    mutation: convexMutationMock,
  }),
}));
vi.mock("@/lib/observability", () => ({
  reportError: vi.fn().mockResolvedValue(undefined),
}));

import { GET } from "./route";

function clerkUser(publicMetadata: Record<string, unknown> = {}) {
  return {
    firstName: "Admin",
    lastName: "User",
    publicMetadata,
  };
}

describe("GET /api/auth/sync", () => {
  beforeEach(() => {
    authMock.mockReset();
    getTokenMock.mockReset();
    clerkClientMock.mockReset();
    getUserMock.mockReset();
    updateUserMetadataMock.mockReset();
    convexMutationMock.mockReset();
    setAuthMock.mockReset();

    authMock.mockResolvedValue({ userId: "user_admin", getToken: getTokenMock });
    getTokenMock.mockResolvedValue("convex-token");
    clerkClientMock.mockResolvedValue({
      users: {
        getUser: getUserMock,
        updateUserMetadata: updateUserMetadataMock,
      },
    });
    updateUserMetadataMock.mockResolvedValue({});
    setAuthMock.mockReturnValue(undefined);
  });

  it("mirrors a Convex admin role into Clerk when metadata is missing", async () => {
    getUserMock.mockResolvedValue(clerkUser({}));
    convexMutationMock.mockResolvedValue({
      _id: "users_1",
      email: "admin@example.com",
      role: "admin",
    });

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.clerkRoleSynced).toBe(true);
    expect(updateUserMetadataMock).toHaveBeenCalledWith("user_admin", {
      publicMetadata: { role: "admin" },
    });
  });

  it("does not touch Clerk for a non-admin Convex user", async () => {
    getUserMock.mockResolvedValue(clerkUser({}));
    convexMutationMock.mockResolvedValue({
      _id: "users_1",
      email: "student@example.com",
      role: "student",
    });

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.clerkRoleSynced).toBe(false);
    expect(updateUserMetadataMock).not.toHaveBeenCalled();
  });

  it("mirrors a Convex admin even when Clerk still says student (promotion)", async () => {
    getUserMock.mockResolvedValue(clerkUser({ role: "student" }));
    convexMutationMock.mockResolvedValue({
      _id: "users_1",
      email: "admin@example.com",
      role: "admin",
    });

    const res = await GET();
    const body = await res.json();

    expect(body.clerkRoleSynced).toBe(true);
    expect(updateUserMetadataMock).toHaveBeenCalledWith("user_admin", {
      publicMetadata: { role: "admin" },
    });
  });

  it("is idempotent when Clerk already has the admin role", async () => {
    getUserMock.mockResolvedValue(clerkUser({ role: "admin" }));
    convexMutationMock.mockResolvedValue({
      _id: "users_1",
      email: "admin@example.com",
      role: "admin",
    });

    const res = await GET();
    const body = await res.json();

    expect(body.clerkRoleSynced).toBe(false);
    expect(updateUserMetadataMock).not.toHaveBeenCalled();
  });

  it("still returns the synced user when the Clerk metadata write fails", async () => {
    getUserMock.mockResolvedValue(clerkUser({}));
    convexMutationMock.mockResolvedValue({
      _id: "users_1",
      email: "admin@example.com",
      role: "admin",
    });
    updateUserMetadataMock.mockRejectedValue(new Error("clerk down"));

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.clerkRoleSynced).toBe(false);
    expect(body.user.role).toBe("admin");
  });

  it("forwards a valid browser timezone to syncUser (HUC-75)", async () => {
    getUserMock.mockResolvedValue(clerkUser({}));
    convexMutationMock.mockResolvedValue({
      _id: "users_1",
      email: "student@example.com",
      role: "student",
    });

    const res = await GET(
      new Request(
        "http://localhost/api/auth/sync?timeZone=America%2FNew_York"
      )
    );

    expect(res.status).toBe(200);
    expect(convexMutationMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ timeZone: "America/New_York" })
    );
  });

  it("ignores an invalid timezone query parameter", async () => {
    getUserMock.mockResolvedValue(clerkUser({}));
    convexMutationMock.mockResolvedValue({
      _id: "users_1",
      email: "student@example.com",
      role: "student",
    });

    const res = await GET(
      new Request("http://localhost/api/auth/sync?timeZone=Not%2FAZone")
    );

    expect(res.status).toBe(200);
    expect(convexMutationMock.mock.calls[0]?.[1]?.timeZone).toBeUndefined();
  });
});

describe("GET /api/auth/sync — deleted accounts", () => {
  beforeEach(() => {
    authMock.mockReset();
    getTokenMock.mockReset();
    clerkClientMock.mockReset();
    getUserMock.mockReset();
    updateUserMetadataMock.mockReset();
    convexMutationMock.mockReset();
    setAuthMock.mockReset();
    authMock.mockResolvedValue({ userId: "user_deleted", getToken: getTokenMock });
    getTokenMock.mockResolvedValue("convex-token");
    clerkClientMock.mockResolvedValue({
      users: { getUser: getUserMock, updateUserMetadata: updateUserMetadataMock },
    });
    setAuthMock.mockReturnValue(undefined);
    getUserMock.mockResolvedValue(clerkUser({ role: "student" }));
  });

  it("returns 403 when syncUser refuses a deleted account instead of resurrecting it", async () => {
    convexMutationMock.mockRejectedValue(
      new Error("Account has been deleted and cannot be restored by sync")
    );

    const res = await GET();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/deleted or inactive/i);
    expect(updateUserMetadataMock).not.toHaveBeenCalled();
  });
});
