import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConvexError } from "convex/values";
import { makeRequest } from "tests/unit/api-route-utils";

const mockMutation = vi.fn();

vi.mock("@/lib/auth-helpers", () => ({
  requireRoleForApi: vi.fn(async () => "admin"),
}));

vi.mock("@/lib/errors", () => ({
  isUnauthorizedError: (error: unknown) =>
    error instanceof Error && error.message.includes("Unauthorized"),
  isForbiddenError: (error: unknown) =>
    error instanceof Error && error.message.includes("Forbidden"),
}));

vi.mock("@/lib/convex", () => ({
  getConvexClient: vi.fn(() => ({
    setAuth: vi.fn(),
    mutation: mockMutation,
  })),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(async () => ({
    getToken: vi.fn(async () => "convex-token"),
  })),
}));

const { PATCH } = await import("./route");

const PACK_ID = "pack_1";
const EXPIRES_AT = Date.UTC(2026, 11, 4);

function request(overrides: Record<string, unknown> = {}) {
  return makeRequest({
    method: "PATCH",
    url: `https://platform.test/api/admin/packs/${PACK_ID}`,
    body: {
      totalSessions: 4,
      remainingSessions: 2,
      expiresAt: "2026-12-04",
      expectedTotalSessions: 4,
      expectedRemainingSessions: 2,
      expectedExpiresAt: EXPIRES_AT,
      reason: "Student requested an extension",
      ...overrides,
    },
  });
}

function context() {
  return { params: Promise.resolve({ packId: PACK_ID }) };
}

describe("PATCH /api/admin/packs/[packId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMutation.mockResolvedValue({ _id: PACK_ID });
  });

  it("translates a date-only input to UTC midnight and returns success", async () => {
    const response = await PATCH(request(), context());
    expect(response.status).toBe(200);
    expect(mockMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: PACK_ID,
        expiresAt: EXPIRES_AT,
        expectedExpiresAt: EXPIRES_AT,
        reason: "Student requested an extension",
      })
    );
  });

  it("maps an optimistic-concurrency conflict to 409", async () => {
    mockMutation.mockRejectedValueOnce(
      new ConvexError({
        code: "SESSION_PACK_EDIT_CONFLICT",
        message: "Session pack changed before the edit could be applied",
      })
    );

    const response = await PATCH(request(), context());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "SESSION_PACK_EDIT_CONFLICT",
    });
  });

  it("maps invalid values to 400", async () => {
    mockMutation.mockRejectedValueOnce(
      new ConvexError({
        code: "SESSION_PACK_INVALID_VALUE",
        message: "Remaining cannot exceed total",
      })
    );

    const response = await PATCH(request(), context());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "SESSION_PACK_INVALID_VALUE",
    });
  });

  it("maps a missing reason to 422", async () => {
    mockMutation.mockRejectedValueOnce(
      new ConvexError({
        code: "SESSION_PACK_REASON_REQUIRED",
        message: "A reason of at least 3 characters is required",
      })
    );

    const response = await PATCH(request(), context());
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      code: "SESSION_PACK_REASON_REQUIRED",
    });
  });

  it("maps a refunded pack to 409", async () => {
    mockMutation.mockRejectedValueOnce(
      new ConvexError({
        code: "SESSION_PACK_REFUNDED",
        message: "Refunded packs cannot be edited",
      })
    );

    const response = await PATCH(request(), context());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "SESSION_PACK_REFUNDED",
    });
  });

  it("maps a released-seat refusal to 409", async () => {
    mockMutation.mockRejectedValueOnce(
      new ConvexError({
        code: "SESSION_PACK_SEAT_RELEASED",
        message:
          "This pack's seat was released when it expired. Create a new pack or re-reserve a seat instead of adding sessions here.",
      })
    );

    const response = await PATCH(request(), context());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "SESSION_PACK_SEAT_RELEASED",
    });
  });

  it("rejects remaining greater than total before calling Convex", async () => {
    const response = await PATCH(
      request({ remainingSessions: 5, totalSessions: 4 }),
      context()
    );
    expect(response.status).toBe(400);
    expect(mockMutation).not.toHaveBeenCalled();
  });
});
