// End-to-end component flow for recording consent notification + stop:
// starter starts recording; joiner joins during recording → notified
// once; joiner joins with no recording → not notified; joiner accepts →
// recording continues; joiner declines → starter stops via the
// recording button.
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  fireEvent,
  waitFor,
  act,
} from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  useUser: vi.fn(),
  useVideoCallContext: vi.fn(),
  useRecording: vi.fn(),
  startRecording: vi.fn(),
  stopRecording: vi.fn(),
  postVideoConsent: vi.fn(),
  startVideoRecording: vi.fn(),
  releaseVideoRecordingStart: vi.fn(),
  confirmVideoRecordingStart: vi.fn(),
  reportError: vi.fn(),
  toastError: vi.fn(),
  recordingArgs: null as
    | {
        onRecordingStarted?: () => void;
        onRecordingStopped?: () => void;
        onRecordingError?: (ev?: { errorMsg?: string }) => void;
      }
    | null,
  daily: {
    isRecording: false,
    recordingId: undefined as string | undefined,
    startedBy: undefined as string | undefined,
    recordingStartedDate: undefined as Date | undefined,
  },
}));

vi.mock("@clerk/nextjs", () => ({
  useUser: () => mocks.useUser(),
}));

vi.mock("@daily-co/daily-react", () => ({
  useRecording: (args?: typeof mocks.recordingArgs) => {
    mocks.recordingArgs = args ?? null;
    return {
      ...mocks.daily,
      startRecording: mocks.startRecording,
      stopRecording: mocks.stopRecording,
    };
  },
}));

vi.mock("@/lib/video/video-context", () => ({
  useVideoCallContext: () => mocks.useVideoCallContext(),
}));

vi.mock("@/lib/queries/api-client", () => ({
  ApiFetchError: class extends Error {},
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

import { VideoControls } from "./video-controls";
import { RecordingConsentNotice } from "./recording-consent-notice";

function setDaily(overrides: Partial<typeof mocks.daily> = {}): void {
  mocks.daily = {
    isRecording: false,
    recordingId: undefined,
    startedBy: undefined,
    recordingStartedDate: undefined,
    ...overrides,
  };
}

function setCallContext(overrides: Record<string, unknown> = {}): void {
  mocks.useVideoCallContext.mockReturnValue({
    status: "joined",
    joinedSessionId: "sessions_1",
    session: {
      sessionId: "sessions_1",
      studentId: "clerk_student_1",
      recordingStartedAt: null,
      recordingStartClaimedAt: null,
      recordingConsent: true,
    },
    isMuted: false,
    isCameraOff: false,
    isScreenSharing: false,
    toggleMute: vi.fn(),
    toggleCamera: vi.fn(),
    toggleScreenShare: vi.fn(),
    leave: vi.fn(),
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  setDaily();
  setCallContext();
  mocks.recordingArgs = null;
  mocks.useUser.mockReturnValue({
    user: { id: "clerk_instructor_1" },
    isLoaded: true,
  });
  mocks.postVideoConsent.mockImplementation(
    async (_sessionId: string, consent: boolean) => ({
      recordingConsent: consent,
      changed: true,
    })
  );
  mocks.startVideoRecording.mockResolvedValue({
    roomName: "mentorship-sessions_1",
    recordingEnabled: true,
    recordingStartedAt: 1_700_000_000_000,
  });
  mocks.confirmVideoRecordingStart.mockResolvedValue({ confirmed: true });
  mocks.releaseVideoRecordingStart.mockResolvedValue({ released: true });
  cleanup();
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
});

describe("recording consent notification + stop flow", () => {
  it("PASS: starter starts recording, then joiner joins during recording and is notified once", async () => {
    const starter = render(<VideoControls />);
    fireEvent.click(screen.getByRole("button", { name: /start recording/i }));

    await waitFor(() => {
      expect(mocks.startRecording).toHaveBeenCalledWith({ type: "cloud" });
    });
    await act(async () => {
      setDaily({ isRecording: true, recordingId: "rec_1" });
      mocks.recordingArgs?.onRecordingStarted?.();
    });

    // Starter's page is no longer needed for the joiner assertion.
    starter.unmount();

    mocks.useUser.mockReturnValue({
      user: { id: "clerk_student_1" },
      isLoaded: true,
    });
    const joiner = render(<RecordingConsentNotice />);

    expect(screen.getByText("Recording in progress")).toBeTruthy();
    joiner.rerender(<RecordingConsentNotice />);
    joiner.rerender(<RecordingConsentNotice />);
    expect(screen.getAllByText("Recording in progress")).toHaveLength(1);
  });

  it("PASS: joiner joins with no recording active and is not notified", () => {
    mocks.useUser.mockReturnValue({
      user: { id: "clerk_student_1" },
      isLoaded: true,
    });
    setDaily({ isRecording: false });

    render(<RecordingConsentNotice />);

    expect(screen.queryByText("Recording in progress")).toBeNull();
    expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
  });

  it("PASS: joiner accepts and the active recording continues", async () => {
    mocks.useUser.mockReturnValue({
      user: { id: "clerk_student_1" },
      isLoaded: true,
    });
    setDaily({ isRecording: true, recordingId: "rec_1" });
    const { rerender } = render(<RecordingConsentNotice />);

    fireEvent.click(screen.getByRole("button", { name: /accept recording/i }));
    await waitFor(() => {
      expect(mocks.postVideoConsent).toHaveBeenCalledWith("sessions_1", true);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
    });

    // Daily recording state stays active and the same prompt does not
    // reappear for the same active recording.
    expect(mocks.daily.isRecording).toBe(true);
    expect(mocks.stopRecording).not.toHaveBeenCalled();
    rerender(<RecordingConsentNotice />);
    expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
  });

  it("PASS: joiner declines and the starter stops the recording via the recording button", async () => {
    mocks.useUser.mockReturnValue({
      user: { id: "clerk_student_1" },
      isLoaded: true,
    });
    setDaily({ isRecording: true, recordingId: "rec_1" });
    const joiner = render(<RecordingConsentNotice />);

    fireEvent.click(screen.getByRole("button", { name: /decline recording/i }));
    await waitFor(() => {
      expect(mocks.postVideoConsent).toHaveBeenCalledWith("sessions_1", false);
    });
    joiner.unmount();

    // Starter's control surface with an active recording (start claim
    // already confirmed) exposes an enabled Stop recording button.
    mocks.useUser.mockReturnValue({
      user: { id: "clerk_instructor_1" },
      isLoaded: true,
    });
    setCallContext({
      session: {
        sessionId: "sessions_1",
        studentId: "clerk_student_1",
        recordingStartedAt: 1_700_000_000_000,
        recordingStartClaimedAt: null,
        recordingConsent: false,
      },
    });
    const starter = render(<VideoControls />);
    const stopButton = screen.getByRole("button", { name: /stop recording/i });
    expect(stopButton).toBeEnabled();

    fireEvent.click(stopButton);
    expect(mocks.stopRecording).toHaveBeenCalledTimes(1);

    await act(async () => {
      setDaily({ isRecording: false });
      mocks.recordingArgs?.onRecordingStopped?.();
    });
    starter.rerender(<VideoControls />);
    expect(
      screen.getByRole("button", { name: /recording already started/i })
    ).toBeDisabled();
  });
});
