import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  convexServerCall: vi.fn(),
  revokeClerkUserAccess: vi.fn(),
  reportError: vi.fn(),
  reportInfo: vi.fn(),
}));

vi.mock("../../../apps/platform/inngest/client", () => ({
  inngest: {
    createFunction: vi.fn((config, handler) => ({ ...config, handler })),
  },
}));
vi.mock("../../../apps/platform/lib/convex-server-call", () => ({
  convexServerCall: mocks.convexServerCall,
}));
vi.mock("../../../apps/platform/lib/clerk-revocation", () => ({
  revokeClerkUserAccess: mocks.revokeClerkUserAccess,
}));
vi.mock("../../../apps/platform/lib/observability", () => ({
  reportError: mocks.reportError,
  reportInfo: mocks.reportInfo,
}));

const { handleClerkUserDeleted } = await import(
  "../../../apps/platform/inngest/functions/clerk-user-deleted"
);

const handler = (
  handleClerkUserDeleted as unknown as {
    handler: (args: {
      event: { data: Record<string, unknown> };
      step: { run: (id: string, cb: () => Promise<unknown>) => Promise<unknown> };
    }) => Promise<Record<string, unknown>>;
  }
).handler;

const step = {
  run: async (_id: string, cb: () => Promise<unknown>) => cb(),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("handleClerkUserDeleted", () => {
  it("applies receipt, revokes Clerk access, records result, and returns completed", async () => {
    mocks.convexServerCall
      .mockResolvedValueOnce({
        receiptId: "receipt_1",
        receiptKey: "clerk-user-deleted:user_synthetic_deleted",
        status: "completed",
        noOp: false,
        needsRevocation: true,
        revocationTarget: {
          clerkUserId: "user_synthetic_deleted",
          emails: ["synthetic@example.test"],
          invitationIds: ["inv_1"],
        },
        linkedUserCount: 1,
        deactivatedInstructorCount: 1,
        cancelledHdInvitationCount: 1,
        cancelledStudentInvitationCount: 1,
        attempts: 1,
      })
      .mockResolvedValueOnce({ ok: true });
    mocks.revokeClerkUserAccess.mockResolvedValue({
      sessionsRevoked: 2,
      invitationsRevoked: 1,
      errorCodes: [],
    });

    const result = await handler({
      event: {
        data: {
          userId: "user_synthetic_deleted",
          clerkUserId: "user_synthetic_deleted",
          eventId: "evt_1",
          occurredAt: 1_700_000_000_000,
        },
      },
      step,
    });

    expect(mocks.convexServerCall).toHaveBeenNthCalledWith(
      1,
      "/internal/clerk-user-deleted",
      {
        clerkUserId: "user_synthetic_deleted",
        eventId: "evt_1",
        occurredAt: 1_700_000_000_000,
        source: "platform_clerk_webhook",
      }
    );
    expect(mocks.revokeClerkUserAccess).toHaveBeenCalledWith({
      clerkUserId: "user_synthetic_deleted",
      emails: ["synthetic@example.test"],
      invitationIds: ["inv_1"],
    });
    expect(mocks.convexServerCall).toHaveBeenNthCalledWith(
      2,
      "/internal/clerk-user-deleted/revocation-result",
      {
        clerkUserId: "user_synthetic_deleted",
        success: true,
        sessionsRevoked: 2,
        invitationsRevoked: 1,
      }
    );
    expect(result).toMatchObject({
      processed: true,
      status: "completed",
      noOp: false,
    });
  });

  it("replay of a completed receipt is a no-op with no Clerk revocation call", async () => {
    mocks.convexServerCall.mockResolvedValueOnce({
      receiptId: "receipt_1",
      receiptKey: "clerk-user-deleted:user_synthetic_deleted",
      status: "completed",
      noOp: true,
      needsRevocation: false,
      revocationTarget: null,
      linkedUserCount: 1,
      deactivatedInstructorCount: 1,
      cancelledHdInvitationCount: 0,
      cancelledStudentInvitationCount: 0,
      attempts: 2,
    });

    const result = await handler({
      event: { data: { userId: "user_synthetic_deleted" } },
      step,
    });
    expect(result).toMatchObject({
      processed: true,
      status: "completed",
      noOp: true,
    });
    expect(mocks.revokeClerkUserAccess).not.toHaveBeenCalled();
    expect(mocks.convexServerCall).toHaveBeenCalledTimes(1);
  });

  it("records failed Clerk revocation and throws for Inngest retry", async () => {
    mocks.convexServerCall
      .mockResolvedValueOnce({
        receiptId: "receipt_2",
        receiptKey: "clerk-user-deleted:user_synthetic_deleted",
        status: "completed",
        noOp: false,
        needsRevocation: true,
        revocationTarget: {
          clerkUserId: "user_synthetic_deleted",
          emails: [],
          invitationIds: [],
        },
        linkedUserCount: 1,
        deactivatedInstructorCount: 0,
        cancelledHdInvitationCount: 0,
        cancelledStudentInvitationCount: 0,
        attempts: 1,
      })
      .mockResolvedValueOnce({ ok: true });
    mocks.revokeClerkUserAccess.mockResolvedValue({
      sessionsRevoked: 0,
      invitationsRevoked: 0,
      errorCodes: ["session_revoke_failed"],
    });

    await expect(
      handler({
        event: { data: { clerkUserId: "user_synthetic_deleted" } },
        step,
      })
    ).rejects.toThrow(/session_revoke_failed/);
    expect(mocks.convexServerCall).toHaveBeenNthCalledWith(
      2,
      "/internal/clerk-user-deleted/revocation-result",
      expect.objectContaining({ success: false })
    );
  });

  it("does not silently succeed when reconciliation is required", async () => {
    mocks.convexServerCall.mockResolvedValueOnce({
      receiptId: "receipt_3",
      receiptKey: "clerk-user-deleted:user_synthetic_missing",
      status: "needs_operator_reconciliation",
      noOp: false,
      needsRevocation: false,
      revocationTarget: null,
      linkedUserCount: 0,
      deactivatedInstructorCount: 0,
      cancelledHdInvitationCount: 0,
      cancelledStudentInvitationCount: 0,
      attempts: 1,
      error: "No linked user record found for Clerk user",
    });

    const result = await handler({
      event: { data: { clerkUserId: "user_synthetic_missing" } },
      step,
    });
    expect(result).toMatchObject({
      processed: false,
      status: "needs_operator_reconciliation",
    });
    expect(mocks.reportError).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "inngest:clerk-user-deleted",
        level: "error",
      })
    );
  });
});
