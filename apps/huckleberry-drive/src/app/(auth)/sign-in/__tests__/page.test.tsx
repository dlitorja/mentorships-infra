import React from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

const captured = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}));

vi.mock("@clerk/nextjs", async () => {
  const ReactModule = await import("react");
  return {
    SignIn: (props: Record<string, unknown>) => {
      captured.props = props;
      return ReactModule.createElement("div", {
        "data-testid": "clerk-sign-in",
      });
    },
  };
});

import SignInPage from "../[[...sign-in]]/page";

describe("SignInPage", () => {
  it("mounts <SignIn> at the basePath-prefixed sign-in path", () => {
    render(<SignInPage />);

    // Without this prop Clerk's path routing receives `/sign-in` (Next strips
    // the basePath from usePathname) and renders an empty container at
    // /drive/sign-in.
    expect(captured.props?.path).toBe("/drive/sign-in");
  });
});
