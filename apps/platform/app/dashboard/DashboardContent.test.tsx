import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  useActiveSessionPacksByUser: vi.fn((): unknown => undefined),
  useInstructor: vi.fn((): unknown => undefined),
  useInstructorByUserId: vi.fn((): unknown => undefined),
}));

vi.mock(
  "@clerk/nextjs",
  (): {
    useUser: () => {
      user: {
        id: string;
        publicMetadata: { role: string };
        externalAccounts: unknown[];
      };
      isLoaded: boolean;
    };
  } => ({
    useUser: (): {
      user: {
        id: string;
        publicMetadata: { role: string };
        externalAccounts: unknown[];
      };
      isLoaded: boolean;
    } => ({
      user: {
        id: "user_step90_test_student",
        publicMetadata: { role: "student" },
        externalAccounts: [],
      },
      isLoaded: true,
    }),
  })
);

vi.mock(
  "next/link",
  (): {
    default: (props: {
      href: string;
      children?: React.ReactNode;
      [key: string]: unknown;
    }) => React.ReactElement;
  } => ({
    default: ({
      href,
      children,
      ...rest
    }: {
      href: string;
      children?: React.ReactNode;
      [key: string]: unknown;
    }): React.ReactElement => (
      <a href={href} {...rest}>
        {children}
      </a>
    ),
  })
);

vi.mock(
  "@/lib/queries/convex/use-session-packs",
  (): {
    useActiveSessionPacksByUser: (...args: unknown[]) => unknown;
  } => ({
    useActiveSessionPacksByUser: (...args: unknown[]): unknown =>
      mocks.useActiveSessionPacksByUser(...args),
  })
);

vi.mock(
  "@/lib/queries/convex/use-instructors",
  (): {
    useInstructor: (...args: unknown[]) => unknown;
    useInstructorByUserId: (...args: unknown[]) => unknown;
  } => ({
    useInstructor: (...args: unknown[]): unknown =>
      mocks.useInstructor(...args),
    useInstructorByUserId: (...args: unknown[]): unknown =>
      mocks.useInstructorByUserId(...args),
  })
);

vi.mock(
  "@/lib/queries/convex/use-onboarding-views",
  (): {
    useStudentOnboardingGateForCurrentUser: () => { data: null };
  } => ({
    useStudentOnboardingGateForCurrentUser: (): { data: null } => ({
      data: null,
    }),
  })
);

vi.mock(
  "@/lib/queries/api-client",
  (): { syncDiscordRole: () => Promise<{ ok: boolean }> } => ({
    syncDiscordRole: vi.fn(async (): Promise<{ ok: boolean }> => ({ ok: true })),
  })
);

vi.mock(
  "@/components/onboarding/onboarding-gate-banner",
  (): { OnboardingWelcomeCard: () => null } => ({
    OnboardingWelcomeCard: (): null => null,
  })
);

vi.mock(
  "@/components/posthog/dashboard-instructor-hint",
  (): { DashboardInstructorHint: () => null } => ({
    DashboardInstructorHint: (): null => null,
  })
);

const { DashboardContent } = await import("./DashboardContent");

const STUDENT_CLERK_ID = "user_step90_test_student";
const INSTRUCTOR_ID = "jx7instr01step90instructor";

describe("student DashboardContent assigned instructor", () => {
  beforeEach((): void => {
    vi.clearAllMocks();
    mocks.useInstructorByUserId.mockReturnValue({ data: null });
  });

  afterEach((): void => {
    cleanup();
  });

  it("shows the assigned instructor from the student's active session pack", async (): Promise<void> => {
    mocks.useInstructor.mockReturnValue({
      data: { name: "Test Instructor" },
      isLoading: false,
    });
    mocks.useActiveSessionPacksByUser.mockReturnValue({
      data: [
        {
          _id: "pack_step90",
          instructorId: INSTRUCTOR_ID,
          totalSessions: 4,
          remainingSessions: 4,
          purchasedAt: Date.now(),
        },
      ],
      isLoading: false,
    });

    render(<DashboardContent />);

    expect(mocks.useActiveSessionPacksByUser).toHaveBeenCalledWith(
      STUDENT_CLERK_ID
    );
    expect(await screen.findByText("Test Instructor")).toBeInTheDocument();
    expect(
      screen.queryByText(/don't have any instructors yet/i)
    ).not.toBeInTheDocument();
  });

  it("keeps the empty state when the student has no active session pack", (): void => {
    mocks.useInstructor.mockReturnValue({ data: null, isLoading: false });
    mocks.useActiveSessionPacksByUser.mockReturnValue({
      data: [],
      isLoading: false,
    });

    render(<DashboardContent />);

    expect(
      screen.getByText(/don't have any instructors yet/i)
    ).toBeInTheDocument();
  });
});
