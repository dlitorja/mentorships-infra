// Tech Queue id 34: instructor-only mid-call recording start.
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  useUser: vi.fn(),
  useVideoCallContext: vi.fn(),
  postVideoConsent: vi.fn(),
  startVideoRecording: vi.fn(),
  reportError: vi.fn(),
  toastError: vi.fn(),
  startRecording: vi.fn(),
  recordingStarted: null as (() => void) | null,
  recordingError: null as ((ev?: { errorMsg?: string }) => void) | null,
  dailyIsRecording: false,
}));

vi.mock("@clerk/nextjs", () => ({
  useUser: () => mocks.useUser(),
}));

vi.mock("@daily-co/daily-react", () => ({
  useRecording: (args?: {
    onRecordingStarted?: () => void;
    onRecordingError?: (ev?: { errorMsg?: string }) => void;
  }) => {
    mocks.recordingStarted = args?.onRecordingStarted ?? null;
    mocks.recordingError = args?.onRecordingError ?? null;
    return {
      isRecording: mocks.dailyIsRecording,
      startRecording: mocks.startRecording,
    };
  },
}));

vi.mock("@/lib/video/video-context", () => ({
  useVideoCallContext: () => mocks.useVideoCallContext(),
}));

vi.mock("@/lib/queries/api-client", () => ({
  postVideoConsent: mocks.postVideoConsent,
  startVideoRecording: mocks.startVideoRecording,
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
  };
}

function instructorContext() {
  return {
    session: { sessionId: "sessions_1", studentId: "clerk_student_1" },
    status: "joined",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dailyIsRecording = false;
  mocks.recordingStarted = null;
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
  });
  mocks.startRecording.mockReset();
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
    expect(ref.current.isStarting).toBe(false);
    expect(ref.current.errorMessage).toBeNull();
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
});
