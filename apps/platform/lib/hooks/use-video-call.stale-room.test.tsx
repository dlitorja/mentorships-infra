// P1 video-call rejoin fix (Tech Queue id 33) regression tests.
//
// Reported failure: when the instructor ended a call, the student's
// client stayed joined to the old Daily room and `status` stayed
// `"joined"` forever. Auto-join and deep links only run from `"idle"`,
// so the student could never rejoin (only a hard reload recovered).
//
// These tests pin the fix: when the joined session is confirmed ended
// (or deleted) and the workspace has moved on, the hook leaves the old
// room, does NOT call `endCall`, resets to idle, and exposes a notice
// for the workspace banner. A still-active call must survive a
// workspace-selector swap (Greptile P1 on PR #1222).
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  dailyJoin: vi.fn(),
  dailyLeave: vi.fn(),
  meetingState: vi.fn(),
  localAudio: vi.fn(),
  localVideo: vi.fn(),
  setLocalAudio: vi.fn(),
  setLocalVideo: vi.fn(),
  useDaily: vi.fn(),
  useMeetingState: vi.fn(),
  useScreenShare: vi.fn(),
  reportError: vi.fn(),
  getVideoToken: vi.fn(),
  // Return value for `useQuery(api.sessions.getSessionById)`.
  joinedSession: undefined as
    | {
        _id: string;
        scheduledAt: number;
        callEndedAt?: number;
        deletedAt?: number;
      }
    | null
    | undefined,
}));

vi.mock("@daily-co/daily-react", () => ({
  useDaily: () => mocks.useDaily(),
  useDailyEvent: () => undefined,
  useMeetingState: () => mocks.useMeetingState(),
  useScreenShare: () => mocks.useScreenShare(),
}));

const mutationRegistry = vi.hoisted(() => {
  const endCall = { mutateAsync: vi.fn() };
  return {
    endCall,
    prepareCallPresenceMessage: { mutate: vi.fn() },
    recordCallPresenceMessage: { mutate: vi.fn() },
    callIndex: 0,
  };
});

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => {
    mutationRegistry.callIndex += 1;
    const idx = (mutationRegistry.callIndex - 1) % 3;
    if (idx === 0) return mutationRegistry.endCall;
    if (idx === 1) return mutationRegistry.prepareCallPresenceMessage;
    return mutationRegistry.recordCallPresenceMessage;
  },
  useQuery: () => ({ data: mocks.joinedSession }),
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
  }),
}));

vi.mock("@convex-dev/react-query", () => ({
  useConvexMutation: (fn: unknown) => () => fn,
  convexQuery: (fn: unknown, args: unknown) => ({ fn, args }),
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    dismiss: vi.fn(),
  },
}));

vi.mock("@/lib/observability", () => ({
  reportError: mocks.reportError,
  reportInfo: vi.fn(),
}));

vi.mock("@/lib/queries/api-client", () => ({
  getVideoToken: mocks.getVideoToken,
}));

// Imported AFTER mocks so the hook module sees them.
import { useVideoCall } from "./use-video-call";

type HarnessProps = {
  sessionId: string | null;
  roomName: string | null;
  enabled?: boolean;
  sessionStatus?: "active" | "joinable" | "scheduled" | null;
};

const activeSessionRow = (id: string, overrides: Record<string, unknown> = {}) => ({
  _id: id,
  scheduledAt: Date.now() - 60 * 60 * 1000,
  ...overrides,
});

function renderHarness(initial: HarnessProps) {
  const ref = { current: null as ReturnType<typeof useVideoCall> | null };
  let current = initial;
  const Harness = (props: HarnessProps) => {
    current = props;
    ref.current = useVideoCall({
      enabled: props.enabled ?? true,
      workspaceId: "ws_test" as never,
      sessionId: props.sessionId as never,
      roomName: props.roomName,
      sessionStatus: props.sessionStatus ?? null,
    });
    return null;
  };
  const result = render(<Harness {...current} />);
  return {
    ref: ref as { current: ReturnType<typeof useVideoCall> },
    rerender: (next: HarnessProps) => result.rerender(<Harness {...next} />),
    setMeetingState: (state: string) => {
      mocks.useMeetingState.mockReturnValue(state);
      mocks.meetingState.mockReturnValue(state);
      result.rerender(<Harness {...current} />);
    },
    setJoinedSession: (row: typeof mocks.joinedSession) => {
      mocks.joinedSession = row;
      result.rerender(<Harness {...current} />);
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mutationRegistry.callIndex = 0;
  mocks.joinedSession = activeSessionRow("session_old");
  mocks.dailyJoin.mockResolvedValue(undefined);
  mocks.dailyLeave.mockResolvedValue(undefined);
  mocks.localAudio.mockReturnValue(false);
  mocks.localVideo.mockReturnValue(false);
  mocks.meetingState.mockReturnValue("new");
  mocks.useMeetingState.mockReturnValue("new");
  mocks.useDaily.mockReturnValue({
    join: mocks.dailyJoin,
    leave: mocks.dailyLeave,
    localAudio: mocks.localAudio,
    localVideo: mocks.localVideo,
    setLocalAudio: mocks.setLocalAudio,
    setLocalVideo: mocks.setLocalVideo,
    meetingState: mocks.meetingState,
  });
  mocks.useScreenShare.mockReturnValue({
    isSharingScreen: false,
    screens: [],
    startScreenShare: vi.fn(),
    stopScreenShare: vi.fn(),
  });
  mocks.getVideoToken.mockResolvedValue({ token: "token_test" });
  mutationRegistry.endCall.mutateAsync.mockResolvedValue({});
  cleanup();
});

afterEach(() => {
  cleanup();
});

describe("useVideoCall — stale-room rejoin (P1, Tech Queue id 33)", () => {
  it("leaves the ended room, does not end the session again, and resets to idle", async () => {
    const { ref, rerender, setMeetingState } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
    });

    await act(async () => {
      await ref.current.join();
    });
    setMeetingState("joined-meeting");
    expect(ref.current.status).toBe("joined");

    // The instructor ends the call: the joined session row carries
    // `callEndedAt`, and the workspace moves to a new active session.
    mocks.joinedSession = activeSessionRow("session_old", {
      callEndedAt: Date.now(),
    });
    rerender({
      sessionId: "session_new",
      roomName: "mentorship-session_new",
    });

    await waitFor(() => expect(mocks.dailyLeave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(ref.current.status).toBe("idle"));

    // The old session is already over: the client must NOT double-end it.
    expect(mutationRegistry.endCall.mutateAsync).not.toHaveBeenCalled();
    expect(ref.current.staleRoomNotice).toEqual({
      previousSessionId: "session_old",
      currentSessionId: "session_new",
    });
    // The client is no longer considered joined to the old session, so a
    // subsequent auto-join of the new session is allowed.
    expect(ref.current.hasProgrammaticallyLeft).toBe(false);
  });

  it("leaves when the joined session row disappears (deleted session)", async () => {
    const { ref, rerender, setMeetingState } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
    });

    await act(async () => {
      await ref.current.join();
    });
    setMeetingState("joined-meeting");

    mocks.joinedSession = activeSessionRow("session_old", {
      deletedAt: Date.now(),
    });
    rerender({ sessionId: null, roomName: null, enabled: false });

    await waitFor(() => expect(mocks.dailyLeave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(ref.current.status).toBe("idle"));
    expect(mutationRegistry.endCall.mutateAsync).not.toHaveBeenCalled();
    expect(ref.current.staleRoomNotice).toEqual({
      previousSessionId: "session_old",
      currentSessionId: null,
    });
  });

  it("does NOT eject a still-active call when the workspace selector swaps sessions (Greptile P1)", async () => {
    const { ref, rerender, setMeetingState } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
      sessionStatus: "active",
    });

    await act(async () => {
      await ref.current.join();
    });
    setMeetingState("joined-meeting");

    // The query window can drop the still-active session (scheduled >4h
    // ago) and return a future/null session. The joined row has no
    // `callEndedAt`, so the call is still live and must not be ended.
    mocks.joinedSession = activeSessionRow("session_old");
    rerender({ sessionId: null, roomName: null, enabled: false });

    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.dailyLeave).not.toHaveBeenCalled();
    expect(ref.current.status).toBe("joined");
    expect(ref.current.staleRoomNotice).toBeNull();
  });

  it("does not eject on an ambiguous null joined row while no new call is active (auth refresh)", async () => {
    const { ref, rerender, setMeetingState } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
      sessionStatus: "active",
    });

    await act(async () => {
      await ref.current.join();
    });
    setMeetingState("joined-meeting");

    // `getSessionById` also returns null when the caller is briefly
    // unauthenticated. Without a new active session there is no proof
    // the call ended, so stay joined.
    mocks.joinedSession = null;
    rerender({ sessionId: null, roomName: null, enabled: false });

    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.dailyLeave).not.toHaveBeenCalled();
    expect(ref.current.status).toBe("joined");
    expect(ref.current.staleRoomNotice).toBeNull();
  });

  it("leaves when the joined row is gone and a different active call replaced it", async () => {
    const { ref, rerender, setMeetingState } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
      sessionStatus: "active",
    });

    await act(async () => {
      await ref.current.join();
    });
    setMeetingState("joined-meeting");

    mocks.joinedSession = null;
    rerender({
      sessionId: "session_new",
      roomName: "mentorship-session_new",
      sessionStatus: "active",
    });

    await waitFor(() => expect(mocks.dailyLeave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(ref.current.status).toBe("idle"));
    expect(ref.current.staleRoomNotice).toEqual({
      previousSessionId: "session_old",
      currentSessionId: "session_new",
    });
  });

  it("resets to idle even when daily.leave() rejects", async () => {
    const { ref, rerender, setMeetingState } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
    });

    await act(async () => {
      await ref.current.join();
    });
    setMeetingState("joined-meeting");

    mocks.dailyLeave.mockRejectedValue(new Error("leave failed"));
    mocks.joinedSession = activeSessionRow("session_old", {
      callEndedAt: Date.now(),
    });
    rerender({ sessionId: null, roomName: null, enabled: false });

    await waitFor(() => expect(ref.current.status).toBe("idle"));
    expect(mocks.reportError).toHaveBeenCalled();
    expect(mutationRegistry.endCall.mutateAsync).not.toHaveBeenCalled();
    expect(ref.current.staleRoomNotice).not.toBeNull();
  });

  it("does not show the ended banner for a voluntary leave", async () => {
    const { ref, setMeetingState } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
    });

    await act(async () => {
      await ref.current.join();
    });
    setMeetingState("joined-meeting");

    await act(async () => {
      await ref.current.leave();
    });

    expect(mocks.dailyLeave).toHaveBeenCalledTimes(1);
    expect(mutationRegistry.endCall.mutateAsync).toHaveBeenCalledWith({
      sessionId: "session_old",
    });
    expect(ref.current.staleRoomNotice).toBeNull();
  });

  it("clears the notice when the user joins the new session", async () => {
    const { ref, rerender, setMeetingState } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
    });

    await act(async () => {
      await ref.current.join();
    });
    setMeetingState("joined-meeting");

    mocks.joinedSession = activeSessionRow("session_old", {
      callEndedAt: Date.now(),
    });
    rerender({
      sessionId: "session_new",
      roomName: "mentorship-session_new",
    });
    await waitFor(() => expect(ref.current.staleRoomNotice).not.toBeNull());
    await waitFor(() => expect(ref.current.status).toBe("idle"));

    await act(async () => {
      await ref.current.join();
    });

    expect(ref.current.staleRoomNotice).toBeNull();
    expect(mocks.dailyJoin).toHaveBeenCalledTimes(2);
  });

  it("keeps the leaving state until daily.leave() resolves", async () => {
    const { ref, rerender, setMeetingState } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
    });

    await act(async () => {
      await ref.current.join();
    });
    setMeetingState("joined-meeting");

    let resolveLeave: (() => void) | null = null;
    mocks.dailyLeave.mockImplementation(
      () => new Promise<void>((resolve) => { resolveLeave = resolve; })
    );
    mocks.joinedSession = activeSessionRow("session_old", {
      callEndedAt: Date.now(),
    });
    rerender({ sessionId: null, roomName: null, enabled: false });

    await waitFor(() => expect(ref.current.status).toBe("leaving"));
    expect(ref.current.staleRoomNotice).toBeNull();

    await act(async () => {
      resolveLeave?.();
      await Promise.resolve();
    });
    await waitFor(() => expect(ref.current.status).toBe("idle"));
    expect(ref.current.staleRoomNotice).not.toBeNull();
  });

  it("does nothing when the session changes before the user ever joined", async () => {
    mocks.joinedSession = activeSessionRow("session_old", {
      callEndedAt: Date.now(),
    });
    const { rerender } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
    });

    rerender({
      sessionId: "session_new",
      roomName: "mentorship-session_new",
    });

    // Give the effect a chance to (incorrectly) fire.
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.dailyLeave).not.toHaveBeenCalled();
  });
});
