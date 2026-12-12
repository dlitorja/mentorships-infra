// P1 video-call rejoin fix (Tech Queue id 33) regression tests.
//
// Reported failure: when the instructor ended a call, the student's
// client stayed joined to the old Daily room and `status` stayed
// `"joined"` forever. Auto-join and deep links only run from `"idle"`,
// so the student could never rejoin (only a hard reload recovered).
//
// These tests pin the fix: when the hook's `sessionId` no longer
// matches the session we joined, it leaves the old room, does NOT call
// `endCall` (the session is already over server-side), resets to idle,
// and exposes a notice for the workspace banner.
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
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
  }),
}));

vi.mock("@convex-dev/react-query", () => ({
  useConvexMutation: (fn: unknown) => () => fn,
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
};

function renderHarness(initial: HarnessProps) {
  const ref = { current: null as ReturnType<typeof useVideoCall> | null };
  const Harness = ({ sessionId, roomName, enabled = true }: HarnessProps) => {
    ref.current = useVideoCall({
      enabled,
      workspaceId: "ws_test" as never,
      sessionId: sessionId as never,
      roomName,
    });
    return null;
  };
  const result = render(<Harness {...initial} />);
  return {
    ref: ref as { current: ReturnType<typeof useVideoCall> },
    rerender: (next: HarnessProps) => result.rerender(<Harness {...next} />),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mutationRegistry.callIndex = 0;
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
  it("leaves the old room, does not end the session, and resets to idle when the session changes", async () => {
    const { ref, rerender } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
    });

    await act(async () => {
      await ref.current.join();
    });
    expect(mocks.dailyJoin).toHaveBeenCalledTimes(1);

    // The instructor ends the call and a new ad-hoc call (session_new)
    // becomes the workspace's current session.
    rerender({
      sessionId: "session_new",
      roomName: "mentorship-session_new",
    });

    await waitFor(() => expect(mocks.dailyLeave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(ref.current.status).toBe("idle"));

    // The old session is already over (or belongs to a different call):
    // the client must NOT double-end it.
    expect(mutationRegistry.endCall.mutateAsync).not.toHaveBeenCalled();
    expect(ref.current.staleRoomNotice).toEqual({
      previousSessionId: "session_old",
      currentSessionId: "session_new",
    });
    // The client is no longer considered joined to the old session, so a
    // subsequent auto-join of the new session is allowed.
    expect(ref.current.hasProgrammaticallyLeft).toBe(false);
  });

  it("leaves the old room when the session disappears entirely (call ended, nothing next)", async () => {
    const { ref, rerender } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
    });

    await act(async () => {
      await ref.current.join();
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

  it("clears the notice when the user joins the new session", async () => {
    const { ref, rerender } = renderHarness({
      sessionId: "session_old",
      roomName: "mentorship-session_old",
    });

    await act(async () => {
      await ref.current.join();
    });

    rerender({
      sessionId: "session_new",
      roomName: "mentorship-session_new",
    });
    await waitFor(() =>
      expect(ref.current.staleRoomNotice).not.toBeNull()
    );

    await act(async () => {
      await ref.current.join();
    });

    expect(ref.current.staleRoomNotice).toBeNull();
    expect(mocks.dailyJoin).toHaveBeenCalledTimes(2);
  });

  it("does nothing when the session changes before the user ever joined", async () => {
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
