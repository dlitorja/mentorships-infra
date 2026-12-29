import { describe, it, expect, vi, beforeEach } from "vitest";
import { ConvexError } from "convex/values";
import { POST } from "./route";
import { patchDailyRoomProperties, DailyApiError } from "@/lib/daily";
import { makeRequest } from "tests/unit/api-route-utils";

vi.mock("@/lib/auth-helpers", () => ({
  isActiveUser: async () => true,
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(),
}));

vi.mock("convex/nextjs", () => ({
  fetchQuery: vi.fn(),
  fetchMutation: vi.fn(),
}));

vi.mock("@/lib/daily", () => ({
  patchDailyRoomProperties: vi.fn(),
  DailyApiError: class extends Error {
    statusCode: number;
    errorType: string | undefined;
    info: string | undefined;
    constructor(params: {
      statusCode: number;
      message: string;
      errorType?: string;
      info?: string;
    }) {
      super(params.message);
      this.statusCode = params.statusCode;
      this.errorType = params.errorType;
      this.info = params.info;
    }
  },
}));

vi.mock("@/lib/observability", () => ({
  reportError: vi.fn(),
}));

const { auth } = await import("@clerk/nextjs/server");
const { fetchMutation, fetchQuery } = await import("convex/nextjs");

const mockAuth = vi.mocked(auth);
const mockFetchQuery = vi.mocked(fetchQuery);
const mockFetchMutation = vi.mocked(fetchMutation);
const mockPatchDailyRoomProperties = vi.mocked(patchDailyRoomProperties);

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

function liveSession(overrides: Record<string, unknown> = {}) {
  return {
    _id: "sessions_1",
    callStartedAt: Date.now() - 60_000,
    videoRoomName: "mentorship-sessions_1",
    recordingConsent: true,
    ...overrides,
  };
}

function mockParticipantAndSession(
  role: "instructor" | "student" | null,
  session: Record<string, unknown> | null
): void {
  mockFetchQuery.mockResolvedValueOnce(
    role ? { role, sessionId: "sessions_1", workspaceId: "ws_1" } : null
  );
  if (role) {
    // initial session read + post-PATCH consent recheck
    mockFetchQuery.mockResolvedValueOnce(session);
    mockFetchQuery.mockResolvedValueOnce(session);
  }
}

function startRequest(): ReturnType<typeof makeRequest> {
  return makeRequest({
    method: "POST",
    url: "https://platform.test/api/video/recording/sessions_1/start",
  });
}

const params = Promise.resolve({ sessionId: "sessions_1" });

describe("POST /api/video/recording/[sessionId]/start", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockAuthenticated();
    // One object satisfies every mutation this route can call:
    // markRecordingStarted reads startedAt/alreadyStarted,
    // confirmRoomRecording ignores the result, and
    // clearRecordingStarted reads cleared.
    mockFetchMutation.mockResolvedValue({
      startedAt: 1_700_000_000_000,
      alreadyStarted: false,
      updated: true,
      cleared: true,
    });
    mockPatchDailyRoomProperties.mockResolvedValue(undefined);
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue(authFixture({ userId: null }));

    const res = await POST(startRequest(), { params });

    expect(res.status).toBe(401);
    expect(mockPatchDailyRoomProperties).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid session id", async () => {
    const res = await POST(startRequest(), {
      params: Promise.resolve({ sessionId: "bad" }),
    });

    expect(res.status).toBe(400);
    expect(mockPatchDailyRoomProperties).not.toHaveBeenCalled();
  });

  it("returns 403 when the caller is not a session participant", async () => {
    mockParticipantAndSession(null, null);

    const res = await POST(startRequest(), { params });

    expect(res.status).toBe(403);
    expect(mockPatchDailyRoomProperties).not.toHaveBeenCalled();
  });

  it("returns 403 when a student tries to start recording", async () => {
    mockParticipantAndSession("student", liveSession());

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body.code).toBe("VIDEO_RECORDING_INSTRUCTOR_ONLY");
    expect(mockPatchDailyRoomProperties).not.toHaveBeenCalled();
  });

  it("returns 409 when the call has ended", async () => {
    mockParticipantAndSession(
      "instructor",
      liveSession({ callEndedAt: Date.now() })
    );

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("VIDEO_CALL_ENDED");
    expect(mockPatchDailyRoomProperties).not.toHaveBeenCalled();
  });

  it("returns 409 when the call has not started", async () => {
    mockParticipantAndSession(
      "instructor",
      liveSession({ callStartedAt: undefined })
    );

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("VIDEO_CALL_NOT_STARTED");
  });

  it("returns 409 when consent is not combined-true", async () => {
    mockParticipantAndSession(
      "instructor",
      liveSession({ recordingConsent: false })
    );

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("VIDEO_RECORDING_CONSENT_REQUIRED");
    expect(mockPatchDailyRoomProperties).not.toHaveBeenCalled();
  });

  it("enables recording on the Daily room and confirms the snapshot", async () => {
    mockParticipantAndSession("instructor", liveSession());

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({
      roomName: "mentorship-sessions_1",
      recordingEnabled: true,
      recordingStartedAt: 1_700_000_000_000,
    });
    expect(mockPatchDailyRoomProperties).toHaveBeenCalledWith(
      "mentorship-sessions_1",
      { enable_recording: "cloud" }
    );
    expect(mockFetchMutation).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      { sessionId: "sessions_1" },
      { token: "convex-token" }
    );
    expect(mockFetchMutation).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      { sessionId: "sessions_1", enableRecording: true },
      { token: "convex-token" }
    );
  });

  it("returns 409 when a start was already confirmed for this call", async () => {
    mockParticipantAndSession("instructor", liveSession());
    mockFetchMutation.mockResolvedValueOnce({
      startedAt: 1_700_000_000_000,
      alreadyStarted: true,
    });

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("VIDEO_RECORDING_ALREADY_STARTED");
    // The claim is checked before any Daily write.
    expect(mockPatchDailyRoomProperties).not.toHaveBeenCalled();
  });

  it("returns 409 when another start is still pending", async () => {
    mockParticipantAndSession("instructor", liveSession());
    mockFetchMutation.mockResolvedValueOnce({
      startedAt: 1_700_000_000_000,
      alreadyStarted: false,
      pending: true,
    });

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("VIDEO_RECORDING_START_PENDING");
    expect(mockFetchMutation).toHaveBeenCalledTimes(1);
    expect(mockPatchDailyRoomProperties).not.toHaveBeenCalled();
  });

  it("returns 409 when the student declines before the claim (no Daily write)", async () => {
    mockParticipantAndSession("instructor", liveSession());
    mockFetchMutation.mockRejectedValueOnce(
      new ConvexError({ code: "VIDEO_RECORDING_CONSENT_REQUIRED" })
    );

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("VIDEO_RECORDING_CONSENT_REQUIRED");
    expect(mockPatchDailyRoomProperties).not.toHaveBeenCalled();
  });

  it("disables the room when consent flips false between the claim and the PATCH", async () => {
    mockFetchQuery
      .mockResolvedValueOnce({
        role: "instructor",
        sessionId: "sessions_1",
        workspaceId: "ws_1",
      })
      .mockResolvedValueOnce(liveSession())
      .mockResolvedValueOnce(liveSession({ recordingConsent: false }));

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.code).toBe("VIDEO_RECORDING_CONSENT_REQUIRED");
    expect(mockPatchDailyRoomProperties).toHaveBeenNthCalledWith(
      1,
      "mentorship-sessions_1",
      { enable_recording: "cloud" }
    );
    expect(mockPatchDailyRoomProperties).toHaveBeenNthCalledWith(
      2,
      "mentorship-sessions_1",
      { enable_recording: false }
    );
    // Claim then release; no snapshot write.
    expect(mockFetchMutation).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      { sessionId: "sessions_1", startedAt: 1_700_000_000_000 },
      { token: "convex-token" }
    );
  });

  it("returns 502 and releases the claim when the Daily room PATCH fails", async () => {
    mockParticipantAndSession("instructor", liveSession());
    mockPatchDailyRoomProperties.mockRejectedValue(
      new DailyApiError({ statusCode: 500, message: "daily down" })
    );

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body.code).toBe("VIDEO_RECORDING_ROOM_PATCH_FAILED");
    // The claim (1) is released (2) so a retry is possible.
    expect(mockFetchMutation).toHaveBeenCalledTimes(2);
    expect(mockFetchMutation).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      { sessionId: "sessions_1", startedAt: 1_700_000_000_000 },
      { token: "convex-token" }
    );
  });

  it("still succeeds when the snapshot write fails after a successful PATCH", async () => {
    mockParticipantAndSession("instructor", liveSession());
    mockFetchMutation
      .mockResolvedValueOnce({
        startedAt: 1_700_000_000_000,
        alreadyStarted: false,
      })
      .mockRejectedValueOnce(new Error("convex hiccup"));

    const res = await POST(startRequest(), { params });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.recordingEnabled).toBe(true);
  });
});
