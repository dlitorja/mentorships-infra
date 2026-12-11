import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, act } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  onBatchComplete: null as
    | ((result: { hadError: boolean }) => void)
    | null,
  router: {
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
    back: vi.fn(),
    prefetch: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => mocks.router,
  usePathname: () => "/uploads",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/components/upload-zone", async () => {
  const ReactModule = await import("react");
  function UploadZone(props: {
    onBatchComplete?: (result: { hadError: boolean }) => void;
  }): React.ReactElement {
    mocks.onBatchComplete = props.onBatchComplete ?? null;
    return ReactModule.createElement("div", { "data-testid": "upload-zone" });
  }
  return { UploadZone };
});

vi.mock("@/components/video-editor-instructor-select", async () => {
  const ReactModule = await import("react");
  return {
    UNASSIGNED_INSTRUCTOR_VALUE: "__unassigned__",
    VideoEditorInstructorSelect: () =>
      ReactModule.createElement("div", { "data-testid": "instructor-select" }),
  };
});

import { UploadsClient } from "../uploads-client";

describe("UploadsClient batch completion navigation", () => {
  beforeEach(() => {
    mocks.onBatchComplete = null;
    mocks.router.push.mockReset();
  });

  it("stays on the upload page when the batch had an error", async () => {
    render(
      <UploadsClient
        userRole="instructor"
        instructors={[]}
        canUploadUnassigned={false}
      />
    );

    await act(async () => {
      mocks.onBatchComplete?.({ hadError: true });
    });

    expect(mocks.router.push).not.toHaveBeenCalled();
  });

  it("navigates to the dashboard when every file succeeded", async () => {
    render(
      <UploadsClient
        userRole="instructor"
        instructors={[]}
        canUploadUnassigned={false}
      />
    );

    await act(async () => {
      mocks.onBatchComplete?.({ hadError: false });
    });

    expect(mocks.router.push).toHaveBeenCalledWith("/dashboard?uploaded=1");
  });
});
