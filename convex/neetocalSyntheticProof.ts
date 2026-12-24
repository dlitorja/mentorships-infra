import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { parseNeetoCalWebhookPayload } from "./lib/neetocalWebhook";

/**
 * Staging-only synthetic NeetoCal mapped-proof provisioning harness.
 *
 * Creates one clearly synthetic, hidden instructor/session pair tied to an
 * existing signature-valid, hostless cancel ledger row, then requeues that
 * row and runs the real `processWebhookEvent` guardrail lookup through
 * `sessions.by_neetoBookingSid`.
 *
 * Safeguards:
 * - internalMutation only (requires server/deploy-key CLI access);
 * - explicit `confirmSynthetic: true`;
 * - `.test` synthetic email/student values and synthetic instructor name only;
 * - reuses an existing exact synthetic proof pair and is idempotent after
 *   mapping;
 * - never creates or mutates bookings; never sends email/invites; never calls
 *   vendor APIs; never deletes rows.
 */

const APPROVED_SYNTHETIC_BOOKING_SID = "8wqtujz";
const SYNTHETIC_BOOKING_SID_PATTERN = /^[A-Za-z0-9_-]{3,64}$/;
const SYNTHETIC_EMAIL_PATTERN =
  /^[a-z0-9][a-z0-9._%+-]*@[a-z0-9.-]+\.test$/;

type ProcessedSummary = {
  status: string;
  processed: boolean;
  mappingSessionId: Id<"sessions"> | null;
  quarantineReasonCode: string | null;
  error: string | null;
};

type ProvisionSyntheticCancelProofResult = {
  bookingSid: string;
  instructorId: Id<"instructors">;
  sessionId: Id<"sessions">;
  eventId: Id<"neetocalWebhookEvents">;
  eventType: string;
  createdInstructor: boolean;
  createdSession: boolean;
  alreadyMapped: boolean;
  processed: ProcessedSummary;
};

function requireSyntheticEmail(value: string, label: string): string {
  const normalized = value.trim().toLowerCase();
  if (!SYNTHETIC_EMAIL_PATTERN.test(normalized)) {
    throw new Error(`${label} must be a synthetic .test email`);
  }
  return normalized;
}

export const provisionSyntheticCancelProof = internalMutation({
  args: {
    confirmSynthetic: v.literal(true),
    bookingSid: v.string(),
    instructorName: v.string(),
    instructorEmail: v.string(),
    studentId: v.string(),
    scheduledAt: v.number(),
  },
  handler: async (
    ctx,
    args
  ): Promise<ProvisionSyntheticCancelProofResult> => {
    if (args.confirmSynthetic !== true) {
      throw new Error("confirmSynthetic: true is required");
    }

    const bookingSid = args.bookingSid.trim();
    if (!SYNTHETIC_BOOKING_SID_PATTERN.test(bookingSid)) {
      throw new Error("bookingSid must be a synthetic-safe identifier");
    }
    if (bookingSid !== APPROVED_SYNTHETIC_BOOKING_SID) {
      throw new Error(
        "bookingSid is not the approved synthetic staging proof booking"
      );
    }

    const instructorName = args.instructorName.trim();
    if (!/^Synthetic\b/i.test(instructorName) || !/neetocal/i.test(instructorName)) {
      throw new Error(
        "instructorName must be clearly synthetic and identify NeetoCal proof"
      );
    }

    const instructorEmail = requireSyntheticEmail(
      args.instructorEmail,
      "instructorEmail"
    );
    const studentId = requireSyntheticEmail(args.studentId, "studentId");

    if (!Number.isFinite(args.scheduledAt) || args.scheduledAt <= 0) {
      throw new Error("scheduledAt must be a positive epoch-ms timestamp");
    }

    const events = await ctx.db
      .query("neetocalWebhookEvents")
      .withIndex("by_bookingSid", (q) => q.eq("bookingSid", bookingSid))
      .collect();
    const cancelEvents = events
      .filter(
        (event): boolean =>
          event.type === "cancel" &&
          event.signatureValid === true &&
          typeof event.rawPayload === "string" &&
          event.rawPayload.length > 0
      )
      .sort((a, b): number => b.receivedAt - a.receivedAt);

    let target:
      | (typeof cancelEvents)[number]
      | undefined;
    for (const event of cancelEvents) {
      const parsed = parseNeetoCalWebhookPayload(event.rawPayload);
      if (
        parsed.recognizedShape &&
        parsed.method === "cancel" &&
        !parsed.hasHostsField &&
        !parsed.linkSid
      ) {
        target = event;
        break;
      }
    }
    if (!target) {
      throw new Error(
        "No signature-valid hostless synthetic cancel event exists for bookingSid"
      );
    }
    if (
      target.status !== "quarantined" &&
      target.status !== "processed"
    ) {
      throw new Error("Synthetic cancel event must be quarantined or processed");
    }
    if (
      target.status === "quarantined" &&
      target.quarantineReasonCode !== "unknown_booking_sid"
    ) {
      throw new Error(
        "Synthetic cancel event must be quarantined as unknown_booking_sid before proof"
      );
    }
    if (
      target.status === "processed" &&
      target.mappedBy !== "neetocal_webhook"
    ) {
      throw new Error("Synthetic cancel event was not mapped by the guardrail");
    }

    const existingSessions = await ctx.db
      .query("sessions")
      .withIndex("by_neetoBookingSid", (q) =>
        q.eq("neetoBookingSid", bookingSid)
      )
      .collect();
    if (existingSessions.length > 1) {
      throw new Error(
        "Multiple sessions already use this booking SID; refusing proof provisioning"
      );
    }

    const existingInstructors = await ctx.db
      .query("instructors")
      .withIndex("by_email", (q) => q.eq("email", instructorEmail))
      .collect();
    if (existingInstructors.length > 1) {
      throw new Error(
        "Multiple instructors already use the synthetic email; refusing proof provisioning"
      );
    }

    const existingInstructor = existingInstructors[0] ?? null;
    const existingSession = existingSessions[0] ?? null;
    let createdInstructor = false;
    let createdSession = false;

    if (existingInstructor) {
      if (
        existingInstructor.name !== instructorName ||
        existingInstructor.deletedAt !== undefined ||
        existingInstructor.isActive !== false ||
        existingInstructor.isListed !== false
      ) {
        throw new Error(
          "Existing instructor does not match the synthetic proof fixture"
        );
      }
    }
    if (existingSession) {
      if (
        existingSession.studentId !== studentId ||
        existingSession.deletedAt !== undefined ||
        (existingSession.status !== "scheduled" &&
          existingSession.status !== "canceled")
      ) {
        throw new Error(
          "Existing session does not match the synthetic proof fixture"
        );
      }
      if (
        !existingInstructor ||
        existingSession.instructorId !== existingInstructor._id
      ) {
        throw new Error(
          "Existing synthetic session is not linked to the expected synthetic instructor"
        );
      }
    }

    let instructorId: Id<"instructors">;
    if (existingInstructor) {
      instructorId = existingInstructor._id;
    } else {
      instructorId = await ctx.db.insert("instructors", {
        name: instructorName,
        email: instructorEmail,
        isActive: false,
        isListed: false,
        isNew: false,
        maxActiveStudents: 0,
        oneOnOneInventory: 0,
        groupInventory: 0,
      });
      createdInstructor = true;
    }

    let sessionId: Id<"sessions">;
    if (existingSession) {
      sessionId = existingSession._id;
    } else {
      sessionId = await ctx.db.insert("sessions", {
        instructorId,
        studentId,
        scheduledAt: args.scheduledAt,
        status: "scheduled",
        recordingConsent: false,
        neetoBookingSid: bookingSid,
        calendarSyncStatus: "synced",
        notes:
          "Synthetic staging-only NeetoCal mapped-proof fixture; no real person; no deletion.",
      });
      createdSession = true;
    }

    if (
      target.status === "processed" &&
      target.mappingSessionId === sessionId &&
      target.mappedBy === "neetocal_webhook"
    ) {
      return {
        bookingSid,
        instructorId,
        sessionId,
        eventId: target._id,
        eventType: target.type,
        createdInstructor,
        createdSession,
        alreadyMapped: true,
        processed: {
          status: target.status,
          processed: true,
          mappingSessionId: target.mappingSessionId,
          quarantineReasonCode: target.quarantineReasonCode ?? null,
          error: target.error ?? null,
        },
      };
    }
    if (target.status === "processed") {
      throw new Error(
        "Synthetic cancel event is already mapped to a different session"
      );
    }

    await ctx.db.patch(target._id, {
      status: "received",
      processedAt: undefined,
      quarantineReasonCode: undefined,
      error: undefined,
      mappingSessionId: undefined,
      mappedBy: undefined,
      mappedAt: undefined,
    });

    const processed: {
      status: string;
      processed: boolean;
      mappingSessionId: Id<"sessions"> | null;
      quarantineReasonCode: string | null;
      error: string | null;
    } = await ctx.runMutation(internal.neetocal.processWebhookEvent, {
      id: target._id,
    });
    if (
      processed.status !== "processed" ||
      processed.mappingSessionId !== sessionId
    ) {
      throw new Error(
        `Synthetic mapped proof did not process as expected (status=${processed.status}, reason=${processed.quarantineReasonCode ?? "none"})`
      );
    }

    return {
      bookingSid,
      instructorId,
      sessionId,
      eventId: target._id,
      eventType: target.type,
      createdInstructor,
      createdSession,
      alreadyMapped: false,
      processed: {
        status: processed.status,
        processed: processed.processed,
        mappingSessionId: processed.mappingSessionId,
        quarantineReasonCode: processed.quarantineReasonCode ?? null,
        error: processed.error ?? null,
      },
    };
  },
});
