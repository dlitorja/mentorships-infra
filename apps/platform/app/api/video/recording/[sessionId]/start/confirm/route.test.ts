import { describe, it, expect, vi, beforeEach } from "vitest";
import { ConvexError } from "convex/values";
import { POST } from "./route";
import { makeRequest } from "tests/unit/api-route-utils";

vi.mock("@/lib/auth-helpers", () => ({
  isActiveUser: async () => true,
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(),
}));

vi.mock("convex/nextjs", () => ({
  fetchMutation: vi.fn(),
}));

vi.mock("@/lib/observability", () => ({
  reportError: vi.fn(),
}));

const { auth } = await import("@clerk/nextjs/server");
const { fetchMutation } = await import("convex/nextjs");

const mockAuth = vi.mocked(auth);
const mockFetchMutation = vi.mocked(fetchMutation);

function authFixture(value: Partial<Awaited<ReturnType<typeof auth>>>) {
  return value as Awaited<ReturnType<typeof auth>>;
}

function mockAuthenticated(): void {
  mockAuth.mockResolvedValue(
    authFixture({
      userId: "clerk_instructor_1",
      getToken: vi.fn().mockResolvedValue("convex-token"),
    })
  );
}

function confirmRequest(body: object): ReturnType<typeof makeRequest> {
  return makeRequest({
    method: "POST",
    url: "https://platform.test/api/video/recording/sessions_1/start/confirm",
    body,
  });
}

const params = Promise.resolve({ sessionId: "sessions_1" });

describe("POST /api/video/recording/[sessionId]/start/confirm", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockAuthenticated();
    mockFetchMutation.mockResolvedValue({ confirmed: true });
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue(authFixture({ userId: null }));

    const res = await POST(confirmRequest({ startedAt: 123 }), { params });

    expect(res.status).toBe(401);
    expect(mockFetchMutation).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid session id or body", async () => {
    const badId = await POST(confirmRequest({ startedAt: 123 }), {
      params: Promise.resolve({ sessionId: "bad" }),
    });
    expect(badId.status).toBe(400);

    const badBody = await POST(confirmRequest({ startedAt: "nope" }), {
      params,
    });
    expect(badBody.status).toBe(400);
    expect(mockFetchMutation).not.toHaveBeenCalled();
  });

  it("confirms the exact pending claim", async () => {
    const res = await POST(confirmRequest({ startedAt: 1_700_000_000_000 }), {
      params,
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ confirmed: true });
    expect(mockFetchMutation).toHaveBeenCalledWith(
      expect.anything(),
      { sessionId: "sessions_1", startedAt: 1_700_000_000_000 },
      { token: "convex-token" }
    );
  });

  it("passes autoStarted through when adopting an auto-started recording", async () => {
    const res = await POST(
      confirmRequest({ startedAt: 1_700_000_000_000, autoStarted: true }),
      { params }
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ confirmed: true });
    expect(mockFetchMutation).toHaveBeenCalledWith(
      expect.anything(),
      {
        sessionId: "sessions_1",
        startedAt: 1_700_000_000_000,
        autoStarted: true,
      },
      { token: "convex-token" }
    );
  });

  it("reports a taken-over claim as unconfirmed", async () => {
    mockFetchMutation.mockResolvedValue({ confirmed: false });

    const res = await POST(confirmRequest({ startedAt: 123 }), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ confirmed: false });
  });

  it("returns 403 when a non-instructor tries to confirm", async () => {
    mockFetchMutation.mockRejectedValue(
      new ConvexError({ code: "VIDEO_FORBIDDEN_NOT_INSTRUCTOR" })
    );

    const res = await POST(confirmRequest({ startedAt: 123 }), { params });

    expect(res.status).toBe(403);
  });
});
