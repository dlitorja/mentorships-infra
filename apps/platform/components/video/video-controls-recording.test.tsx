// Tech Queue id 34: the record button is instructor-only and reflects
// the one-shot recording state.
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  useVideoCallContext: vi.fn(),
  useMidCallRecording: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
}));

vi.mock("@/lib/video/video-context", () => ({
  useVideoCallContext: () => mocks.useVideoCallContext(),
}));

vi.mock("@/lib/hooks/use-mid-call-recording", () => ({
  useMidCallRecording: () => mocks.useMidCallRecording(),
}));

import { VideoControls } from "./video-controls";

function callContext() {
  return {
    status: "joined",
    isMuted: false,
    isCameraOff: false,
    isScreenSharing: false,
    toggleMute: vi.fn(),
    toggleCamera: vi.fn(),
    toggleScreenShare: vi.fn(),
    leave: vi.fn(),
  };
}

function recordingState(overrides: Record<string, unknown> = {}) {
  return {
    isRecording: false,
    isStarting: false,
    isStopping: false,
    hasStarted: false,
    isInstructor: true,
    canStart: true,
    canStop: false,
    errorMessage: null,
    start: mocks.start,
    stop: mocks.stop,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.useVideoCallContext.mockReturnValue(callContext());
  mocks.useMidCallRecording.mockReturnValue(recordingState());
  cleanup();
});

afterEach(cleanup);

describe("<VideoControls> recording", () => {
  it("renders a start-recording button for the instructor", () => {
    render(<VideoControls />);
    expect(screen.getByRole("button", { name: /start recording/i })).toBeTruthy();
  });

  it("does not render the record button for a student", () => {
    mocks.useMidCallRecording.mockReturnValue(
      recordingState({ isInstructor: false, canStart: false })
    );
    render(<VideoControls />);
    expect(screen.queryByRole("button", { name: /start recording/i })).toBeNull();
  });

  it("calls the start action", () => {
    render(<VideoControls />);
    fireEvent.click(screen.getByRole("button", { name: /start recording/i }));
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it("turns the recording button into an enabled Stop control while recording", () => {
    mocks.useMidCallRecording.mockReturnValue(
      recordingState({
        isRecording: true,
        hasStarted: true,
        canStart: false,
        canStop: true,
      })
    );
    render(<VideoControls />);
    const button = screen.getByRole("button", { name: /stop recording/i });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("disables the button once recording has stopped for this call", () => {
    mocks.useMidCallRecording.mockReturnValue(
      recordingState({
        isRecording: false,
        hasStarted: true,
        canStart: false,
        canStop: false,
      })
    );
    render(<VideoControls />);
    const button = screen.getByRole("button", {
      name: /recording already started/i,
    });
    expect(button).toBeDisabled();
  });

  it("shows a spinner while stopping", () => {
    mocks.useMidCallRecording.mockReturnValue(
      recordingState({
        isRecording: true,
        hasStarted: true,
        isStopping: true,
        canStop: false,
        canStart: false,
      })
    );
    render(<VideoControls />);
    const button = screen.getByRole("button", {
      name: /stopping recording/i,
    });
    expect(button).toBeDisabled();
  });

  it("shows a spinner while starting", () => {
    mocks.useMidCallRecording.mockReturnValue(
      recordingState({ isStarting: true, canStart: false })
    );
    render(<VideoControls />);
    const button = screen.getByRole("button", { name: /starting recording/i });
    expect(button).toBeDisabled();
  });
});
