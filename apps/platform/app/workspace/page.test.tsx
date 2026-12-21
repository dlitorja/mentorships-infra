import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  requireAuth: vi.fn(async () => "user_step90_test_student"),
  getConvexAuthToken: vi.fn(async () => "step90-convex-token"),
  getServerUserRole: vi.fn(async () => ({ role: "student" as const })),
  fetchQuery: vi.fn(),
  fetchMutation: vi.fn(async () => ({
    claimedOnboardingId: null,
    matchedCount: 0,
    skippedCompletedCount: 0,
  })),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => mocks.redirect(url),
}));

vi.mock("@/lib/auth", () => ({
  requireAuth: () => mocks.requireAuth(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  getConvexAuthToken: () => mocks.getConvexAuthToken(),
  getServerUserRole: (...args: unknown[]) => mocks.getServerUserRole(...args),
}));

vi.mock("convex/nextjs", () => ({
  fetchQuery: (...args: unknown[]) => mocks.fetchQuery(...args),
  fetchMutation: (...args: unknown[]) => mocks.fetchMutation(...args),
}));

vi.mock("@/components/navigation/protected-layout", () => ({
  ProtectedLayout: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/workspace/workspace-client-page", () => ({
  default: ({
    workspaces,
  }: {
    workspaces: Array<{ _id: string; name?: string }>;
  }) => (
    <div>
      {workspaces.map((workspace) => (
        <div key={workspace._id}>{workspace.name}</div>
      ))}
    </div>
  ),
}));

const { default: WorkspacePage } = await import("./page");

const STUDENT_CLERK_ID = "user_step90_test_student";
const WORKSPACE = {
  _id: "ws_step90_onboarding",
  name: "emliao+teststudent122026@gmail.com × Test Instructor",
  archivedAt: undefined,
};

describe("student Workspaces page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_step90";
  });

  afterEach(() => {
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  });

  it("redirects a student with one workspace straight into it", async () => {
    mocks.fetchQuery.mockResolvedValueOnce([WORKSPACE]);

    await expect(WorkspacePage()).rejects.toThrow(
      "NEXT_REDIRECT:/workspace/ws_step90_onboarding"
    );
    expect(mocks.fetchQuery).toHaveBeenCalledWith(
      expect.anything(),
      { ownerId: STUDENT_CLERK_ID, includeArchived: true },
      { token: "step90-convex-token" }
    );
    expect(mocks.fetchMutation).not.toHaveBeenCalled();
  });

  it("self-heals a legacy placeholder-owned workspace before giving up on an empty picker", async () => {
    mocks.fetchQuery
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([WORKSPACE]);

    await expect(WorkspacePage()).rejects.toThrow(
      "NEXT_REDIRECT:/workspace/ws_step90_onboarding"
    );
    expect(mocks.fetchMutation).toHaveBeenCalledWith(
      expect.anything(),
      {},
      { token: "step90-convex-token" }
    );
    expect(mocks.fetchQuery).toHaveBeenCalledTimes(2);
  });

  it("renders every returned workspace when the student has multiple", async () => {
    const secondWorkspace = {
      ...WORKSPACE,
      _id: "ws_step90_second",
      name: "Second Workspace",
    };
    mocks.fetchQuery.mockResolvedValueOnce([WORKSPACE, secondWorkspace]);

    const element = await WorkspacePage();
    render(element);

    expect(
      await screen.findByText(
        "emliao+teststudent122026@gmail.com × Test Instructor"
      )
    ).toBeInTheDocument();
    expect(screen.getByText("Second Workspace")).toBeInTheDocument();
    expect(mocks.fetchMutation).not.toHaveBeenCalled();
  });
});
