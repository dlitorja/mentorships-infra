import { describe, it, expect, vi, beforeEach } from "vitest";
import { PATCH } from "./route";
import { makeRequest } from "../../../../../../../tests/unit/api-route-utils";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { inngest } from "@/inngest/client";
import { getGoogleCalendarClient } from "@/lib/google";
import {
  SESSION_CHANGE_CUTOFF_ERROR_CODE,
  SESSION_CHANGE_CUTOFF_MESSAGE,
} from "@/lib/neetocal/session-change-cutoff";

vi.mock("@/lib/auth-helpers", () => ({
  requireRoleForApi: vi.fn(() => ({ id: "user_123" })),
}));

vi.mock("@/lib/errors", () => ({
  isUnauthorizedError: (error: unknown) =>
    error instanceof Error && error.message.includes("Unauthorized"),
}));

vi.mock("@/lib/convex", () => ({
  getAuthenticatedConvexClient: vi.fn(),
}));

vi.mock("@/inngest/client", () => ({
  inngest: { send: vi.fn() },
}));

vi.mock("@/lib/crypto", () => ({
  decryptInstructorRefreshToken: vi.fn(() => "decrypted-token"),
}));

vi.mock("@/lib/google-credentials", () => ({
  fetchInstructorGoogleCredentials: vi.fn(),
}));

vi.mock("@/lib/google", () => ({
  getGoogleCalendarClient: vi.fn(),
}));

const convexClient = {
  query: vi.fn(),
  mutation: vi.fn(),
};

const session = {
  _id: "session_1",
  instructorId: "instructor_1",
  studentId: "student_1",
  scheduledAt: Date.now() + 72 * 60 * 60 * 1000,
  status: "scheduled",
  googleCalendarEventId: "event_1",
};

const instructor = { _id: "instructor_1", name: "Instructor Name" };

function makePatchRequest(body: object): {
  request: ReturnType<typeof makeRequest>;
  params: Promise<{ sessionId: string }>;
} {
  return {
    request: makeRequest({
      method: "PATCH",
      url: "https://web.test/api/instructor/sessions/session_1",
      body,
    }),
    params: Promise.resolve({ sessionId: "session_1" }),
  };
}

describe("PATCH /api/instructor/sessions/[sessionId] (web)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthenticatedConvexClient).mockResolvedValue(
      convexClient as never
    );
    vi.mocked(inngest.send).mockResolvedValue(undefined as never);
    vi.mocked(getGoogleCalendarClient).mockResolvedValue({
      events: { delete: vi.fn() },
    } as never);
    convexClient.query.mockImplementation(async (apiRef: unknown, args: { id?: string; userId?: string }) => {
      if (args.id === "session_1") return session;
      if (args.userId === "user_123") return instructor;
      return null;
    });
  });

  it("returns 409 for a blocked cutoff result with no notification or calendar side effects", async () => {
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
    const { request, params } = makePatchRequest({ status: "canceled" });
    const response = await PATCH(request, { params });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: SESSION_CHANGE_CUTOFF_MESSAGE,
      code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
    });
    expect(inngest.send).not.toHaveBeenCalled();
    expect(getGoogleCalendarClient).not.toHaveBeenCalled();
  });

  it("maps a thrown cutoff error to 409 with no notification or calendar side effects", async () => {
    convexClient.mutation.mockRejectedValueOnce(
      Object.assign(new Error("cutoff"), {
        data: { code: SESSION_CHANGE_CUTOFF_ERROR_CODE },
      })
    );
    const { request, params } = makePatchRequest({ status: "canceled" });
    const response = await PATCH(request, { params });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: SESSION_CHANGE_CUTOFF_MESSAGE,
      code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
    });
    expect(inngest.send).not.toHaveBeenCalled();
    expect(getGoogleCalendarClient).not.toHaveBeenCalled();
  });
});
