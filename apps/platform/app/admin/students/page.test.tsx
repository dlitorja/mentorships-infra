import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "tests/unit/test-utils";
import StudentsPage from "./page";

/**
 * The students list used to forward only `search` to a paginated API (default
 * 20/page), print the loaded-page length as "Showing N results", and fall back
 * to a raw Clerk id as the headline when a student had no email. These tests pin
 * the three fixes: real page numbers, an honest count, and a human headline.
 */
const mocks = vi.hoisted(() => ({
  getAdminStudents: vi.fn(),
  getAdminInstructors: vi.fn(),
  addAdminStudentSessions: vi.fn(),
  getAdminUnlinkedBuyers: vi.fn(),
  linkAdminUnlinkedBuyer: vi.fn(),
  sendAdminUnlinkedBuyerClaimEmail: vi.fn(),
}));

vi.mock("@/lib/queries/api-client", () => ({
  getAdminStudents: mocks.getAdminStudents,
  getAdminInstructors: mocks.getAdminInstructors,
  addAdminStudentSessions: mocks.addAdminStudentSessions,
  getAdminUnlinkedBuyers: mocks.getAdminUnlinkedBuyers,
  linkAdminUnlinkedBuyer: mocks.linkAdminUnlinkedBuyer,
  sendAdminUnlinkedBuyerClaimEmail: mocks.sendAdminUnlinkedBuyerClaimEmail,
  ApiFetchError: class ApiFetchError extends Error {
    constructor(
      message: string,
      public readonly status: number,
      public readonly data: unknown = null
    ) {
      super(message);
      this.name = "ApiFetchError";
    }
  },
}));

function student(overrides: Record<string, unknown> = {}) {
  return {
    userId: "user_abc123",
    email: null,
    firstName: null,
    lastName: null,
    sessionPacks: [],
    ...overrides,
  };
}

function response(items: unknown[], total: number, page = 1) {
  return { items, total, page, pageSize: 20 };
}

beforeEach(() => {
  mocks.getAdminStudents.mockReset();
  mocks.getAdminInstructors.mockReset();
  mocks.addAdminStudentSessions.mockReset();
  mocks.getAdminUnlinkedBuyers.mockReset();
  mocks.linkAdminUnlinkedBuyer.mockReset();
  mocks.sendAdminUnlinkedBuyerClaimEmail.mockReset();
  mocks.getAdminInstructors.mockResolvedValue({ instructors: [] });
  mocks.getAdminUnlinkedBuyers.mockResolvedValue({
    generatedAt: Date.now(),
    cutoff: Date.now() - 86_400_000,
    totalEmails: 0,
    totalPacks: 0,
    totalSeats: 0,
    truncated: false,
    groups: [],
  });
});

describe("StudentsPage", () => {
  it("reports the real page window and headlines people by name", async () => {
    mocks.getAdminStudents.mockResolvedValue(
      response(
        [
          student({ userId: "user_1", email: "ada@example.com", firstName: "Ada", lastName: "Lovelace" }),
          student({ userId: "user_2", email: "bob@example.com", firstName: "Bob" }),
        ],
        22,
        1
      )
    );

    renderWithProviders(<StudentsPage />);

    expect(await screen.findByText("Ada Lovelace")).toBeInTheDocument();
    // Email is secondary, not the headline.
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    // 2 items on page 2 of a 22-row result set.
    expect(screen.getByText("Showing 1–2 of 22")).toBeInTheDocument();
  });

  it("lists an unlinked buyer and links the same address on demand", async () => {
    mocks.getAdminStudents.mockResolvedValue(response([], 0));
    mocks.getAdminUnlinkedBuyers.mockResolvedValue({
      generatedAt: Date.now(),
      cutoff: Date.now() - 86_400_000,
      totalEmails: 1,
      totalPacks: 1,
      totalSeats: 1,
      truncated: false,
      groups: [
        {
          email: "buyer@example.com",
          packCount: 1,
          seatCount: 1,
          workspaceCount: 1,
          remainingSessions: 3,
          totalSessions: 4,
          oldestAt: Date.now() - 3 * 86_400_000,
          sessionPackIds: ["pack_1"],
          seatReservationIds: ["seat_1"],
          workspaceIds: ["workspace_1"],
        },
      ],
    });
    mocks.linkAdminUnlinkedBuyer.mockResolvedValue({
      ok: true,
      email: "buyer@example.com",
      clerkUserId: "user_buyer",
      linked: { sessionPacks: 1, seatReservations: 1, workspaces: 1 },
    });

    renderWithProviders(<StudentsPage />);

    expect(await screen.findByText("buyer@example.com")).toBeInTheDocument();
    expect(
      screen.getByText(/1 pack\(s\) · 1 seat\(s\) · 1 workspace\(s\)/)
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Link to account/i }));

    await waitFor(() =>
      expect(mocks.linkAdminUnlinkedBuyer).toHaveBeenCalledWith(
        "buyer@example.com"
      )
    );
    expect(
      await screen.findByText(/Linked 1 pack\(s\), 1 seat\(s\), 1 workspace\(s\)/)
    ).toBeInTheDocument();
  });

  it("keeps buyers visible while scanning the next batch", async () => {
    mocks.getAdminStudents.mockResolvedValue(response([], 0));
    const buyer = (email: string) => ({
      email,
      packCount: 1,
      seatCount: 0,
      workspaceCount: 0,
      remainingSessions: 3,
      totalSessions: 4,
      oldestAt: Date.now() - 3 * 86_400_000,
      sessionPackIds: ["pack_1"],
      seatReservationIds: [],
      workspaceIds: [],
    });
    mocks.getAdminUnlinkedBuyers.mockImplementation(async (cursors: unknown) => {
      if (cursors) {
        return {
          generatedAt: Date.now(),
          cutoff: Date.now() - 86_400_000,
          totalEmails: 1,
          totalPacks: 1,
          totalSeats: 0,
          truncated: false,
          displayLimited: false,
          nextCursor: null,
          groups: [buyer("second@example.com")],
        };
      }
      return {
        generatedAt: Date.now(),
        cutoff: Date.now() - 86_400_000,
        totalEmails: 1,
        totalPacks: 1,
        totalSeats: 0,
        truncated: true,
        nextCursor: "first@example.com",
        groups: [buyer("first@example.com")],
      };
    });

    renderWithProviders(<StudentsPage />);

    expect(await screen.findByText("first@example.com")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /Scan next batch/i })
    );

    expect(await screen.findByText("second@example.com")).toBeInTheDocument();
    // The first-window buyer stays on screen instead of being replaced.
    expect(screen.getByText("first@example.com")).toBeInTheDocument();
    expect(mocks.getAdminUnlinkedBuyers).toHaveBeenCalledWith(
      "first@example.com"
    );
  });

  it("does not offer Scan next batch when the display limit cut the page", async () => {
    mocks.getAdminStudents.mockResolvedValue(response([], 0));
    mocks.getAdminUnlinkedBuyers.mockResolvedValue({
      generatedAt: Date.now(),
      cutoff: Date.now() - 86_400_000,
      totalEmails: 2,
      totalPacks: 2,
      totalSeats: 0,
      truncated: true,
      displayLimited: true,
      nextCursor: "a@example.com",
      groups: [
        {
          email: "a@example.com",
          packCount: 1,
          seatCount: 0,
          workspaceCount: 0,
          remainingSessions: 3,
          totalSessions: 4,
          oldestAt: Date.now() - 3 * 86_400_000,
          sessionPackIds: ["pack_1"],
          seatReservationIds: [],
          workspaceIds: [],
        },
      ],
    });

    renderWithProviders(<StudentsPage />);

    expect(await screen.findByText("a@example.com")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Scan next batch/i })
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/Link these,\s*then refresh for the rest/i)
    ).toBeInTheDocument();
  });

  it("shows the server explanation when a link is refused", async () => {
    mocks.getAdminStudents.mockResolvedValue(response([], 0));
    mocks.getAdminUnlinkedBuyers.mockResolvedValue({
      generatedAt: Date.now(),
      cutoff: Date.now() - 86_400_000,
      totalEmails: 1,
      totalPacks: 1,
      totalSeats: 0,
      truncated: false,
      groups: [
        {
          email: "buyer@example.com",
          packCount: 1,
          seatCount: 0,
          workspaceCount: 0,
          remainingSessions: 3,
          totalSessions: 4,
          oldestAt: Date.now() - 3 * 86_400_000,
          sessionPackIds: ["pack_1"],
          seatReservationIds: [],
          workspaceIds: [],
        },
      ],
    });
    mocks.linkAdminUnlinkedBuyer.mockRejectedValue(
      Object.assign(new Error("Request failed"), {
        data: {
          error:
            "That account has not signed in yet, so ownership cannot be confirmed.",
          code: "account_not_synced",
        },
      })
    );

    renderWithProviders(<StudentsPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: /Link to account/i })
    );

    expect(
      await screen.findByText(/has not signed in yet/)
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/No account uses this address yet/)
    ).not.toBeInTheDocument();
  });

  it("shows a refunded pack as refunded, not as remaining sessions", async () => {
    mocks.getAdminStudents.mockResolvedValue(
      response(
        [
          student({
            userId: "user_refunded",
            email: "refunded@example.com",
            firstName: "Refunded",
            lastName: "Student",
            sessionPacks: [
              {
                id: "pack_refunded",
                instructorId: "inst_1",
                instructorName: "Peter Mohrbacher",
                instructorSlug: "peter",
                totalSessions: 1,
                remainingSessions: 1,
                status: "refunded",
                purchasedAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
              },
            ],
          }),
        ],
        1
      )
    );

    renderWithProviders(<StudentsPage />);

    expect(await screen.findByText(/Peter Mohrbacher: Refunded/)).toBeInTheDocument();
    // A closed pack must not advertise remaining sessions.
    expect(screen.queryByText(/1\/1 remaining/)).not.toBeInTheDocument();
  });

  it("never renders a raw Clerk id as the headline", async () => {
    mocks.getAdminStudents.mockResolvedValue(
      response([student({ userId: "user_no_name_9Q", email: null })], 1)
    );

    renderWithProviders(<StudentsPage />);

    expect(await screen.findByText("Student (no name or email on file)")).toBeInTheDocument();
    // The id is still available, but labelled and secondary.
    expect(screen.getByText(/Clerk ID: user_no_name_9Q/)).toBeInTheDocument();
  });

  it("pages forward through the pager", async () => {
    mocks.getAdminStudents
      .mockResolvedValueOnce(response([student({ userId: "user_a", firstName: "Ada" })], 22, 1))
      .mockResolvedValueOnce(response([student({ userId: "user_b", firstName: "Bob" })], 22, 2));

    renderWithProviders(<StudentsPage />);

    expect(await screen.findByText("Ada")).toBeInTheDocument();
    expect(screen.getByText("Showing 1–1 of 22")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /next/i }));

    await waitFor(() => expect(screen.getByText("Bob")).toBeInTheDocument());
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
  });

  it("does not present a degraded response as an empty roster", async () => {
    // The API answers 206 with an empty list when Convex fails; the page must
    // not invite the admin to "invite a student" in that state.
    mocks.getAdminStudents.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      degraded: true,
    });

    renderWithProviders(<StudentsPage />);

    expect(await screen.findByText(/Partial data/)).toBeInTheDocument();
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    expect(screen.queryByText("No students yet")).not.toBeInTheDocument();
  });

  it("shows a retryable error instead of an empty roster", async () => {
    mocks.getAdminStudents.mockRejectedValue(new Error("Convex unavailable"));

    renderWithProviders(<StudentsPage />);

    expect(await screen.findByText(/Couldn't load students/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText(/No students yet/)).not.toBeInTheDocument();
  });

  it("distinguishes no-matches from an empty roster", async () => {
    mocks.getAdminStudents.mockResolvedValue(response([], 0));

    renderWithProviders(<StudentsPage />);

    expect(await screen.findByText("No students yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /invite a student/i })).toBeInTheDocument();
  });
});
