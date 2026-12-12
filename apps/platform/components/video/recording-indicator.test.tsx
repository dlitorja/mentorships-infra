// Tech Queue id 34: both parties see the shared recording state.
import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  isRecording: false,
}));

vi.mock("@daily-co/daily-react", () => ({
  useRecording: () => ({ isRecording: mocks.isRecording }),
}));

import { RecordingIndicator } from "./recording-indicator";

afterEach(cleanup);

describe("<RecordingIndicator>", () => {
  it("renders for every participant while recording", () => {
    mocks.isRecording = true;
    render(<RecordingIndicator />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByText("Recording")).toBeTruthy();
  });

  it("renders nothing when no recording is active", () => {
    mocks.isRecording = false;
    const { container } = render(<RecordingIndicator />);
    expect(container.innerHTML).toBe("");
  });
});
