import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import RootError from "./error";

vi.mock("@/lib/posthog-client", () => ({
  captureClientException: vi.fn(),
}));

afterEach(cleanup);

describe("platform root error boundary", () => {
  it("retries with Next's refetching `retry`, not the non-refetching `reset`", () => {
    const retry = vi.fn();
    const reset = vi.fn();

    render(<RootError error={new Error("boom")} retry={retry} reset={reset} />);
    screen.getByRole("button", { name: /try again/i }).click();

    expect(retry).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
  });

  it("falls back to `reset` when Next does not provide `retry`", () => {
    const reset = vi.fn();

    render(<RootError error={new Error("boom")} reset={reset} />);
    screen.getByRole("button", { name: /try again/i }).click();

    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("shows the digest but never the server error message", () => {
    render(
      <RootError
        error={Object.assign(new Error("ECONNRESET talking to internal.service"), {
          digest: "2031266799",
        })}
        retry={vi.fn()}
      />,
    );

    expect(screen.getByText(/2031266799/)).toBeTruthy();
    expect(screen.queryByText(/ECONNRESET/)).toBeNull();
  });

  it("tolerates a non-Error thrown value", () => {
    render(<RootError error={"plain string rejection"} retry={vi.fn()} />);

    expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
    expect(screen.queryByText(/plain string rejection/)).toBeNull();
  });
});
