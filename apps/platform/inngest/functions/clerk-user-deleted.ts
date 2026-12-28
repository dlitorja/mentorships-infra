import { inngest } from "../client";
import { reportError, reportInfo } from "@/lib/observability";
import { convexServerCall } from "@/lib/convex-server-call";
import { revokeClerkUserAccess } from "@/lib/clerk-revocation";

type ClerkUserDeletedEventData = {
  userId?: string;
  clerkUserId?: string;
  eventId?: string;
  occurredAt?: number;
};

type ApplyClerkUserDeletedResult = {
  receiptId: string;
  receiptKey: string;
  status: "completed" | "needs_operator_reconciliation" | "failed" | "processing";
  noOp: boolean;
  needsRevocation: boolean;
  revocationTarget: {
    clerkUserId: string;
    emails: string[];
    invitationIds: string[];
  } | null;
  linkedUserCount: number;
  deactivatedInstructorCount: number;
  cancelledHdInvitationCount: number;
  cancelledStudentInvitationCount: number;
  attempts: number;
  error?: string;
};

/**
 * Idempotent Clerk `user.deleted` consumer.
 *
 * 1. Calls the bearer-auth Convex HTTP endpoint to insert/check the
 *    deterministic deletion receipt and apply all local revocation effects.
 * 2. Revokes remaining Clerk sessions and pending invitations via the
 *    approved Clerk Backend adapter (`CLERK_SECRET_KEY` env name only).
 * 3. Records the Clerk revocation result on the receipt.
 *
 * A completed receipt + completed revocation is a no-op on replay/retry.
 * Failed Clerk revocation leaves the receipt retryable and throws so
 * Inngest retries the event.
 */
export const handleClerkUserDeleted = inngest.createFunction(
  {
    id: "handle-clerk-user-deleted",
    name: "Handle Clerk User Deleted - Authorization Revocation",
    retries: 4,
    triggers: [{ event: "clerk/user.deleted" }],
  },
  async ({ event, step }) => {
    const data = (event.data ?? {}) as ClerkUserDeletedEventData;
    const clerkUserId =
      typeof data.clerkUserId === "string" && data.clerkUserId.trim()
        ? data.clerkUserId.trim()
        : typeof data.userId === "string" && data.userId.trim()
          ? data.userId.trim()
          : "";
    if (!clerkUserId) {
      return { processed: false, reason: "Invalid or missing clerkUserId" };
    }
    const eventId =
      typeof data.eventId === "string" && data.eventId.trim()
        ? data.eventId.trim()
        : `clerk-user-deleted:${clerkUserId}`;
    const occurredAt =
      typeof data.occurredAt === "number" && Number.isFinite(data.occurredAt)
        ? data.occurredAt
        : Date.now();

    const applied = await step.run("apply-convex-clerk-deletion", async () => {
      return await convexServerCall<ApplyClerkUserDeletedResult>(
        "/internal/clerk-user-deleted",
        {
          clerkUserId,
          eventId,
          occurredAt,
          source: "platform_clerk_webhook",
        }
      );
    });

    if (applied.status === "failed") {
      throw new Error("Clerk deletion receipt is in failed state");
    }

    if (applied.needsRevocation && applied.revocationTarget) {
      const revocation = await step.run("revoke-clerk-sessions-and-invitations", async () => {
        return await revokeClerkUserAccess(applied.revocationTarget!);
      });

      const revocationOk = revocation.errorCodes.length === 0;
      await step.run("record-clerk-revocation-result", async () => {
        return await convexServerCall(
          "/internal/clerk-user-deleted/revocation-result",
          {
            clerkUserId,
            success: revocationOk,
            sessionsRevoked: revocation.sessionsRevoked,
            invitationsRevoked: revocation.invitationsRevoked,
            ...(revocationOk
              ? {}
              : {
                  error: `Clerk revocation incomplete: ${revocation.errorCodes
                    .slice(0, 5)
                    .join(",")}`,
                }),
          }
        );
      });

      if (!revocationOk) {
        throw new Error(
          `Clerk revocation incomplete: ${revocation.errorCodes.join(",")}`
        );
      }
    }

    if (applied.status === "needs_operator_reconciliation") {
      // No silent success: record an observable failure and surface the
      // status in the function result. Local revocation guards still hold.
      await reportError({
        source: "inngest:clerk-user-deleted",
        error: new Error(
          applied.error ?? "Clerk user deletion requires operator reconciliation"
        ),
        level: "error",
        message: "Clerk user.deleted requires operator reconciliation",
        context: {
          clerkUserId,
          receiptKey: applied.receiptKey,
          linkedUserCount: applied.linkedUserCount,
        },
      });
      return {
        processed: false,
        status: applied.status,
        receiptKey: applied.receiptKey,
        noOp: applied.noOp,
        linkedUserCount: applied.linkedUserCount,
        deactivatedInstructorCount: applied.deactivatedInstructorCount,
        cancelledHdInvitationCount: applied.cancelledHdInvitationCount,
        cancelledStudentInvitationCount: applied.cancelledStudentInvitationCount,
      };
    }

    await reportInfo({
      source: "inngest:clerk-user-deleted",
      message: "Processed Clerk user.deleted",
      context: {
        receiptKey: applied.receiptKey,
        noOp: applied.noOp,
        linkedUserCount: applied.linkedUserCount,
        deactivatedInstructorCount: applied.deactivatedInstructorCount,
        cancelledHdInvitationCount: applied.cancelledHdInvitationCount,
        cancelledStudentInvitationCount: applied.cancelledStudentInvitationCount,
      },
    });

    return {
      processed: true,
      status: applied.status,
      receiptKey: applied.receiptKey,
      noOp: applied.noOp,
      linkedUserCount: applied.linkedUserCount,
      deactivatedInstructorCount: applied.deactivatedInstructorCount,
      cancelledHdInvitationCount: applied.cancelledHdInvitationCount,
      cancelledStudentInvitationCount: applied.cancelledStudentInvitationCount,
    };
  }
);
