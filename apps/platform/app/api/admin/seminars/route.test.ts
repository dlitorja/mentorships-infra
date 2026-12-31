import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest } from "tests/unit/api-route-utils";
import { GET, POST } from "./route";

vi.mock("@/lib/auth-helpers", () => ({
  requireRoleForApi: vi.fn(),
}));
vi.mock("@/lib/convex", () => ({
  getAuthenticatedConvexClient: vi.fn(),
}));

const { requireRoleForApi } = await import("@/lib/auth-helpers");
const { getAuthenticatedConvexClient } = await import("@/lib/convex");
const mockRequire = vi.mocked(requireRoleForApi);
const mockGetConvex = vi.mocked(getAuthenticatedConvexClient);
const originalFlag = process.env.SEMINAR_MVP_ENABLED;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.SEMINAR_MVP_ENABLED = "true";
  mockRequire.mockResolvedValue({ id: "admin_1", role: "admin" });
});

afterEach(() => {
  if (originalFlag === undefined) delete process.env.SEMINAR_MVP_ENABLED;
  else process.env.SEMINAR_MVP_ENABLED = originalFlag;
});

describe("/api/admin/seminars", () => {
  it("returns 404 when feature flag is off", async () => {
    delete process.env.SEMINAR_MVP_ENABLED;
    const res = await GET(makeRequest({ url: "https://platform.test/api/admin/seminars" }));
    expect(res.status).toBe(404);
    expect(mockRequire).not.toHaveBeenCalled();
  });

  it("lists paginated seminars for admins", async () => {
    const query = vi.fn().mockResolvedValue({
      page: [
        {
          id: "sem_1",
          slug: "neil-gray-january",
          title: "Neil Gray January Seminar",
          status: "draft",
          capacity: 150,
          registeredCount: 0,
          remainingCapacity: 150,
        },
      ],
      continueCursor: null,
      isDone: true,
    });
    mockGetConvex.mockResolvedValue({ query } as never);
    const res = await GET(makeRequest({ url: "https://platform.test/api/admin/seminars?numItems=20" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[]; isDone: boolean };
    expect(body.items).toHaveLength(1);
    expect(body.isDone).toBe(true);
    expect(query).toHaveBeenCalledWith(
      expect.anything(),
      { paginationOpts: { numItems: 20, cursor: null } }
    );
  });

  it("creates a seminar with validated input", async () => {
    const mutation = vi.fn().mockResolvedValue({
      _id: "sem_1",
      slug: "neil-gray-january",
      title: "Neil Gray January Seminar",
      description: "Live seminar",
      hostName: "Neil Gray",
      startAt: 1893456000000,
      endAt: null,
      timezone: "UTC",
      capacity: 150,
      status: "published",
      createdAt: 123,
    });
    mockGetConvex.mockResolvedValue({ mutation } as never);
    const res = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/admin/seminars",
        body: {
          title: "Neil Gray January Seminar",
          slug: "neil-gray-january",
          hostName: "Neil Gray",
          startAt: "2030-01-01T18:00:00.000Z",
          capacity: 150,
          status: "published",
        },
      })
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { item: { id: string; slug: string } };
    expect(body.item).toMatchObject({ id: "sem_1", slug: "neil-gray-january" });
    expect(mutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        title: "Neil Gray January Seminar",
        slug: "neil-gray-january",
        capacity: 150,
        startAt: Date.parse("2030-01-01T18:00:00.000Z"),
      })
    );
  });

  it("rejects invalid input and maps forbidden/conflict errors", async () => {
    const bad = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/admin/seminars",
        body: { title: "", capacity: 500, startAt: "bad" },
      })
    );
    expect(bad.status).toBe(400);

    const { ForbiddenError } = await import("@/lib/errors");
    mockRequire.mockRejectedValueOnce(new ForbiddenError("Admin role required"));
    const forbidden = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/admin/seminars",
        body: { title: "X", startAt: "2030-01-01T18:00:00.000Z", capacity: 100 },
      })
    );
    expect(forbidden.status).toBe(403);

    const conflictMutation = vi.fn().mockRejectedValue(new Error("Seminar slug already exists"));
    mockGetConvex.mockResolvedValue({ mutation: conflictMutation } as never);
    const conflict = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/admin/seminars",
        body: { title: "X", startAt: "2030-01-01T18:00:00.000Z", capacity: 100 },
      })
    );
    expect(conflict.status).toBe(409);

    const disabledMutation = vi.fn().mockRejectedValue(new Error("Seminar MVP is disabled"));
    mockGetConvex.mockResolvedValue({ mutation: disabledMutation } as never);
    const disabled = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/admin/seminars",
        body: { title: "X", startAt: "2030-01-01T18:00:00.000Z", capacity: 100 },
      })
    );
    expect(disabled.status).toBe(404);
  });
});
