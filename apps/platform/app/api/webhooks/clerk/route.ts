import { NextRequest, NextResponse } from "next/server";
import { verifyWebhook } from "@clerk/nextjs/webhooks";
import { fetchAction } from "convex/nextjs";
import { api } from "@/convex/_generated/api";
import { inngest } from "@/inngest/client";
import { convexServerCall } from "@/lib/convex-server-call";

/**
 * Roles that Huckleberry Drive invitations can carry. A platform
 * `user.created` event only needs the Drive invitation handoff for these;
 * student signups have no Drive invitation.
 */
const DRIVE_INVITE_ROLES = new Set(["instructor", "admin", "video_editor"]);

/**
 * After the Drive multi-zone switched to the platform Clerk instance, Drive
 * invitations are created in the platform instance. Clerk delivers
 * `user.created` to this endpoint, so accept the pending `hdInvitations` row
 * here: without it the invited person has a Clerk account but no Drive
 * `users` row and sees "No access".
 *
 * This is inert until `CONVEX_WEBHOOK_SECRET` is set on the platform project
 * (same value the Convex deployment verifies). A failure is logged and never
 * fails the webhook: platform user creation must not depend on Drive.
 */
async function acceptDriveInvitation(params: {
  userId: string;
  email: string;
  role: string | undefined;
  firstName: string | null | undefined;
  lastName: string | null | undefined;
}): Promise<void> {
  const webhookSecret = process.env.CONVEX_WEBHOOK_SECRET;
  if (!webhookSecret || !params.role || !DRIVE_INVITE_ROLES.has(params.role)) {
    return;
  }

  try {
    const result = await fetchAction(api.hdInvitations.acceptHdInvitationFromClerk, {
      email: params.email,
      clerkUserId: params.userId,
      webhookSecret,
      firstName: params.firstName ?? undefined,
      lastName: params.lastName ?? undefined,
    });
    if (!result.success && result.reason !== "no_pending_invitation") {
      console.warn(
        "[webhook/clerk] Drive invitation was not accepted:",
        result.reason
      );
    }
  } catch (error) {
    console.error("[webhook/clerk] Drive invitation acceptance failed:", error);
  }
}

interface ClerkUserEventData {
  id: string;
  email_addresses: Array<{
    id: string;
    email_address: string;
  }>;
  primary_email_address_id?: string | null;
  public_metadata?: {
    role?: string;
    instructorId?: string;
  };
  first_name?: string | null;
  last_name?: string | null;
  previous_public_metadata?: {
    role?: string;
  };
}

function getPrimaryEmail(data: ClerkUserEventData): string | undefined {
  return (
    data.email_addresses.find((address) => address.id === data.primary_email_address_id) ??
    data.email_addresses[0]
  )?.email_address;
}

interface ClerkUserCreatedEvent {
  type: "user.created";
  data: ClerkUserEventData;
}

interface ClerkUserUpdatedEvent {
  type: "user.updated";
  data: ClerkUserEventData;
}

/**
 * POST /api/webhooks/clerk
 * Handles Clerk webhook events for user lifecycle management.
 * Verifies webhook signature using CLERK_WEBHOOK_SIGNING_SECRET.
 * Dispatches user.created and user.deleted events to Inngest for
 * async processing (e.g., creating/deleting corresponding user records).
 */
export async function POST(req: NextRequest) {
  const webhookSecret = process.env.CLERK_WEBHOOK_SIGNING_SECRET;

  if (!webhookSecret) {
    console.error("CLERK_WEBHOOK_SIGNING_SECRET is not set");
    return NextResponse.json(
      { error: "Webhook secret not configured" },
      { status: 500 }
    );
  }

  try {
    const evt = await verifyWebhook(req, { signingSecret: webhookSecret });

    const eventType = evt.type;

    if (eventType === "user.created") {
      const eventData = evt.data as ClerkUserCreatedEvent["data"];
      const userId = eventData.id;
      const email = getPrimaryEmail(eventData);
      const role = eventData.public_metadata?.role as string | undefined;
      const firstName = eventData.first_name;
      const lastName = eventData.last_name;

      if (!email) {
        console.warn("User created event missing email:", userId);
        return NextResponse.json(
          { error: "Missing email in user.created event" },
          { status: 400 }
        );
      }

      const normalizedEmail = email.toLowerCase().trim();

      await acceptDriveInvitation({
        userId,
        email: normalizedEmail,
        role,
        firstName,
        lastName,
      });

      // If the invited Clerk user carries an instructorId in public metadata
      // (set by the admin dashboard invitation flow), link the real Clerk
      // userId to the existing placeholder instructor record immediately.
      // Without this, the instructor record still references `admin-<slug>`
      // and the instructor cannot see their workspaces.
      const instructorId = eventData.public_metadata?.instructorId;
      if (role === "instructor" && instructorId) {
        try {
          await convexServerCall<{ success: boolean }>("/instructors/create-for-clerk-user", {
            userId,
            email: normalizedEmail,
            name: [firstName, lastName].filter(Boolean).join(" ") || undefined,
            instructorId,
          });
        } catch (linkErr) {
          console.error(
            "Clerk webhook: failed to link instructor record for",
            userId,
            linkErr
          );
        }
      }

      await inngest.send({
        name: "clerk/user.created",
        data: {
          userId,
          email,
          role,
          firstName,
          lastName,
        },
      });

      // Link placeholder data created by the admin-onboarding flow
      // (session packs, seat reservations, and workspaces) to the new
      // Clerk user. This mirrors the Inngest `linkClerkUserToSessionPacks`
      // function but runs synchronously in the webhook so the student is
      // usable immediately even if the event bus is delayed or the Inngest
      // function is not registered for this deployment.
      const linkResults = await Promise.allSettled([
        convexServerCall<{ linked: number }>("/internal/link-session-packs", {
          clerkUserId: userId,
          email: normalizedEmail,
        }),
        convexServerCall<{ linked: number }>("/internal/link-seat-reservations", {
          clerkUserId: userId,
          email: normalizedEmail,
        }),
        convexServerCall<{ linked: number }>("/internal/link-workspaces", {
          clerkUserId: userId,
          email: normalizedEmail,
        }),
      ]);

      const linkNames = ["session-packs", "seat-reservations", "workspaces"];
      for (let i = 0; i < linkResults.length; i++) {
        const result = linkResults[i];
        if (result.status === "rejected") {
          console.error(
            `Clerk webhook: failed to link ${linkNames[i]} for ${userId} (${normalizedEmail})`,
            result.reason
          );
        }
      }

      return NextResponse.json({ success: true, message: "Event queued" });
    }

    if (eventType === "user.updated") {
      const eventData = evt.data as ClerkUserUpdatedEvent["data"];
      const userId = eventData.id;
      const email = getPrimaryEmail(eventData);
      const role = eventData.public_metadata?.role as string | undefined;
      const firstName = eventData.first_name;
      const lastName = eventData.last_name;
      const previousRole = eventData.previous_public_metadata?.role as string | undefined;

      if (!email) {
        console.warn("User updated event missing email:", userId);
        return NextResponse.json(
          { error: "Missing email in user.updated event" },
          { status: 400 }
        );
      }

      await inngest.send({
        name: "clerk/user.updated",
        data: {
          userId,
          email,
          role,
          firstName: firstName ?? null,
          lastName: lastName ?? null,
          previousRole,
        },
      });

      return NextResponse.json({ success: true, message: "Event queued" });
    }

    if (eventType === "user.deleted") {
      const eventData = evt.data as {
        id: string;
        created_at?: number;
        timestamp?: number;
      };
      const userId = eventData.id;
      if (!userId || typeof userId !== "string") {
        return NextResponse.json(
          { error: "Missing user id in user.deleted event" },
          { status: 400 }
        );
      }

      // Prefer the verified Svix delivery id as the idempotency key; fall back
      // to a deterministic per-user key so retries/replays still collapse.
      const rawSvixId = req.headers.get("svix-id")?.trim();
      const svixId =
        rawSvixId && /^[A-Za-z0-9_.:-]{1,200}$/.test(rawSvixId)
          ? rawSvixId
          : undefined;
      const eventId = svixId ?? `clerk-user-deleted:${userId}`;
      const occurredAt =
        typeof eventData.created_at === "number"
          ? eventData.created_at
          : typeof eventData.timestamp === "number"
            ? eventData.timestamp
            : Date.now();

      await inngest.send({
        id: eventId,
        name: "clerk/user.deleted",
        data: {
          userId,
          clerkUserId: userId,
          eventId,
          occurredAt,
        },
      });

      return NextResponse.json({ success: true, message: "Event queued" });
    }

    return NextResponse.json({ success: true, message: "Event type not handled" });
  } catch (err) {
    console.error("Webhook verification failed:", err);
    return NextResponse.json(
      { error: "Webhook verification failed" },
      { status: 400 }
    );
  }
}
