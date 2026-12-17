// Join flow: the student joiner is not prompted before joining when no
// recording is known to be active; the starter (instructor) still
// chooses their recording preference before joining.
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  useUser: vi.fn(),
  useVideoCallContext: vi.fn(),
  join: vi.fn(),
  leave: vi.fn(),
}));

vi.mock("@clerk/nextjs", () => ({
  useUser: () => mocks.useUser(),
}));

vi.mock("@/lib/video/video-context", () => ({
  useVideoCallContext: () => mocks.useVideoCallContext(),
}));

vi.mock("@/components/video/consent-modal", () => ({
  ConsentModal: ({ open, mode }: { open: boolean; mode?: string }) =>
    open ? (
      <div data-testid="consent-modal" data-mode={mode ?? "join"}>
        Recording consent
      </div>
    ) : null,
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn() },
}));

import { CallStatusPill } from "./call-status-pill";

function context(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    session: {
      sessionId: "sessions_1",
      status: "active",
      studentId: "clerk_student_1",
      recordingConsent: true,
      windowOpensAt: Date.now() - 1_000,
      windowClosesAt: Date.now() + 3_600_000,
    },
    status: "idle",
    durationSeconds: 0,
    errorMessage: null,
    join: mocks.join,
    leave: mocks.leave,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.join.mockResolvedValue(undefined);
  mocks.useUser.mockReturnValue({
    user: { id: "clerk_student_1" },
    isLoaded: true,
  });
  mocks.useVideoCallContext.mockReturnValue(context());
  cleanup();
});

afterEach(cleanup);

describe("<CallStatusPill> join flow", () => {
  it("joins a student directly without a recording prompt", async () => {
    render(<CallStatusPill />);

    fireEvent.click(
      screen.getByRole("button", { name: /join video call/i })
    );

    await waitFor(() => {
      expect(mocks.join).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("consent-modal")).toBeNull();
  });

  it("keeps the starter's consent choice before the instructor joins", () => {
    mocks.useUser.mockReturnValue({
      user: { id: "clerk_instructor_1" },
      isLoaded: true,
    });
    render(<CallStatusPill />);

    fireEvent.click(
      screen.getByRole("button", { name: /join video call/i })
    );

    expect(screen.getByTestId("consent-modal")).toBeTruthy();
    expect(mocks.join).not.toHaveBeenCalled();
  });
});
