import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { POST } from "./route";
import { makeRequest } from "tests/unit/api-route-utils";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { tasks } from "@trigger.dev/sdk";
import {
  SESSION_CHANGE_CUTOFF_ERROR_CODE,
  SESSION_CHANGE_CUTOFF_MESSAGE,
} from "@/lib/neetocal/session-change-cutoff";
import {
  NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV,
  NEETOCAL_EMAIL_SUPPRESSION_ENV,
} from "@/lib/neetocal/email-suppression";

vi.mock("@/lib/auth-helpers", () => ({
  requireRoleForApi: vi.fn(() => ({ id: "user_123" })),
}));

vi.mock("@/lib/errors", () => ({
  isUnauthorizedError: (error: unknown) =>
    error instanceof Error && error.message.includes("Unauthorized"),
  isForbiddenError: (error: unknown) =>
    error instanceof Error && error.message.includes("Forbidden"),
}));

vi.mock("@/lib/convex", () => ({
  getAuthenticatedConvexClient: vi.fn(),
}));

vi.mock("@trigger.dev/sdk", () => ({
  tasks: {
    trigger: vi.fn(),
  },
}));

const convexClient = {
  query: vi.fn(),
  mutation: vi.fn(),
};

type QueryArgs = {
  id?: string;
  userId?: string;
  sessionId?: string;
};

const mockGetAuthenticatedConvexClient = vi.mocked(getAuthenticatedConvexClient);
const mockTasksTrigger = vi.mocked(tasks.trigger);

const session = {
  _id: "session_1",
  instructorId: "instructor_1",
  studentId: "student_1",
  scheduledAt: Date.now() + 72 * 60 * 60 * 1000,
  status: "scheduled",
};

const instructor = { _id: "instructor_1", name: "Instructor Name" };
const studentUser = {
  email: "student@example.com",
  firstName: "Student",
  lastName: "Name",
  timeZone: "America/New_York",
};

function makeCancelRequest(body: object, sessionId: string = "session_1") {
  return {
    request: makeRequest({
      method: "POST",
      url: `https://platform.test/api/sessions/${sessionId}/cancel`,
      body,
    }),
    params: Promise.resolve({ sessionId }),
  };
}

describe("POST /api/sessions/[sessionId]/cancel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "");
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV, "");
    mockGetAuthenticatedConvexClient.mockResolvedValue(convexClient);
    convexClient.query.mockImplementation((_api: unknown, args: QueryArgs) => {
      if (args.id === "session_1") return session;
      if (args.userId === "user_123") return instructor;
      if (args.userId === "student_1") return studentUser;
      return null;
    });
    convexClient.mutation.mockResolvedValue({ ...session, status: "canceled" });
    mockTasksTrigger.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns 401 when not authenticated", async () => {
    const { requireRoleForApi } = await import("@/lib/auth-helpers");
    vi.mocked(requireRoleForApi).mockRejectedValueOnce(new Error("Unauthorized"));
    const { request, params } = makeCancelRequest({});
    const response = await POST(request, { params });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  });

  it("returns 403 when instructor does not own the session", async () => {
    convexClient.query.mockImplementation((_api: unknown, args: QueryArgs) => {
      if (args.id === "session_1") return { ...session, instructorId: "other_instructor" };
      if (args.userId === "user_123") return instructor;
      return studentUser;
    });
    const { request, params } = makeCancelRequest({});
    const response = await POST(request, { params });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Forbidden" });
  });

  it("returns 404 when session is not found", async () => {
    convexClient.query.mockResolvedValueOnce(null);
    const { request, params } = makeCancelRequest({}, "missing_session");
    const response = await POST(request, { params });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Session not found" });
  });

  it("cancels session and triggers notification", async () => {
    const { request, params } = makeCancelRequest({ reason: "Need to cancel" });
    const response = await POST(request, { params });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(convexClient.mutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "session_1", reason: "Need to cancel" })
    );
    expect(mockTasksTrigger).toHaveBeenCalledWith(
      "session-canceled-notifications",
      expect.objectContaining({ sessionId: "session_1" })
    );
  });

  it("skips notification when suppressNotifications is true", async () => {
    const { request, params } = makeCancelRequest({ suppressNotifications: true });
    const response = await POST(request, { params });
    expect(response.status).toBe(200);
    expect(mockTasksTrigger).not.toHaveBeenCalled();
  });

  it("maps a blocked cutoff mutation result to 409 with no notification trigger", async () => {
    convexClient.mutation.mockResolvedValueOnce({
      ok: false,
      allowed: false,
      action: "cancel",
      scheduledAt: session.scheduledAt,
      now: session.scheduledAt - 11 * 60 * 60 * 1000,
      cutoffAt: session.scheduledAt - 12 * 60 * 60 * 1000,
      code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
      message: SESSION_CHANGE_CUTOFF_MESSAGE,
    });
    const { request, params } = makeCancelRequest({});
    const response = await POST(request, { params });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: SESSION_CHANGE_CUTOFF_MESSAGE,
      code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
    });
    expect(mockTasksTrigger).not.toHaveBeenCalled();
  });

  it("maps a thrown cutoff error to 409 with no notification trigger", async () => {
    convexClient.mutation.mockRejectedValueOnce(
      Object.assign(new Error("cutoff"), {
        data: { code: SESSION_CHANGE_CUTOFF_ERROR_CODE },
      })
    );
    const { request, params } = makeCancelRequest({});
    const response = await POST(request, { params });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: SESSION_CHANGE_CUTOFF_MESSAGE,
      code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
    });
    expect(mockTasksTrigger).not.toHaveBeenCalled();
  });

  it("suppresses the Huckleberry notification when email suppression is enabled and recipient is not allowlisted", async () => {
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "true");
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV, "allowed@example.com");
    const { request, params } = makeCancelRequest({});
    const response = await POST(request, { params });
    expect(response.status).toBe(200);
    expect(convexClient.mutation).toHaveBeenCalled();
    expect(mockTasksTrigger).not.toHaveBeenCalled();
  });

  it("sends the Huckleberry notification when suppression is enabled and recipient is allowlisted", async () => {
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "true");
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV, "student@example.com");
    const { request, params } = makeCancelRequest({});
    const response = await POST(request, { params });
    expect(response.status).toBe(200);
    expect(mockTasksTrigger).toHaveBeenCalledWith(
      "session-canceled-notifications",
      expect.any(Object)
    );
  });
});
