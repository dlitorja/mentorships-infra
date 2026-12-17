// In-call recording consent notice for the joiner.
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  useUser: vi.fn(),
  useVideoCallContext: vi.fn(),
  useRecording: vi.fn(),
  postVideoConsent: vi.fn(),
  reportError: vi.fn(),
  toastError: vi.fn(),
  recording: {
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
  useRecording: () => mocks.useRecording(),
}));

vi.mock("@/lib/video/video-context", () => ({
  useVideoCallContext: () => mocks.useVideoCallContext(),
}));

vi.mock("@/lib/queries/api-client", () => ({
  postVideoConsent: mocks.postVideoConsent,
}));

vi.mock("@/lib/observability", () => ({
  reportError: mocks.reportError,
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError },
}));

import { RecordingConsentNotice } from "./recording-consent-notice";

function joinedContext(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    status: "joined",
    joinedSessionId: "sessions_1",
    session: {
      sessionId: "sessions_1",
      studentId: "clerk_student_1",
      recordingStartedAt: null,
      recordingConsent: true,
    },
    ...overrides,
  };
}

function setRecording(
  overrides: Partial<typeof mocks.recording> = {}
): void {
  mocks.recording = {
    isRecording: false,
    recordingId: undefined,
    startedBy: undefined,
    recordingStartedDate: undefined,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  mocks.useUser.mockReturnValue({
    user: { id: "clerk_student_1" },
    isLoaded: true,
  });
  mocks.useVideoCallContext.mockReturnValue(joinedContext());
  setRecording();
  mocks.useRecording.mockImplementation(() => mocks.recording);
  mocks.postVideoConsent.mockResolvedValue({
    recordingConsent: true,
    changed: false,
  });
  cleanup();
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
});

describe("<RecordingConsentNotice>", () => {
  it("does not notify a joiner when no recording is active", () => {
    render(<RecordingConsentNotice />);

    expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
    expect(mocks.postVideoConsent).not.toHaveBeenCalled();
  });

  it("notifies a joiner exactly once when they join during an active recording", () => {
    setRecording({ isRecording: true, recordingId: "rec_1" });
    const { rerender } = render(<RecordingConsentNotice />);

    expect(screen.getByText("Recording in progress")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /accept recording/i })
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /decline recording/i })
    ).toBeTruthy();

    // Duplicate Daily state updates / React re-renders must not open a
    // second prompt for the same active recording.
    rerender(<RecordingConsentNotice />);
    rerender(<RecordingConsentNotice />);
    expect(screen.getAllByText("Recording in progress")).toHaveLength(1);
  });

  it("does not re-notify after a rejoin/remount for the same active recording", () => {
    setRecording({ isRecording: true, recordingId: "rec_1" });
    const first = render(<RecordingConsentNotice />);
    expect(screen.getByTestId("recording-consent-notice")).toBeTruthy();
    first.unmount();

    // Same joiner + same active recording (e.g. left and rejoined the
    // call before the recording stopped).
    render(<RecordingConsentNotice />);
    expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
  });

  it("keeps the recording running when the joiner accepts", async () => {
    setRecording({ isRecording: true, recordingId: "rec_1" });
    const { rerender } = render(<RecordingConsentNotice />);

    fireEvent.click(screen.getByRole("button", { name: /accept recording/i }));

    await waitFor(() => {
      expect(mocks.postVideoConsent).toHaveBeenCalledWith("sessions_1", true);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
    });
    // Daily still reports the active recording; accepting did not stop it
    // and the same recording does not prompt again.
    rerender(<RecordingConsentNotice />);
    expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
  });

  it("records a decline and does not re-prompt for the same active recording", async () => {
    setRecording({ isRecording: true, recordingId: "rec_1" });
    const { rerender } = render(<RecordingConsentNotice />);

    fireEvent.click(screen.getByRole("button", { name: /decline recording/i }));

    await waitFor(() => {
      expect(mocks.postVideoConsent).toHaveBeenCalledWith("sessions_1", false);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
    });
    rerender(<RecordingConsentNotice />);
    expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
  });

  it("notifies once again only for a different active recording", async () => {
    setRecording({ isRecording: true, recordingId: "rec_1" });
    const { rerender } = render(<RecordingConsentNotice />);
    fireEvent.click(screen.getByRole("button", { name: /decline recording/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
    });

    // Recording stopped.
    setRecording({ isRecording: false });
    rerender(<RecordingConsentNotice />);

    // A different recording starts later.
    setRecording({ isRecording: true, recordingId: "rec_2" });
    rerender(<RecordingConsentNotice />);

    expect(screen.getByTestId("recording-consent-notice")).toBeTruthy();
  });

  it("does not notify the instructor (the starter)", () => {
    mocks.useUser.mockReturnValue({
      user: { id: "clerk_instructor_1" },
      isLoaded: true,
    });
    setRecording({ isRecording: true, recordingId: "rec_1" });
    render(<RecordingConsentNotice />);

    expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
  });

  it("lets a student allow recording while recording is off without prompting", async () => {
    mocks.useVideoCallContext.mockReturnValue(
      joinedContext({
        session: {
          sessionId: "sessions_1",
          studentId: "clerk_student_1",
          recordingStartedAt: null,
          recordingConsent: false,
        },
      })
    );
    const { rerender } = render(<RecordingConsentNotice />);

    expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
    const allowButton = screen.getByRole("button", {
      name: /allow recording/i,
    });
    fireEvent.click(allowButton);

    await waitFor(() => {
      expect(mocks.postVideoConsent).toHaveBeenCalledWith("sessions_1", true);
    });

    mocks.useVideoCallContext.mockReturnValue(joinedContext());
    rerender(<RecordingConsentNotice />);
    expect(
      screen.queryByRole("button", { name: /allow recording/i })
    ).toBeNull();
  });

  it("does not show the allow-recording control while recording is active", () => {
    mocks.useVideoCallContext.mockReturnValue(
      joinedContext({
        session: {
          sessionId: "sessions_1",
          studentId: "clerk_student_1",
          recordingStartedAt: null,
          recordingConsent: false,
        },
      })
    );
    setRecording({ isRecording: true, recordingId: "rec_1" });
    render(<RecordingConsentNotice />);

    expect(screen.getByTestId("recording-consent-notice")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /allow recording/i })
    ).toBeNull();
  });

  it("does not notify for a recording from a previous session's room", () => {
    mocks.useVideoCallContext.mockReturnValue(
      joinedContext({ joinedSessionId: "sessions_old" })
    );
    setRecording({ isRecording: true, recordingId: "rec_1" });
    render(<RecordingConsentNotice />);

    expect(screen.queryByTestId("recording-consent-notice")).toBeNull();
  });

  it("waits until the joiner is actually joined before prompting", () => {
    mocks.useVideoCallContext.mockReturnValue(
      joinedContext({ status: "joining" })
    );
    setRecording({ isRecording: true, recordingId: "rec_1" });
    const { rerender } = render(<RecordingConsentNotice />);
    expect(screen.queryByTestId("recording-consent-notice")).toBeNull();

    mocks.useVideoCallContext.mockReturnValue(joinedContext({ status: "joined" }));
    rerender(<RecordingConsentNotice />);
    expect(screen.getByTestId("recording-consent-notice")).toBeTruthy();
  });
});
