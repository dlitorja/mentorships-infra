// P1 video-call rejoin fix (Tech Queue id 33): banner behavior.
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

import {
  VideoCallContext,
  type VideoCallContextValue,
} from "@/lib/video/video-context";
import { CallRejoinBanner } from "./call-rejoin-banner";

function renderBanner(overrides: Partial<VideoCallContextValue> = {}) {
  const value = {
    workspaceId: "ws_1",
    session: {
      sessionId: "session_new",
      scheduledAt: 0,
      status: "active",
      startedAt: 1,
      videoRoomName: "mentorship-session_new",
      videoRoomUrl: "https://huckleberryartinc.daily.co/mentorship-session_new",
      participantName: "Instructor",
      studentId: "user_student",
      windowOpensAt: 0,
      windowClosesAt: 1,
      recordingConsent: true,
    },
    isSessionLoading: false,
    status: "idle",
    isMuted: false,
    isCameraOff: true,
    isScreenSharing: false,
    isPictureInPicture: false,
    participantCount: 0,
    remoteParticipantName: null,
    errorMessage: null,
    durationSeconds: 0,
    rejoinNotice: { previousSessionId: "session_old", currentSessionId: "session_new" },
    dismissRejoinNotice: vi.fn(),
    join: vi.fn(),
    requestJoin: vi.fn(),
    guardJoinAgainstSessionExpiry: () => false,
    leave: vi.fn(),
    toggleMute: vi.fn(),
    toggleCamera: vi.fn(),
    toggleScreenShare: vi.fn(),
    togglePictureInPicture: vi.fn(),
    ...overrides,
  } as unknown as VideoCallContextValue;

  return render(
    <VideoCallContext.Provider value={value}>
      <CallRejoinBanner />
    </VideoCallContext.Provider>
  );
}

afterEach(cleanup);

describe("CallRejoinBanner", () => {
  it("explains that the old call ended and a new call is available", () => {
    renderBanner();
    expect(
      screen.getByText(/A new call is in progress/i)
    ).toBeTruthy();
  });

  it("says the call ended when there is no new active call", () => {
    renderBanner({
      session: {
        sessionId: "session_next",
        scheduledAt: 0,
        status: "scheduled",
        startedAt: null,
        videoRoomName: null,
        videoRoomUrl: null,
        participantName: "",
        studentId: "user_student",
        windowOpensAt: 0,
        windowClosesAt: 1,
        recordingConsent: true,
      },
    });
    expect(screen.getByText(/You can join again when a new call starts/i)).toBeTruthy();
  });

  it("stays hidden while the user is in a call", () => {
    const { container } = renderBanner({ status: "joined" });
    expect(container.innerHTML).toBe("");
  });

  it("is dismissible", () => {
    const dismissRejoinNotice = vi.fn();
    renderBanner({ dismissRejoinNotice });
    fireEvent.click(
      screen.getByRole("button", { name: /dismiss call ended notice/i })
    );
    expect(dismissRejoinNotice).toHaveBeenCalledTimes(1);
  });
});
