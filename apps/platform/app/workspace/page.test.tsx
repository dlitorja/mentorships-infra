import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

type ClaimResult = {
  claimedOnboardingId: null;
  matchedCount: number;
  skippedCompletedCount: number;
};

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  requireAuth: vi.fn(async (): Promise<string> => "user_step90_test_student"),
  getConvexAuthToken: vi.fn(async (): Promise<string> => "step90-convex-token"),
  getServerUserRole: vi.fn(async (): Promise<{ role: "student" }> => ({
    role: "student" as const,
  })),
  fetchQuery: vi.fn((): Promise<unknown> => Promise.resolve(undefined)),
  fetchMutation: vi.fn(async (): Promise<ClaimResult> => ({
    claimedOnboardingId: null,
    matchedCount: 0,
    skippedCompletedCount: 0,
  })),
}));

vi.mock(
  "next/navigation",
  (): { redirect: (url: string) => never } => ({
    redirect: (url: string): never => mocks.redirect(url),
  })
);

vi.mock(
  "@/lib/auth",
  (): { requireAuth: () => Promise<string> } => ({
    requireAuth: (): Promise<string> => mocks.requireAuth(),
  })
);

vi.mock(
  "@/lib/auth-helpers",
  (): {
    getConvexAuthToken: () => Promise<string>;
    getServerUserRole: () => Promise<{ role: "student" }>;
  } => ({
    getConvexAuthToken: (): Promise<string> => mocks.getConvexAuthToken(),
    getServerUserRole: (): Promise<{ role: "student" }> =>
      mocks.getServerUserRole(),
  })
);

vi.mock(
  "convex/nextjs",
  (): {
    fetchQuery: (...args: unknown[]) => Promise<unknown>;
    fetchMutation: (...args: unknown[]) => Promise<ClaimResult>;
  } => ({
    fetchQuery: (...args: unknown[]): Promise<unknown> =>
      mocks.fetchQuery(...args),
    fetchMutation: (...args: unknown[]): Promise<ClaimResult> =>
      mocks.fetchMutation(...args),
  })
);

vi.mock(
  "@/components/navigation/protected-layout",
  (): {
    ProtectedLayout: (props: { children: React.ReactNode }) => React.ReactElement;
  } => ({
    ProtectedLayout: ({
      children,
    }: {
      children: React.ReactNode;
    }): React.ReactElement => <div>{children}</div>,
  })
);

vi.mock(
  "@/components/workspace/workspace-client-page",
  (): {
    default: (props: {
      workspaces: Array<{ _id: string; name?: string }>;
    }) => React.ReactElement;
  } => ({
    default: ({
      workspaces,
    }: {
      workspaces: Array<{ _id: string; name?: string }>;
    }): React.ReactElement => (
      <div>
        {workspaces.map((workspace) => (
          <div key={workspace._id}>{workspace.name}</div>
        ))}
      </div>
    ),
  })
);

const { default: WorkspacePage } = await import("./page");

const STUDENT_CLERK_ID = "user_step90_test_student";
const WORKSPACE = {
  _id: "ws_step90_onboarding",
  name: "emliao+teststudent122026@gmail.com × Test Instructor",
  archivedAt: undefined,
};

describe("student Workspaces page", () => {
  beforeEach((): void => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = "pk_test_step90";
  });

  afterEach((): void => {
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  });

  it("redirects a student with one workspace straight into it", async (): Promise<void> => {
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

  it("self-heals a legacy placeholder-owned workspace before giving up on an empty picker", async (): Promise<void> => {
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

  it("renders every returned workspace when the student has multiple", async (): Promise<void> => {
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
