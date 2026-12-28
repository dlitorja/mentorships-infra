import { NextRequest, NextResponse } from "next/server";
import { verifyWebhook } from "@clerk/nextjs/webhooks";
import type { WebhookEvent } from "@clerk/nextjs/webhooks";
import { fetchAction } from "convex/nextjs";
import { api } from "@/convex/_generated/api";
import { convexServerCall } from "@/lib/convex-server-call";
import { revokeClerkUserAccess } from "@/lib/clerk-revocation";

type ApplyClerkUserDeletedResult = {
  receiptKey: string;
  status: "completed" | "needs_operator_reconciliation" | "failed" | "processing";
  noOp: boolean;
  needsRevocation: boolean;
  revocationTarget: {
    clerkUserId: string;
    emails: string[];
    invitationIds: string[];
  } | null;
};

function parseApplyClerkUserDeletedResult(
  value: unknown
): ApplyClerkUserDeletedResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid response from /internal/clerk-user-deleted");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.receiptKey !== "string" ||
    typeof record.noOp !== "boolean" ||
    typeof record.needsRevocation !== "boolean" ||
    !["completed", "needs_operator_reconciliation", "failed", "processing"].includes(
      String(record.status)
    )
  ) {
    throw new Error("Invalid response from /internal/clerk-user-deleted");
  }
  if (record.revocationTarget !== null) {
    if (
      !record.revocationTarget ||
      typeof record.revocationTarget !== "object" ||
      Array.isArray(record.revocationTarget)
    ) {
      throw new Error("Invalid response from /internal/clerk-user-deleted");
    }
    const target = record.revocationTarget as Record<string, unknown>;
    if (
      typeof target.clerkUserId !== "string" ||
      !Array.isArray(target.emails) ||
      !target.emails.every((email) => typeof email === "string") ||
      !Array.isArray(target.invitationIds) ||
      !target.invitationIds.every((id) => typeof id === "string")
    ) {
      throw new Error("Invalid response from /internal/clerk-user-deleted");
    }
  }
  return record as unknown as ApplyClerkUserDeletedResult;
}

function parseRevocationAck(value: unknown): { ok?: boolean } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid response from /internal/clerk-user-deleted/revocation-result");
  }
  return value as { ok?: boolean };
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  console.log("[webhook/clerk] Received POST request");

  const webhookSecret = process.env.CLERK_WEBHOOK_SIGNING_SECRET;

  if (!webhookSecret) {
    console.error("CLERK_WEBHOOK_SIGNING_SECRET is not set");
    return NextResponse.json(
      { error: "Webhook secret not configured" },
      { status: 500 }
    );
  }

  console.log("[webhook/clerk] Webhook secret found, attempting verification");

  let evt: WebhookEvent;
  try {
    evt = await verifyWebhook(req);
    console.log("[webhook/clerk] Webhook verified successfully, type:", evt.type);
  } catch (err) {
    console.error("Webhook verification failed:", err);
    return NextResponse.json(
      { error: "Webhook verification failed" },
      { status: 400 }
    );
  }

  if (evt.type === "user.deleted") {
    const eventData = evt.data as { id?: string };
    const userId = eventData.id;
    if (!userId || typeof userId !== "string") {
      return NextResponse.json(
        { error: "Missing user id in user.deleted event" },
        { status: 400 }
      );
    }
    const rawSvixId = req.headers.get("svix-id")?.trim();
    const svixId =
      rawSvixId && /^[A-Za-z0-9_.:-]{1,200}$/.test(rawSvixId)
        ? rawSvixId
        : undefined;
    const eventId = svixId ?? `clerk-user-deleted:${userId}`;

    try {
      const applied = await convexServerCall<ApplyClerkUserDeletedResult>(
        "/internal/clerk-user-deleted",
        {
          clerkUserId: userId,
          eventId,
          occurredAt: Date.now(),
          source: "drive_clerk_webhook",
        },
        parseApplyClerkUserDeletedResult
      );
      if (applied.status === "failed") {
        throw new Error("Clerk deletion receipt is in failed state");
      }

      if (applied.needsRevocation && applied.revocationTarget) {
        const revocation = await revokeClerkUserAccess(
          applied.revocationTarget
        );
        const ok = revocation.errorCodes.length === 0;
        const recorded = await convexServerCall<{ ok?: boolean }>(
          "/internal/clerk-user-deleted/revocation-result",
          {
            clerkUserId: userId,
            success: ok,
            sessionsRevoked: revocation.sessionsRevoked,
            invitationsRevoked: revocation.invitationsRevoked,
            ...(ok
              ? {}
              : {
                  error: `Clerk revocation incomplete: ${revocation.errorCodes
                    .slice(0, 5)
                    .join(",")}`,
                }),
          },
          parseRevocationAck
        );
        if (recorded?.ok !== true) {
          throw new Error("Convex did not acknowledge Clerk revocation result");
        }
        if (!ok) {
          return NextResponse.json(
            { error: "Clerk revocation incomplete" },
            { status: 500 }
          );
        }
      }

      if (applied.status === "needs_operator_reconciliation") {
        console.error(
          "[webhook/clerk] user.deleted needs operator reconciliation:",
          applied.receiptKey
        );
        return NextResponse.json({
          success: true,
          status: applied.status,
        });
      }

      return NextResponse.json({
        success: true,
        status: applied.status,
        noOp: applied.noOp,
      });
    } catch (err) {
      console.error("[webhook/clerk] user.deleted processing failed:", err);
      return NextResponse.json(
        { error: "Webhook processing failed" },
        { status: 500 }
      );
    }
  }

  if (evt.type !== "user.created") {
    console.log("[webhook/clerk] Ignoring event type:", evt.type);
    return NextResponse.json({ success: true, message: "Event type not handled" });
  }

  console.log("[webhook/clerk] Processing user.created event");

  const eventData = evt.data;
  const userId = eventData.id;
  const email = eventData.email_addresses?.[0]?.email_address;
  const firstName = eventData.first_name ?? undefined;
  const lastName = eventData.last_name ?? undefined;

  if (!email) {
    console.warn("User created event missing email:", userId);
    return NextResponse.json(
      { error: "Missing email in user.created event" },
      { status: 400 }
    );
  }

  const convexWebhookSecret = process.env.CONVEX_WEBHOOK_SECRET;
  if (!convexWebhookSecret) {
    console.error("CONVEX_WEBHOOK_SECRET is not set");
    return NextResponse.json(
      { error: "Convex webhook secret not configured" },
      { status: 500 }
    );
  }

  try {
    const result = await fetchAction(api.hdInvitations.acceptHdInvitationFromClerk, {
      email,
      clerkUserId: userId,
      webhookSecret: convexWebhookSecret,
      firstName,
      lastName,
    });

    if (!result.success) {
      if (result.reason === "unauthorized") {
        console.error("Invitation acceptance unauthorized:", result.reason);
        return NextResponse.json(
          { error: result.reason || "Unauthorized" },
          { status: 401 }
        );
      }
      if (result.reason === "no_pending_invitation") {
        console.warn("Invitation acceptance failed (non-critical):", result.reason);
        return NextResponse.json({ success: true, message: "No matching invitation found" });
      }
      if (result.reason === "deleted_account") {
        return NextResponse.json(
          { error: "Cannot accept invitation for a deleted account" },
          { status: 409 }
        );
      }
      if (result.reason === "invitation_not_pending") {
        return NextResponse.json({
          success: true,
          message: "Invitation is no longer pending",
        });
      }
      console.error("Invitation acceptance failed with unexpected reason:", result.reason);
      return NextResponse.json(
        { error: result.reason || "Unexpected invitation acceptance failure" },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true, message: "Invitation accepted" });
  } catch (err) {
    console.error("Webhook processing failed:", err);
    return NextResponse.json(
      { error: "Webhook processing failed" },
      { status: 500 }
    );
  }
}