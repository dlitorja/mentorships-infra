// Tech Queue id 34: instructor-only mid-call recording start.
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";

const mocks = vi.hoisted(() => {
  class ApiFetchError extends Error {
    status: number;
    data: unknown;
    constructor(message: string, status: number, data: unknown) {
      super(message);
      this.name = "ApiFetchError";
      this.status = status;
      this.data = data;
    }
  }
  return {
    ApiFetchError,
    useUser: vi.fn(),
    useVideoCallContext: vi.fn(),
    postVideoConsent: vi.fn(),
    startVideoRecording: vi.fn(),
    releaseVideoRecordingStart: vi.fn(),
    confirmVideoRecordingStart: vi.fn(),
    reportError: vi.fn(),
    toastError: vi.fn(),
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    recordingStarted: null as (() => void) | null,
    recordingStopped: null as (() => void) | null,
    recordingError: null as ((ev?: { errorMsg?: string }) => void) | null,
    dailyIsRecording: false,
  };
});

vi.mock("@clerk/nextjs", () => ({
  useUser: () => mocks.useUser(),
}));

vi.mock("@daily-co/daily-react", () => ({
  useRecording: (args?: {
    onRecordingStarted?: () => void;
    onRecordingStopped?: () => void;
    onRecordingError?: (ev?: { errorMsg?: string }) => void;
  }) => {
    mocks.recordingStarted = args?.onRecordingStarted ?? null;
    mocks.recordingStopped = args?.onRecordingStopped ?? null;
    mocks.recordingError = args?.onRecordingError ?? null;
    return {
      isRecording: mocks.dailyIsRecording,
      startRecording: mocks.startRecording,
      stopRecording: mocks.stopRecording,
    };
  },
}));

vi.mock("@/lib/video/video-context", () => ({
  useVideoCallContext: () => mocks.useVideoCallContext(),
}));

vi.mock("@/lib/queries/api-client", () => ({
  ApiFetchError: mocks.ApiFetchError,
  postVideoConsent: mocks.postVideoConsent,
  startVideoRecording: mocks.startVideoRecording,
  releaseVideoRecordingStart: mocks.releaseVideoRecordingStart,
  confirmVideoRecordingStart: mocks.confirmVideoRecordingStart,
}));

vi.mock("@/lib/observability", () => ({
  reportError: mocks.reportError,
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError },
}));

import { useMidCallRecording } from "./use-mid-call-recording";

function renderRecordingHook() {
  const ref = {
    current: null as ReturnType<typeof useMidCallRecording> | null,
  };
  const Probe = () => {
    ref.current = useMidCallRecording();
    return null;
  };
  const result = render(<Probe />);
  return {
    ref: ref as { current: ReturnType<typeof useMidCallRecording> },
    rerender: () => result.rerender(<Probe />),
    unmount: () => result.unmount(),
  };
}

function instructorContext(overrides: Record<string, unknown> = {}) {
  const sessionId = (overrides.sessionId as string | undefined) ?? "sessions_1";
  return {
    session: {
      sessionId: "sessions_1",
      studentId: "clerk_student_1",
      recordingStartedAt: null,
      recordingStartClaimedAt: null,
      ...overrides,
    },
    status: "joined",
    joinedSessionId: sessionId,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  mocks.dailyIsRecording = false;
  mocks.recordingStarted = null;
  mocks.recordingStopped = null;
  mocks.recordingError = null;
  mocks.useUser.mockReturnValue({
    user: { id: "clerk_instructor_1" },
    isLoaded: true,
  });
  mocks.useVideoCallContext.mockReturnValue(instructorContext());
  mocks.postVideoConsent.mockResolvedValue({
    recordingConsent: true,
    changed: false,
  });
  mocks.startVideoRecording.mockResolvedValue({
    roomName: "mentorship-sessions_1",
    recordingEnabled: true,
    recordingStartedAt: 1_700_000_000_000,
  });
  mocks.releaseVideoRecordingStart.mockResolvedValue({ released: true });
  mocks.confirmVideoRecordingStart.mockResolvedValue({ confirmed: true });
  mocks.startRecording.mockReset();
  mocks.stopRecording.mockReset();
  cleanup();
});

afterEach(cleanup);

describe("useMidCallRecording", () => {
  it("exposes the start action to the session's instructor only", () => {
    const { ref } = renderRecordingHook();
    expect(ref.current.isInstructor).toBe(true);
    expect(ref.current.canStart).toBe(true);

    mocks.useUser.mockReturnValue({
      user: { id: "clerk_student_1" },
      isLoaded: true,
    });
    const student = renderRecordingHook();
    expect(student.ref.current.isInstructor).toBe(false);
    expect(student.ref.current.canStart).toBe(false);
  });

  it("records instructor consent, prepares the room, then calls Daily", async () => {
    const { ref } = renderRecordingHook();

    await act(async () => {
      await ref.current.start();
    });

    expect(mocks.postVideoConsent).toHaveBeenCalledWith("sessions_1", true);
    expect(mocks.startVideoRecording).toHaveBeenCalledWith("sessions_1");
    expect(mocks.startRecording).toHaveBeenCalledWith({ type: "cloud" });
    // Pending until Daily confirms; two clicks must not start twice.
    expect(ref.current.isStarting).toBe(true);
    expect(ref.current.errorMessage).toBeNull();

    act(() => {
      mocks.recordingStarted?.();
    });
    expect(ref.current.isStarting).toBe(false);
    expect(ref.current.hasStarted).toBe(true);
    expect(mocks.confirmVideoRecordingStart).toHaveBeenCalledWith(
      "sessions_1",
      1_700_000_000_000
    );
  });

  it("hides the action when the session already recorded a mid-call start", () => {
    mocks.useVideoCallContext.mockReturnValue(
      instructorContext({ recordingStartedAt: 1_700_000_000_000 })
    );
    const { ref } = renderRecordingHook();

    expect(ref.current.hasStarted).toBe(true);
    expect(ref.current.canStart).toBe(false);
  });

  it("blocks the action while another tab holds a fresh pending claim, then re-enables after release", () => {
    const claimedAt = Date.now();
    mocks.useVideoCallContext.mockReturnValue(
      instructorContext({ recordingStartClaimedAt: claimedAt })
    );
    const { ref, rerender } = renderRecordingHook();

    expect(ref.current.hasStarted).toBe(false);
    expect(ref.current.canStart).toBe(false);

    // The other tab released (or its claim expired and was cleared):
    // the button comes back without a reload.
    mocks.useVideoCallContext.mockReturnValue(
      instructorContext({ recordingStartClaimedAt: null })
    );
    rerender();

    expect(ref.current.canStart).toBe(true);
  });

  it("does not treat an already-expired pending claim as active after a reconnect", () => {
    mocks.useVideoCallContext.mockReturnValue(
      instructorContext({
        recordingStartClaimedAt: Date.now() - 5 * 60_000,
      })
    );
    const { ref } = renderRecordingHook();

    expect(ref.current.canStart).toBe(true);
  });

  it("restores confirmation from Daily after reloading mid-recording", () => {
    mocks.dailyIsRecording = true;
    mocks.useVideoCallContext.mockReturnValue(
      instructorContext({ recordingStartClaimedAt: 1_700_000_000_000 })
    );
    renderRecordingHook();

    expect(mocks.confirmVideoRecordingStart).toHaveBeenCalledWith(
      "sessions_1",
      1_700_000_000_000
    );
  });

  it("retries a stored confirmation after a reload", () => {
    window.sessionStorage.setItem(
      "huckleberry:recording-start:sessions_1",
      "1700000000000"
    );
    renderRecordingHook();

    expect(mocks.confirmVideoRecordingStart).toHaveBeenCalledWith(
      "sessions_1",
      1_700_000_000_000
    );
  });

  it("does not send confirmation requests from the student side", () => {
    mocks.useUser.mockReturnValue({
      user: { id: "clerk_student_1" },
      isLoaded: true,
    });
    mocks.dailyIsRecording = true;
    mocks.useVideoCallContext.mockReturnValue(
      instructorContext({ recordingStartClaimedAt: 1_700_000_000_000 })
    );
    window.sessionStorage.setItem(
      "huckleberry:recording-start:sessions_1",
      "1700000000000"
    );

    renderRecordingHook();

    expect(mocks.confirmVideoRecordingStart).not.toHaveBeenCalled();
  });

  it("does not latch a permanent local flag for a 409 pending claim", async () => {
    mocks.startVideoRecording.mockRejectedValueOnce(
      new mocks.ApiFetchError("pending", 409, {
        code: "VIDEO_RECORDING_START_PENDING",
      })
    );
    const { ref } = renderRecordingHook();

    await act(async () => {
      await ref.current.start();
    });

    expect(ref.current.hasStarted).toBe(false);
    expect(ref.current.errorMessage).toMatch(/already in progress/i);
  });

  it("closes the latch when the server reports an existing claim", async () => {
    mocks.startVideoRecording.mockRejectedValueOnce(
      new mocks.ApiFetchError("already started", 409, {
        code: "VIDEO_RECORDING_ALREADY_STARTED",
      })
    );
    const { ref } = renderRecordingHook();

    await act(async () => {
      await ref.current.start();
    });

    expect(ref.current.hasStarted).toBe(true);
    expect(ref.current.canStart).toBe(false);
    expect(mocks.startRecording).not.toHaveBeenCalled();
  });

  it("does not start Daily when the call changes while the start request is in flight", async () => {
    let resolveStart:
      | ((value: {
          roomName: string;
          recordingEnabled: boolean;
          recordingStartedAt: number;
        }) => void)
      | null = null;
    mocks.startVideoRecording.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        })
    );
    const { ref, rerender } = renderRecordingHook();

    let startPromise: Promise<void> | null = null;
    act(() => {
      startPromise = ref.current.start();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // The user leaves / the workspace moves to another session before
    // the start route responds.
    mocks.useVideoCallContext.mockReturnValue({
      session: {
        sessionId: "sessions_2",
        studentId: "clerk_student_1",
        recordingStartedAt: null,
        recordingStartClaimedAt: null,
      },
      status: "joined",
    });
    rerender();

    await act(async () => {
      resolveStart?.({
        roomName: "mentorship-sessions_1",
        recordingEnabled: true,
        recordingStartedAt: 1_700_000_000_000,
      });
      await startPromise;
    });

    expect(mocks.startRecording).not.toHaveBeenCalled();
    expect(mocks.releaseVideoRecordingStart).toHaveBeenCalledWith(
      "sessions_1",
      1_700_000_000_000
    );
  });

  it("does not start Daily when the control unmounts mid-request (call leaving)", async () => {
    let resolveStart:
      | ((value: {
          roomName: string;
          recordingEnabled: boolean;
          recordingStartedAt: number;
        }) => void)
      | null = null;
    mocks.startVideoRecording.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        })
    );
    const { ref, unmount } = renderRecordingHook();

    let startPromise: Promise<void> | null = null;
    act(() => {
      startPromise = ref.current.start();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // VideoControls unmounts as soon as the call becomes "leaving".
    unmount();

    await act(async () => {
      resolveStart?.({
        roomName: "mentorship-sessions_1",
        recordingEnabled: true,
        recordingStartedAt: 1_700_000_000_000,
      });
      await startPromise;
    });

    expect(mocks.startRecording).not.toHaveBeenCalled();
    expect(mocks.releaseVideoRecordingStart).toHaveBeenCalledWith(
      "sessions_1",
      1_700_000_000_000
    );
  });

  it("does not start when the student has not consented", async () => {
    mocks.postVideoConsent.mockResolvedValue({
      recordingConsent: false,
      changed: true,
    });
    const { ref } = renderRecordingHook();

    await act(async () => {
      await ref.current.start();
    });

    expect(mocks.startVideoRecording).not.toHaveBeenCalled();
    expect(mocks.startRecording).not.toHaveBeenCalled();
    expect(ref.current.errorMessage).toMatch(/consent/i);
    expect(mocks.toastError).toHaveBeenCalledWith(
      "Could not start recording",
      expect.objectContaining({ description: expect.stringMatching(/consent/i) })
    );
    expect(mocks.reportError).toHaveBeenCalled();
  });

  it("surfaces a server failure and allows a retry", async () => {
    mocks.startVideoRecording.mockRejectedValueOnce(
      new Error("The call room is not ready yet")
    );
    const { ref } = renderRecordingHook();

    await act(async () => {
      await ref.current.start();
    });

    expect(mocks.startRecording).not.toHaveBeenCalled();
    expect(ref.current.errorMessage).toBe("The call room is not ready yet");
    // Nothing was recorded, so the one-shot latch stays open.
    expect(ref.current.hasStarted).toBe(false);
    expect(ref.current.canStart).toBe(true);
  });

  it("latches hasStarted on Daily's recording-started event", () => {
    const { ref } = renderRecordingHook();
    expect(ref.current.hasStarted).toBe(false);

    act(() => {
      mocks.recordingStarted?.();
    });

    expect(ref.current.hasStarted).toBe(true);
    expect(ref.current.canStart).toBe(false);
  });

  it("treats an already-running recording as started", () => {
    mocks.dailyIsRecording = true;
    const { ref } = renderRecordingHook();

    expect(ref.current.isRecording).toBe(true);
    expect(ref.current.hasStarted).toBe(true);
    expect(ref.current.canStart).toBe(false);
  });

  it("reports a Daily recording error as a toast and message", () => {
    const { ref } = renderRecordingHook();

    act(() => {
      mocks.recordingError?.({ errorMsg: "quota exceeded" });
    });

    expect(ref.current.errorMessage).toBe("quota exceeded");
    expect(mocks.toastError).toHaveBeenCalledWith("Recording failed", {
      description: "quota exceeded",
    });
    expect(mocks.reportError).toHaveBeenCalled();
  });

  it("releases the pending claim when Daily errors before starting", async () => {
    const { ref } = renderRecordingHook();

    await act(async () => {
      await ref.current.start();
    });
    expect(ref.current.isStarting).toBe(true);

    await act(async () => {
      mocks.recordingError?.({ errorMsg: "quota exceeded" });
      await Promise.resolve();
    });

    expect(mocks.releaseVideoRecordingStart).toHaveBeenCalledWith(
      "sessions_1",
      1_700_000_000_000
    );
    expect(ref.current.isStarting).toBe(false);
    expect(ref.current.hasStarted).toBe(false);
    expect(ref.current.canStart).toBe(true);
  });

  it("does not release the claim after Daily confirmed the recording", async () => {
    const { ref } = renderRecordingHook();

    await act(async () => {
      await ref.current.start();
    });
    act(() => {
      mocks.recordingStarted?.();
    });
    await act(async () => {
      mocks.recordingError?.({ errorMsg: "disk full" });
      await Promise.resolve();
    });

    expect(mocks.releaseVideoRecordingStart).not.toHaveBeenCalled();
    // The one-shot latch stays closed even if Daily later stops.
    expect(ref.current.hasStarted).toBe(true);
    expect(ref.current.canStart).toBe(false);
  });

  it("stops an active recording from the instructor side", () => {
    mocks.dailyIsRecording = true;
    const { ref } = renderRecordingHook();

    expect(ref.current.canStop).toBe(true);
    expect(ref.current.isStopping).toBe(false);

    act(() => {
      ref.current.stop();
    });

    expect(mocks.stopRecording).toHaveBeenCalledTimes(1);
    expect(ref.current.isStopping).toBe(true);
    expect(ref.current.canStop).toBe(false);

    act(() => {
      mocks.recordingStopped?.();
    });
    expect(ref.current.isStopping).toBe(false);
  });

  it("clears the stop latch and stays closed after Daily reports the recording stopped", () => {
    mocks.dailyIsRecording = true;
    const { ref, rerender } = renderRecordingHook();

    act(() => {
      ref.current.stop();
    });
    expect(ref.current.isStopping).toBe(true);

    mocks.dailyIsRecording = false;
    rerender();

    expect(ref.current.isRecording).toBe(false);
    expect(ref.current.isStopping).toBe(false);
    expect(ref.current.canStop).toBe(false);
    expect(ref.current.hasStarted).toBe(true);
    expect(ref.current.canStart).toBe(false);
  });

  it("persists a permanent marker for an auto-started recording once", async () => {
    mocks.dailyIsRecording = true;
    const { rerender } = renderRecordingHook();

    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.confirmVideoRecordingStart).toHaveBeenCalledWith(
      "sessions_1",
      expect.any(Number),
      { autoStarted: true }
    );
    expect(mocks.confirmVideoRecordingStart).toHaveBeenCalledTimes(1);

    rerender();
    expect(mocks.confirmVideoRecordingStart).toHaveBeenCalledTimes(1);
  });

  it("does not adopt an old room's recording for a newly selected session", async () => {
    mocks.dailyIsRecording = true;
    mocks.useVideoCallContext.mockReturnValue({
      session: {
        sessionId: "sessions_2",
        studentId: "clerk_student_1",
        recordingStartedAt: null,
        recordingStartClaimedAt: null,
      },
      status: "joined",
      joinedSessionId: "sessions_1",
    });
    renderRecordingHook();

    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.confirmVideoRecordingStart).not.toHaveBeenCalled();
  });

  it("does not auto-adopt an auto-started recording from the student side", async () => {
    mocks.useUser.mockReturnValue({
      user: { id: "clerk_student_1" },
      isLoaded: true,
    });
    mocks.dailyIsRecording = true;
    renderRecordingHook();

    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.confirmVideoRecordingStart).not.toHaveBeenCalled();
  });

  it("does not expose stop to the student", () => {
    mocks.useUser.mockReturnValue({
      user: { id: "clerk_student_1" },
      isLoaded: true,
    });
    mocks.dailyIsRecording = true;
    const { ref } = renderRecordingHook();

    expect(ref.current.canStop).toBe(false);
    act(() => {
      ref.current.stop();
    });
    expect(mocks.stopRecording).not.toHaveBeenCalled();
  });
});
