import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  verifyWebhook: vi.fn(),
  fetchAction: vi.fn(),
  convexServerCall: vi.fn(),
  revokeClerkUserAccess: vi.fn(),
}));

vi.mock("@clerk/nextjs/webhooks", () => ({
  verifyWebhook: mocks.verifyWebhook,
}));
vi.mock("convex/nextjs", () => ({
  fetchAction: mocks.fetchAction,
}));
vi.mock("@/convex/_generated/api", () => ({
  api: {
    hdInvitations: {
      acceptHdInvitationFromClerk: "hdInvitations.acceptHdInvitationFromClerk",
    },
  },
}));
vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall: mocks.convexServerCall,
}));
vi.mock("@/lib/clerk-revocation", () => ({
  revokeClerkUserAccess: mocks.revokeClerkUserAccess,
}));

const { POST } = await import("./route");

function request(headers: Record<string, string> = {}) {
  return new NextRequest("https://drive.test/drive/api/webhooks/clerk", {
    method: "POST",
    headers,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CLERK_WEBHOOK_SIGNING_SECRET = "test-signing-secret";
  process.env.CONVEX_WEBHOOK_SECRET = "test-convex-secret";
});

describe("Drive Clerk webhook parity", () => {
  it("processes user.deleted through receipt-first Convex endpoint and Clerk revocation", async () => {
    mocks.verifyWebhook.mockResolvedValue({
      type: "user.deleted",
      data: { id: "user_synthetic_deleted" },
    });
    mocks.convexServerCall.mockImplementation(async (path: string) => {
      if (path === "/internal/clerk-user-deleted") {
        return {
          receiptKey: "clerk-user-deleted:user_synthetic_deleted",
          status: "completed",
          noOp: false,
          needsRevocation: true,
          revocationTarget: {
            clerkUserId: "user_synthetic_deleted",
            emails: ["synthetic@example.test"],
            invitationIds: ["inv_1"],
          },
        };
      }
      return { ok: true };
    });
    mocks.revokeClerkUserAccess.mockResolvedValue({
      sessionsRevoked: 1,
      invitationsRevoked: 1,
      errorCodes: [],
    });

    const response = await POST(
      request({ "svix-id": "msg_drive_deleted_1" })
    );

    expect(response.status).toBe(200);
    expect(mocks.convexServerCall).toHaveBeenCalledWith(
      "/internal/clerk-user-deleted",
      {
        clerkUserId: "user_synthetic_deleted",
        eventId: "msg_drive_deleted_1",
        occurredAt: expect.any(Number),
        source: "drive_clerk_webhook",
      },
      expect.any(Function)
    );
    expect(mocks.revokeClerkUserAccess).toHaveBeenCalledWith({
      clerkUserId: "user_synthetic_deleted",
      emails: ["synthetic@example.test"],
      invitationIds: ["inv_1"],
    });
    expect(mocks.convexServerCall).toHaveBeenCalledWith(
      "/internal/clerk-user-deleted/revocation-result",
      {
        clerkUserId: "user_synthetic_deleted",
        success: true,
        sessionsRevoked: 1,
        invitationsRevoked: 1,
      },
      expect.any(Function)
    );
  });

  it("returns non-2xx when Clerk revocation is incomplete so Clerk retries", async () => {
    mocks.verifyWebhook.mockResolvedValue({
      type: "user.deleted",
      data: { id: "user_synthetic_deleted_retry" },
    });
    mocks.convexServerCall.mockImplementation(async (path: string) => {
      if (path === "/internal/clerk-user-deleted") {
        return {
          receiptKey: "clerk-user-deleted:user_synthetic_deleted_retry",
          status: "completed",
          noOp: true,
          needsRevocation: true,
          revocationTarget: {
            clerkUserId: "user_synthetic_deleted_retry",
            emails: [],
            invitationIds: [],
          },
        };
      }
      return { ok: true };
    });
    mocks.revokeClerkUserAccess.mockResolvedValue({
      sessionsRevoked: 0,
      invitationsRevoked: 0,
      errorCodes: ["session_revoke_failed"],
    });

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mocks.convexServerCall).toHaveBeenCalledWith(
      "/internal/clerk-user-deleted/revocation-result",
      expect.objectContaining({
        success: false,
        error: expect.stringContaining("session_revoke_failed"),
      }),
      expect.any(Function)
    );
  });

  it("returns 409 when HD invitation acceptance refuses a deleted account", async () => {
    mocks.verifyWebhook.mockResolvedValue({
      type: "user.created",
      data: {
        id: "user_synthetic_deleted_signup",
        email_addresses: [{ email_address: "synthetic@example.test" }],
        first_name: "Deleted",
        last_name: "User",
      },
    });
    mocks.fetchAction.mockResolvedValue({
      success: false,
      reason: "deleted_account",
    });

    const response = await POST(request());
    expect(response.status).toBe(409);
  });
});
