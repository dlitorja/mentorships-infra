import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  auth: {
    isLoaded: true,
    isSignedIn: true,
    getToken: vi.fn(),
  },
  navigateToDownload: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@clerk/nextjs", () => ({
  useAuth: () => mocks.auth,
}));

vi.mock("@/lib/download-navigation", () => ({
  navigateToDownload: mocks.navigateToDownload,
}));

import { SharedDownloadButton } from "../shared-download-button";

describe("SharedDownloadButton", () => {
  beforeEach(() => {
    mocks.auth.isLoaded = true;
    mocks.auth.isSignedIn = true;
    mocks.auth.getToken.mockReset().mockResolvedValue("convex-jwt");
    mocks.navigateToDownload.mockReset();
    mocks.fetch.mockReset();
    vi.stubGlobal("fetch", mocks.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("enables download and triggers the signed URL for an authenticated user", async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        downloadUrl: "https://downloads.example/signed-file",
      }),
    });

    render(<SharedDownloadButton token="share-token-1234567890" />);

    const button = screen.getByRole("button", { name: "Download file" });
    expect((button as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(button);

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    expect(mocks.auth.getToken).toHaveBeenCalledWith({ template: "convex" });
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/drive/api/shared/share-token-1234567890",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ convexToken: "convex-jwt" }),
      })
    );
    await waitFor(() =>
      expect(mocks.navigateToDownload).toHaveBeenCalledWith(
        "https://downloads.example/signed-file"
      )
    );
  });

  it("keeps the download button disabled and gated for an unauthenticated user", () => {
    mocks.auth.isSignedIn = false;

    render(<SharedDownloadButton token="share-token-1234567890" />);

    const button = screen.getByRole("button", { name: "Download file" });
    expect((button as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(button);

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.auth.getToken).not.toHaveBeenCalled();
    expect(mocks.navigateToDownload).not.toHaveBeenCalled();
  });

  it("keeps the download button disabled until Clerk auth has loaded", () => {
    mocks.auth.isLoaded = false;
    mocks.auth.isSignedIn = false;

    render(<SharedDownloadButton token="share-token-1234567890" />);

    expect(
      (screen.getByRole("button", { name: "Download file" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
  });
});
