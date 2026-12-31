import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  users: defineTable({
    userId: v.string(),
    email: v.string(),
    clerkId: v.string(),
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    role: v.optional(v.union(v.literal("student"), v.literal("instructor"), v.literal("admin"), v.literal("video_editor"), v.literal("support"))),
    timeZone: v.optional(v.string()),
    legacyId: v.optional(v.string()),
    deletedAt: v.optional(v.number()),
    deletedBy: v.optional(v.string()),
    hardDeletedAt: v.optional(v.number()),
    // Central deleted-user authorization P0 fields (additive/widen).
    // `authRevokedAt` blocks every auth/participant gate; `deletedFromClerkAt`
    // records a Clerk `user.deleted` receipt outcome on the user row;
    // `deletionSource` identifies the actor/path that deleted the account.
    authRevokedAt: v.optional(v.number()),
    deletedFromClerkAt: v.optional(v.number()),
    deletionSource: v.optional(v.string()),
    // PR admin-onboarding #1: set when a Convex-only split is requested
    // (adminOnboardings.isSeparateStudentRecord = true). The Clerk account
    // stays single, but Convex distinguishes the split record so per-pair
    // renewal detection + per-pair session-pack ownership remain correct.
    onboardingAlias: v.optional(v.string()),
    // PR recording-ready-notifications: cross-device notification
    // preferences. JSON blob so a new preference key can land
    // without a schema migration. Currently supported keys:
    //   - `recordingReadyEmail`: boolean (default true; opt-out)
    //     Controls whether the student receives a Resend email
    //     when a call recording finishes transferring to B2 and
    //     is visible in their workspace Videos tab. PR #1 adds
    //     the storage and reader; PR #2 wires the email gate;
    //     PR #4 surfaces the toggle in the Videos tab UI.
    notificationPreferences: v.optional(v.any()),
  }).index("by_email", ["email"])
    .index("by_clerkId", ["clerkId"])
    .index("by_userId", ["userId"])
    .index("by_role", ["role"])
    .index("by_deletedAt", ["deletedAt"])
    .index("by_onboardingAlias", ["onboardingAlias"]),

  instructors: defineTable({
    userId: v.optional(v.string()),
    name: v.optional(v.string()),
    slug: v.optional(v.string()),
    email: v.optional(v.string()),
    googleCalendarId: v.optional(v.string()),
    googleRefreshToken: v.optional(v.string()),
    googleAvailabilityCalendarIds: v.optional(v.array(v.string())),
    // Voice channel where sessions take place until video calling is implemented
    discordVoiceChannelUrl: v.optional(v.string()),
    timeZone: v.optional(v.string()),
    workingHours: v.optional(v.any()),
    bufferMinutesBetweenSessions: v.optional(v.number()),
    minBookingLeadMinutes: v.optional(v.number()),
    maxBookingAdvanceDays: v.optional(v.number()),
    blockedDateRanges: v.optional(v.array(v.object({
      start: v.string(),
      end: v.string(),
      label: v.optional(v.string()),
    }))),
    maxActiveStudents: v.optional(v.number()),
    bio: v.optional(v.string()),
    pricing: v.optional(v.string()),
    oneOnOneInventory: v.optional(v.number()),
    groupInventory: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
    isActive: v.optional(v.boolean()),
    isNew: v.optional(v.boolean()),
    isListed: v.optional(v.boolean()),
    background: v.optional(v.array(v.string())),
    specialties: v.optional(v.array(v.string())),
    portfolioImages: v.optional(v.array(v.string())),
    portfolioImageStorageIds: v.optional(v.array(v.string())),
    profileImageUrl: v.optional(v.string()),
    profileImageStorageId: v.optional(v.string()),
    profileImageUploadPath: v.optional(v.string()),
    socials: v.optional(v.any()),
    legacyInstructorRef: v.optional(v.string()),
    tagline: v.optional(v.string()),
    updatedAt: v.optional(v.number()),
    useKajabiCheckout: v.optional(v.boolean()),
    kajabiCheckoutUrlOneOnOne: v.optional(v.string()),
    kajabiCheckoutUrlGroup: v.optional(v.string()),
    // NeetoCal (B2) projection. Convex remains authoritative for hours and
    // booking; these fields only record the vendor-side mirror.
    neetoTeamMemberId: v.optional(v.string()),
    neetoMeetingSid: v.optional(v.string()),
    // Count from NeetoCal `available_calendars`: 0 means not connected, >0
    // means connected. Store only the count (never Google tokens/calendar ids).
    neetoAvailableCalendarCount: v.optional(v.number()),
    neetoCalendarProvider: v.optional(v.union(
      v.literal("google"),
      v.literal("outlook"),
      v.literal("icloud"),
      v.literal("none")
    )),
    neetoSyncState: v.optional(v.union(
      v.literal("pending"),
      v.literal("ready"),
      v.literal("failed"),
      v.literal("disconnected")
    )),
    neetoSyncError: v.optional(v.string()),
    neetoSyncedAt: v.optional(v.number()),
  }).index("by_userId", ["userId"])
    .index("by_slug", ["slug"])
    .index("by_deletedAt", ["deletedAt"])
    .index("by_email", ["email"])
    .index("by_neetoTeamMemberId", ["neetoTeamMemberId"]),

  sessions: defineTable({
    instructorId: v.id("instructors"),
    studentId: v.string(),
    workspaceId: v.optional(v.id("workspaces")),
    // Widen: PR #4a made this optional to support ad-hoc calls
    // (instructor-started catch-up calls outside scheduled sessions).
    // Existing scheduled-call rows have a value; ad-hoc rows leave
    // it undefined. No backfill needed.
    sessionPackId: v.optional(v.id("sessionPacks")),
    scheduledAt: v.number(),
    completedAt: v.optional(v.number()),
    canceledAt: v.optional(v.number()),
    status: v.union(v.literal("scheduled"), v.literal("completed"), v.literal("canceled"), v.literal("no_show")),
    recordingConsent: v.boolean(),
    // PR #4a: per-party recording consent. The combined `recordingConsent`
    // (above) is recomputed as `instructorRecordingConsent && studentRecordingConsent`
    // whenever either party records their choice via `recordConsent`.
    // Either party declining flips the combined value to `false` —
    // matches the plan's "If either party declines consent, the call
    // proceeds without recording" semantic
    // (`docs/plans/video-calling.md:343`). Nullable until each party
    // has made a choice (the booking flow defaults to `true` for both).
    instructorRecordingConsent: v.optional(v.boolean()),
    studentRecordingConsent: v.optional(v.boolean()),
    // PR #4a: snapshot of `enable_recording` on the Daily room at the
    // time the room was provisioned. Used to detect drift after a late
    // consent change — if the new combined consent differs, the consent
    // route calls Daily's PATCH /rooms endpoint to reconcile.
    roomRecordingEnabled: v.optional(v.boolean()),
    // Tech Queue id 34: two-phase mid-call recording start.
    // `recordingStartClaimedAt` is the pending attempt (set before the
    // client calls Daily; stale claims can be taken over after
    // PENDING_TTL_MS), and `recordingStartedAt` is the permanent
    // confirmation written when Daily emits `recording-started`.
    // Keeping them separate means a lost HTTP response cannot leave the
    // session permanently unusable, while confirmed recordings still
    // survive reloads/reconnects.
    recordingStartClaimedAt: v.optional(v.number()),
    recordingStartedAt: v.optional(v.number()),
    recordingUrl: v.optional(v.string()),
    recordingExpiresAt: v.optional(v.number()),
    videoRoomUrl: v.optional(v.string()),
    videoRoomName: v.optional(v.string()),
    videoSessionStartedAt: v.optional(v.number()),
    callStartedAt: v.optional(v.number()),
    callEndedAt: v.optional(v.number()),
    isAdhoc: v.optional(v.boolean()),
    recordingDurationSeconds: v.optional(v.number()),
    recordingId: v.optional(v.string()),
    // Materialized recording presence keeps the Videos query indexed even
    // after retention purges the B2 object but preserves the history row.
    hasRecordingArtifact: v.optional(v.boolean()),
    // Post-webhook Daily → B2 transfer pipeline state. The webhook
    // handler sets this to "pending" + triggers a Trigger.dev task;
    // the task flips it through "uploading" → "ready" (B2 key written
    // to `recordingUrl`) or → "failed" (terminal, surfaced in the UI
    // with a manual-retry affordance). `recordingUrl` MUST NOT be
    // considered valid until `recordingTransferStatus === "ready"` —
    // pre-fix sessions wrote Daily's transient `s3_key` here, which
    // caused Play/Download to 404 (see PR #video-recording-to-b2).
    recordingTransferStatus: v.optional(v.union(
      v.literal("pending"),
      v.literal("uploading"),
      v.literal("ready"),
      v.literal("failed"),
      // R12: terminal status after the retention-cleanup Trigger
      // deletes the B2 object and clears `recordingUrl`. Distinct
      // from `failed` (transfer failure, retryable) so the UI pill
      // can render "Deleted on [date]" rather than the retry
      // affordance. Idempotent: re-running cleanup against an
      // already-purged row is a no-op (see
      // `convex/recordingRetention.markRecordingDeleted`).
      v.literal("purged")
    )),
    // Capture Daily's raw s3_key from the webhook payload for
    // diagnostics — never read by the UI, only logged + shown on
    // the admin audit query.
    recordingDailyS3Key: v.optional(v.string()),
    // Daily-side cleanup state, distinct from `recordingTransferStatus`
    // (which tracks the B2 copy). The transfer task sets this to
    // "pending" when it attaches the B2 key, then to "done" once
    // Daily confirms the source recording is deleted, or "failed"
    // when the delete retries are exhausted. A "failed" row keeps
    // `recordingTransferStatus === "ready"` — the B2 copy is
    // playable — so a failed Daily delete must never be confused
    // with a failed transfer, and the delete-only re-run endpoint
    // can find these rows. `undefined` means the row predates this
    // tracking (legacy) or the attach has not run yet.
    recordingDailyCleanupStatus: v.optional(v.union(
      v.literal("pending"),
      v.literal("done"),
      v.literal("failed")
    )),
    recordingDailyCleanupError: v.optional(v.string()),
    // Monotonic count of cleanup RUNS started (not individual Daily
    // DELETE calls). The delete-daily route increments this before
    // triggering and derives its Trigger.dev idempotency key from
    // it; keys live 30 days, so this MUST advance on every claim or
    // later clicks silently resolve to the first run.
    recordingDailyCleanupAttempts: v.optional(v.number()),
    // Last cleanup-state transition; the drift monitor uses it to
    // distinguish a fresh "pending" from one stuck after a crash.
    recordingDailyCleanupUpdatedAt: v.optional(v.number()),
    recordingTransferAttempts: v.optional(v.number()),
    recordingTransferError: v.optional(v.string()),
    // Last transfer-status transition timestamp (ms since epoch).
    // Updated by every mutation that changes `recordingTransferStatus`,
    // so the drift cron can flag rows stuck in "pending" / "uploading"
    // for >10 min or "failed" for >24 h based on the actual transition
    // age, not the immutable session creation time.
    recordingTransferUpdatedAt: v.optional(v.number()),
    // R12: ms epoch at which the retention-cleanup Trigger
    // (`src/trigger/recording-retention.ts`) deleted the B2 object
    // and set `recordingTransferStatus = "purged"`. Distinct from
    // `recordingExpiresAt` (the planned deletion time, stamped at
    // upload) so the UI can show "Auto-deleted on May 14, 2026
    // (was scheduled for May 14, 2026)" rather than a confusing
    // delta from a now-stale expiry. Optional — set only on the
    // cleanup transition.
    recordingDeletedAt: v.optional(v.number()),
    googleCalendarEventId: v.optional(v.string()),
    // NeetoCal (B2) projection. Set when a Convex session has been projected
    // to a vendor booking; webhooks map back by this id, never create rows.
    neetoBookingSid: v.optional(v.string()),
    neetoLastEventId: v.optional(v.string()),
    calendarSyncStatus: v.optional(v.union(
      v.literal("pending"),
      v.literal("synced"),
      v.literal("failed"),
      v.literal("skipped")
    )),
    calendarSyncError: v.optional(v.string()),
    calendarSyncAttempts: v.optional(v.number()),
    vendorMeetingEndedAt: v.optional(v.number()),
    neetoOutcome: v.optional(v.string()),
    notes: v.optional(v.string()),
    cancelReason: v.optional(v.string()),
    deletedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_studentId", ["studentId"])
    .index("by_instructorId", ["instructorId"])
    .index("by_instructorId_scheduledAt", ["instructorId", "scheduledAt"])
    .index("by_sessionPackId", ["sessionPackId"])
    .index("by_status", ["status"])
    .index("by_scheduledAt", ["scheduledAt"])
    .index("by_studentId_status_scheduledAt", ["studentId", "status", "scheduledAt"])
    .index("by_googleCalendarEventId", ["googleCalendarEventId"])
    // Widen for the NeetoCal projection. Promoted from staged to a normal
    // index for the N2-A webhook guardrail lookup (existing sessions only).
    // The sessions table is tiny on staging; before any future production
    // deploy, confirm the staged backfill is complete so this promotion is
    // instant and non-blocking.
    .index("by_neetoBookingSid", ["neetoBookingSid"])
    .index("by_instructorId_status_scheduledAt", ["instructorId", "status", "scheduledAt"])
    .index("by_videoRoomName", ["videoRoomName"])
    .index("by_instructorId_isAdhoc", ["instructorId", "isAdhoc"])
    // PR #4c-1: lets `getCallRecordingsForWorkspace` return
    // recordings for the exact (instructor, student) pair
    // without filtering across the instructor's full session
    // history. Without this index the previous `.take(50)` on
    // `by_instructorId_status_scheduledAt` would silently drop
    // recordings for any student whose sessions weren't among
    // the instructor's 50 most recent overall.
    .index("by_instructorId_studentId", ["instructorId", "studentId"])
    .index(
      "by_instructor_student_hasRecordingArtifact_callStartedAt",
      ["instructorId", "studentId", "hasRecordingArtifact", "callStartedAt"]
    )
    .index(
      "by_instructor_student_transferStatus_callStartedAt",
      ["instructorId", "studentId", "recordingTransferStatus", "callStartedAt"]
    )
    .index("by_workspaceId_and_hasRecordingArtifact_and_callStartedAt", [
      "workspaceId",
      "hasRecordingArtifact",
      "callStartedAt",
    ])
    // R12: indexed read for the daily retention-cleanup query
    // (`convex/recordingRetention.getRecordingsNeedingCleanup`).
    // The cleanup predicate is `recordingExpiresAt < now &&
    // recordingUrl !== undefined && recordingTransferStatus ===
    // "ready"`, so a direct `.lt("recordingExpiresAt", now)` on
    // this index is bounded to rows that are eligible for
    // deletion — most sessions have no `recordingUrl` at all
    // and never enter the candidate set. Convex allows `q.lt`
    // against an indexed number column even when some rows
    // have `undefined` (those rows sort to the end and are
    // filtered out client-side).
    .index("by_recordingExpiresAt", ["recordingExpiresAt"]),

  seatReservations: defineTable({
    instructorId: v.id("instructors"),
    userId: v.string(),
    sessionPackId: v.id("sessionPacks"),
    seatExpiresAt: v.number(),
    gracePeriodEndsAt: v.optional(v.number()),
    finalWarningNotificationSentAt: v.optional(v.number()),
    status: v.union(v.literal("active"), v.literal("grace"), v.literal("released")),
    legacyId: v.optional(v.string()),
  }).index("by_instructorId", ["instructorId"])
    .index("by_userId", ["userId"])
    .index("by_status", ["status"])
    .index("by_seatExpiresAt", ["seatExpiresAt"])
    .index("by_instructorId_status", ["instructorId", "status"])
    .index("by_userId_instructorId", ["userId", "instructorId"])
    .index("by_sessionPackId", ["sessionPackId"]),

  sessionPacks: defineTable({
    userId: v.string(),
    instructorId: v.id("instructors"),
    totalSessions: v.number(),
    remainingSessions: v.number(),
    purchasedAt: v.number(),
    expiresAt: v.optional(v.number()),
    status: v.union(v.literal("active"), v.literal("depleted"), v.literal("expired"), v.literal("refunded")),
    paymentId: v.optional(v.id("payments")),
    deletedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
    // --- D6 unused-session rollover / admin attention queue (PR 5) ---
    // Last completed or scheduled session. Dormancy is computed from this
    // instead of scanning `sessions` for every pack in the admin queue.
    lastSessionAt: v.optional(v.number()),
    // Set by the admin "contact student" action in the queue.
    lastContactedAt: v.optional(v.number()),
    lastContactedBy: v.optional(v.string()),
    // Set on the OLD pack when its unused sessions were merged into a
    // renewal. Also the idempotency key for the merge.
    rolledIntoPackId: v.optional(v.id("sessionPacks")),
    // Credit provenance for refunds. `carriedSessions` on the new pack is how
    // many of its sessions came from a prior pack; on the old pack it is how
    // many were moved out. Without this, refunding the new payment would close
    // credits the student bought earlier (and vice versa).
    carriedSessions: v.optional(v.number()),
    carriedFromPackId: v.optional(v.id("sessionPacks")),
    // Stamped by the shared refund close-out. `status` alone is not enough:
    // a pack that keeps carried credits stays `active`, and a retry of the
    // refund step must not restore inventory a second time.
    refundClosedAt: v.optional(v.number()),
    // W1c: one-time access-review notice, idempotent per pack. `NotifiedAt`
    // is set after delivery; `ClaimedAt` is a short lease so a crash/retry
    // within Resend's idempotency window re-sends safely; `LastAttemptAt`
    // rotates persistent failures behind unattempted packs.
    accessReviewNotifiedAt: v.optional(v.number()),
    accessReviewNoticeClaimedAt: v.optional(v.number()),
    accessReviewNoticeLastAttemptAt: v.optional(v.number()),
    // Purchased product, so refund cleanup restores the right inventory pool
    // instead of guessing from the (possibly merged) session count.
    productId: v.optional(v.id("products")),
    mentorshipType: v.optional(v.union(v.literal("oneOnOne"), v.literal("group"))),
  }).index("by_userId", ["userId"])
    .index("by_instructorId", ["instructorId"])
    .index("by_status", ["status"])
    .index("by_expiresAt", ["expiresAt"])
    .index("by_userId_instructorId_status", ["userId", "instructorId", "status"])
    .index("by_paymentId", ["paymentId"])
    .index("by_userId_status_expiresAt", ["userId", "status", "expiresAt"])
    .index("by_legacyId", ["legacyId"]),

  orders: defineTable({
    userId: v.string(),
    status: v.union(v.literal("pending"), v.literal("paid"), v.literal("refunded"), v.literal("failed"), v.literal("canceled")),
    provider: v.union(v.literal("stripe"), v.literal("paypal")),
    totalAmount: v.string(),
    currency: v.string(),
    deletedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
    // What was bought. Checkout dedupe and revenue reporting both need it.
    productId: v.optional(v.id("products")),
    // Provider-side identifier: PayPal order id or Stripe Checkout session id.
    // Lets support match an order to a dashboard record and lets the admin
    // re-send fulfilment for a stuck pending order.
    providerOrderId: v.optional(v.string()),
    providerStatus: v.optional(v.string()),
    lastReconciledAt: v.optional(v.number()),
    // Single-flight claim for the admin recovery action.
    reconcilingAt: v.optional(v.number()),
    // Provider failure, recorded server-side so a failed checkout is
    // diagnosable without digging through deployment logs. Codes are safe
    // (e.g. `invalid_client`); secrets are never written here.
    failureCode: v.optional(v.string()),
    failureMessage: v.optional(v.string()),
    // Provider debug id (PayPal `debug_id`) for support escalation.
    failureDebugId: v.optional(v.string()),
    // Which provider order the recorded failure belongs to. A retried checkout
    // reuses the Convex order but creates a new PayPal order, so the success
    // page must not attribute the old failure (or hide its retry) to the new
    // attempt. Absent on failures recorded before this field existed.
    failureProviderOrderId: v.optional(v.string()),
    // Fulfilment recovery (W4): the product is snapshotted at checkout so a
    // deactivated/edited product cannot strand a paid order, and the explicit
    // state makes "paid but no pack" visible and recoverable.
    productSnapshot: v.optional(
      v.object({
        name: v.optional(v.string()),
        price: v.string(),
        currency: v.string(),
        sessionsPerPack: v.number(),
        validityDays: v.number(),
        instructorId: v.optional(v.string()),
        mentorshipType: v.string(),
        paypalProductId: v.optional(v.string()),
      })
    ),
    fulfilmentState: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("fulfilling"),
        v.literal("done"),
        v.literal("failed")
      )
    ),
    fulfilmentError: v.optional(v.string()),
    // When the fulfilment state last changed. The attention window is measured
    // from here, so a slow checkout that was just paid is not flagged while
    // its worker is legitimately running.
    fulfilmentUpdatedAt: v.optional(v.number()),
    // PayPal rejects an invoice id that was already used. A retry for the same
    // Convex order gets a fresh invoice/request id per attempt.
    checkoutAttempt: v.optional(v.number()),
    // Whether the purchase confirmation actually carried a working sign-in
    // link. The success page uses this instead of the old dead
    // `magic_link_failed` URL parameter, and the resend endpoint flips it back
    // to `sent` when a new link is delivered.
    signInLinkStatus: v.optional(
      v.union(
        v.literal("sent"),
        v.literal("failed"),
        v.literal("skipped")
      )
    ),
    signInLinkSentAt: v.optional(v.number()),
  }).index("by_userId", ["userId"])
    .index("by_status", ["status"])
    .index("by_userId_status", ["userId", "status"])
    // The needs-attention probe reads only unfinished paid orders; without
    // this it scans every paid order in history on each admin page load.
    .index("by_status_fulfilmentState", ["status", "fulfilmentState"]),

  payments: defineTable({
    orderId: v.id("orders"),
    provider: v.union(v.literal("stripe"), v.literal("paypal")),
    providerPaymentId: v.string(),
    amount: v.string(),
    currency: v.string(),
    status: v.union(v.literal("pending"), v.literal("completed"), v.literal("refunded"), v.literal("failed")),
    refundedAmount: v.optional(v.string()),
    // Provider refund ids already applied to `refundedAmount`. PayPal's
    // webhook echoes refunds the admin route issued, and the same refund id
    // must never be counted twice (a $50 partial would read as a full $100).
    providerRefundIds: v.optional(v.array(v.string())),
    deletedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_orderId", ["orderId"])
    .index("by_status", ["status"])
    .index("by_provider_providerPaymentId", ["provider", "providerPaymentId"]),

  /**
   * Durable record of provider webhook deliveries. The provider event id is
   * the idempotency key: a duplicate delivery is acknowledged but not
   * dispatched again. This is observability plus a hard duplicate guard; the
   * Inngest ids and downstream payment/pack idempotency remain the primary
   * correctness mechanisms.
   */
  webhookEvents: defineTable({
    provider: v.union(
      v.literal("stripe"),
      v.literal("paypal"),
      v.literal("daily")
    ),
    providerEventId: v.string(),
    type: v.string(),
    status: v.union(
      v.literal("received"),
      v.literal("processed"),
      v.literal("dispatch_failed")
    ),
    receivedAt: v.number(),
    processedAt: v.optional(v.number()),
    orderId: v.optional(v.string()),
    errorSummary: v.optional(v.string()),
  })
    .index("by_provider_eventId", ["provider", "providerEventId"])
    .index("by_receivedAt", ["receivedAt"]),

  /**
   * NeetoCal delivery ledger (P1 scaffold).
   *
   * This table is the idempotency + quarantine surface for signed vendor
   * deliveries. It is deliberately separate from `webhookEvents` because it
   * stores the raw payload and a quarantine reason, and because NeetoCal
   * deliveries are reconciliation input under B2 — they must never create a
   * session. B2 session writes land in `sessions` only through Convex.
   */
  neetocalWebhookEvents: defineTable({
    providerEventId: v.optional(v.string()),
    bodyHash: v.string(),
    // Canonical JSON SHA-256 (key-order/whitespace independent) for vendor
    // retries whose body is semantically identical with a different JSON key
    // order. Vendor has no per-event id; raw-body hash remains primary.
    payloadFingerprint: v.optional(v.string()),
    type: v.string(),
    bookingSid: v.optional(v.string()),
    receivedAt: v.number(),
    signatureValid: v.boolean(),
    status: v.union(
      v.literal("received"),
      v.literal("processed"),
      v.literal("quarantined"),
      v.literal("failed")
    ),
    error: v.optional(v.string()),
    processedAt: v.optional(v.number()),
    // N2-A quarantine/mapping guardrails (widen; all optional, no backfill).
    // Reason codes are stable, sanitized policy labels — never raw vendor
    // text, emails, payload fragments, or free-form error strings.
    quarantineReasonCode: v.optional(v.union(
      v.literal("missing_correlation"),
      v.literal("unknown_booking_sid"),
      v.literal("ambiguous_correlation"),
      v.literal("conflicting_booking_time"),
      v.literal("unmapped_host"),
      v.literal("unmapped_link"),
      v.literal("unexpected_payment_event"),
      v.literal("unrecognized_shape"),
      v.literal("stale_or_out_of_order_event"),
      v.literal("vendor_error"),
      v.literal("internal_error")
    )),
    // Existing-session mapping reference. Webhooks never create sessions; this
    // points at a pre-existing sessions row (set by guardrails or admin manual
    // mapping) and is never exposed publicly.
    mappingSessionId: v.optional(v.id("sessions")),
    mappedBy: v.optional(v.string()),
    mappedAt: v.optional(v.number()),
    rawPayload: v.string(),
    // PII retention: the raw body is cleared by the purge cron after this
    // timestamp. The body hash remains for idempotency.
    rawPayloadRetainUntil: v.optional(v.number()),
    rawPayloadPurgedAt: v.optional(v.number()),
  })
    .index("by_bodyHash", ["bodyHash"])
    .index("by_payloadFingerprint", ["payloadFingerprint"])
    .index("by_providerEventId", ["providerEventId"])
    .index("by_bookingSid", ["bookingSid"])
    .index("by_receivedAt", ["receivedAt"])
    .index("by_rawPayloadRetainUntil", ["rawPayloadRetainUntil"])
    .index("by_status_receivedAt", ["status", "receivedAt"])
    .index("by_quarantineReasonCode_receivedAt", ["quarantineReasonCode", "receivedAt"])
    .index("by_status_quarantineReasonCode_receivedAt", [
      "status",
      "quarantineReasonCode",
      "receivedAt",
    ]),

  products: defineTable({
    instructorId: v.optional(v.string()),
    title: v.string(),
    description: v.optional(v.string()),
    imageUrl: v.optional(v.string()),
    price: v.string(),
    currency: v.string(),
    sessionsPerPack: v.number(),
    validityDays: v.number(),
    stripePriceId: v.optional(v.string()),
    stripeProductId: v.optional(v.string()),
    paypalProductId: v.optional(v.string()),
    mentorshipType: v.string(),
    active: v.boolean(),
    deletedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_instructorId", ["instructorId"])
    .index("by_stripePriceId", ["stripePriceId"])
    .index("by_active", ["active"]),

  // Bookings represent calendar reservations created via the booking API
  bookings: defineTable({
    instructorId: v.id("instructors"),
    // UTC millis for start and end
    startUtc: v.number(),
    endUtc: v.number(),
    timezone: v.string(),
    studentEmail: v.string(),
    studentName: v.string(),
    status: v.union(v.literal("pending"), v.literal("confirmed"), v.literal("canceled"), v.literal("completed")),
    eventCalendarId: v.optional(v.string()),
    googleEventId: v.optional(v.string()),
    idempotencyKey: v.string(),
    createdByUserId: v.optional(v.string()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    // Completion metadata
    completedAt: v.optional(v.number()),
    completedByUserId: v.optional(v.string()),
    completionNotes: v.optional(v.string()),
    // Lightweight history log
    history: v.optional(
      v.array(
        v.object({
          action: v.union(v.literal("created"), v.literal("confirmed"), v.literal("canceled"), v.literal("completed")),
          at: v.number(),
          byUserId: v.optional(v.string()),
          info: v.optional(v.string()),
        })
      )
    ),
  })
    .index("by_instructorId", ["instructorId"]) 
    .index("by_idempotencyKey", ["idempotencyKey"]) 
    .index("by_status", ["status"]) 
    .index("by_studentEmail", ["studentEmail"]) ,

  instructorTestimonials: defineTable({
    instructorId: v.optional(v.string()), // Using string to allow legacy IDs
    name: v.string(),
    text: v.string(),
    role: v.optional(v.string()),
    createdAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_instructorId", ["instructorId"]),

  studentResults: defineTable({
    instructorId: v.optional(v.string()),
    imageUrl: v.optional(v.string()),
    imageStorageId: v.optional(v.string()),
    imageUploadPath: v.optional(v.string()),
    studentName: v.optional(v.string()),
    createdBy: v.optional(v.string()),
    createdAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_instructorId", ["instructorId"])
    .index("by_createdBy", ["createdBy"]),

  workspaces: defineTable({
    name: v.string(),
    description: v.optional(v.string()),
    ownerId: v.string(),
    instructorId: v.optional(v.id("instructors")),
    imageUrl: v.optional(v.string()),
    isPublic: v.boolean(),
    deletedAt: v.optional(v.number()),
    seatReservationId: v.optional(v.id("seatReservations")),
    endedAt: v.optional(v.number()),
    studentImageCount: v.number(),
    instructorImageCount: v.number(),
    type: v.optional(v.union(v.literal("mentorship"), v.literal("admin_student"), v.literal("admin_instructor"))),
    // PR archive-gating: instructor- or participant-driven archive flag
    // (distinct from the admin-only `deletedAt` soft-delete). When
    // `archivedAt === undefined` the workspace is active and bookable;
    // when set, `resolveActiveWorkspaceForPair` excludes it from booking
    // flows (so a session pack never points to an archived workspace),
    // but the workspace is still readable from the sidebar / picker so
    // an instructor can return and unarchive. `archivedBy` records the
    // Clerk subject that toggled the flag; cleared together with
    // `archivedAt` on unarchive via `unarchiveWorkspaceImpl`.
    archivedAt: v.optional(v.number()),
    archivedBy: v.optional(v.string()),
  }).index("by_ownerId", ["ownerId"])
    .index("by_instructorId", ["instructorId"])
    .index("by_instructorId_deletedAt", ["instructorId", "deletedAt"])
    // PR archive-gating: lets `getInstructorArchivedMentorships` filter
    // on `eq("instructorId", X).gt("archivedAt", 0)` in one indexed read
    // without a full-table scan. UNSTAGED — the `workspaces` table holds
    // one row per paying student (hundreds to low thousands in
    // production) and Convex's automatic backfill on a small table is
    // well under a minute. If production row count ever crosses ~50k,
    // change to `staged: true` here and remove the flag in a follow-up
    // deploy (Additive — no migration needed).
    .index("by_instructorId_archivedAt", ["instructorId", "archivedAt"])
    .index("by_seatReservationId", ["seatReservationId"])
    .index("by_endedAt", ["endedAt"])
    .index("by_type", ["type"])
    // PR #4c-1: lets `assertParticipantForSession` look up the
    // exact workspace for an instructor + student pair in one
    // indexed read, instead of an unbounded `.take(N)` + in-memory
    // scan that would silently deny access to instructors past
    // the cap. Additive — no migration needed.
    .index("by_instructorId_ownerId", ["instructorId", "ownerId"])
    .index("by_instructorId_and_ownerId_and_type_and_endedAt_and_deletedAt", [
      "instructorId",
      "ownerId",
      "type",
      "endedAt",
      "deletedAt",
    ])
    // PR #848: lets `getAllWorkspaces` filter soft-deleted rows at the DB
    // level via `eq("deletedAt", undefined)` so admins never see empty
    // intermediate pages when recent workspaces are deleted. Additive —
    // no migration needed, Convex populates the index automatically.
    .index("by_deletedAt", ["deletedAt"])
    .index("by_type_deletedAt", ["type", "deletedAt"]),

  /**
   * Per-user display alias for a workspace. Each user (instructor or
   * student) can override the workspace's default `name` with their own
   * private alias — e.g., an instructor can label a student by a
   * nickname, and the student can label the workspace by a preferred
   * name. Aliases are scoped per `(workspaceId, userId)`: one user
   * renaming the workspace never affects what the other participant
   * sees. Defaults to `workspaces.name` when the row is missing.
   */
  workspaceAliases: defineTable({
    workspaceId: v.id("workspaces"),
    userId: v.string(),
    alias: v.string(),
    updatedAt: v.number(),
  }).index("by_workspaceId_userId", ["workspaceId", "userId"])
    .index("by_userId", ["userId"]),

  workspaceNotes: defineTable({
    workspaceId: v.id("workspaces"),
    title: v.string(),
    content: v.string(),
    createdBy: v.string(),
    updatedAt: v.number(),
    deletedAt: v.optional(v.number()),
    imageUrl: v.optional(v.string()),
    sessionId: v.optional(v.id("sessions")),
    // True for the single auto-created "live session note" that is
    // pinned at the top of the Notes tab while a video call is
    // active. Exactly one row per session has this flag set; the
    // internal mutation that creates it is idempotent via the
    // `by_sessionId_isLiveSessionNote` index below.
    isLiveSessionNote: v.optional(v.boolean()),
  }).index("by_workspaceId", ["workspaceId"])
    .index("by_workspaceId_and_deletedAt", ["workspaceId", "deletedAt"])
    .index("by_createdBy", ["createdBy"])
    .index("by_workspaceId_sessionId", ["workspaceId", "sessionId"])
    .index("by_sessionId_isLiveSessionNote", ["sessionId", "isLiveSessionNote"])
    .index("by_workspaceId_isLiveSessionNote_deletedAt", ["workspaceId", "isLiveSessionNote", "deletedAt"]),

  workspaceNoteComments: defineTable({
    noteId: v.id("workspaceNotes"),
    content: v.string(),
    createdBy: v.string(),
    createdAt: v.number(),
    deletedAt: v.optional(v.number()),
    storageId: v.optional(v.string()),
    // PR workspace-storage-1 (widen): B2 key for this comment's
    // attachment, populated when the upload went through
    // `workspaceStorage.generateWorkspaceUploadUrl` instead of the
    // legacy Convex storage path. Optional so pre-#workspace-storage-1
    // rows remain valid.
    // PR workspace-storage-3c (narrow): `storageId` is RETAINED
    // (soft-deprecated). The
    // `cleanupMigratedConvexStorageBlobs` cron (PR 3a) and the
    // `propagateMigratedB2KeyToMessages` helper (PR 2) query it
    // via the `by_storageId` index. Removing the column would
    // break those paths for any in-flight migration. A follow-up
    // PR drops the column (and the index) once the PR 2 backlog
    // has fully cleared in production.
    // The validator stays `v.string()` (not `v.id("_storage")`)
    // for symmetry with the args validators in `convex/workspaces.ts`
    // — clients send string ids to Convex, and the `by_storageId`
    // index matches on the stored value regardless of the runtime
    // type. Tightening the validator to `v.id("_storage")` would
    // break pre-PR-3c rows whose value was a Convex-storage id
    // without going through the strict validator, and the cleanup
    // cron only needs string equality for its lookup.
    b2Key: v.optional(v.string()),
  }).index("by_noteId", ["noteId"])
    .index("by_b2Key", ["b2Key"])
    // PR workspace-storage-3a (post-migration cleanup): the daily
    // `cleanupMigratedConvexStorageBlobs` cron probes this table
    // for live references to a `storageId` before deleting the
    // underlying Convex Storage blob. The index keeps the probe
    // O(1) instead of a full table scan, matching the pattern of
    // `by_storageId` on `workspaceImages` / `instructorResources`
    // / `workspaceMessages`. Retained in PR 3c (soft-deprecated).
    .index("by_storageId", ["storageId"]),

  workspaceLinks: defineTable({
    workspaceId: v.id("workspaces"),
    url: v.string(),
    title: v.optional(v.string()),
    createdBy: v.string(),
    deletedAt: v.optional(v.number()),
    sessionId: v.optional(v.id("sessions")),
  }).index("by_workspaceId", ["workspaceId"])
    .index("by_workspaceId_and_deletedAt", ["workspaceId", "deletedAt"])
    .index("by_workspaceId_sessionId", ["workspaceId", "sessionId"]),

  workspaceImages: defineTable({
    workspaceId: v.id("workspaces"),
    imageUrl: v.string(),
    createdBy: v.string(),
    deletedAt: v.optional(v.number()),
    sessionId: v.optional(v.id("sessions")),
    // PR workspace-storage-3c (narrow): the legacy `storageId`
    // column is RETAINED (soft-deprecated). See the matching
    // comment on `workspaceNoteComments` for the rationale —
    // the validator stays `v.string()` for symmetry with the
    // args validators in `convex/workspaces.ts`.
    storageId: v.optional(v.string()),
    // PR workspace-storage-1 (widen): B2 key when upload went
    // through the new path. Required for new rows after PR 3c
    // flips the cutover flag — the legacy Convex-storage path
    // (which used `storageId`) is removed.
    b2Key: v.optional(v.string()),
  }).index("by_workspaceId", ["workspaceId"])
    .index("by_workspaceId_and_deletedAt", ["workspaceId", "deletedAt"])
    .index("by_workspaceId_sessionId", ["workspaceId", "sessionId"])
    // PR #B: lets the chat-file retention cron detect when the
    // blob is still referenced by the gallery row that was
    // inserted alongside the chat message in
    // `createWorkspaceImageAndMessage`. Retained in PR 3c
    // (soft-deprecated) so the PR 3a cleanup cron's live-ref
    // check still works for pre-PR-3c rows.
    .index("by_storageId", ["storageId"])
    .index("by_b2Key", ["b2Key"]),

  instructorResources: defineTable({
    instructorId: v.id("instructors"),
    workspaceId: v.id("workspaces"),
    // PR workspace-storage-3c (narrow): the legacy `storageId`
    // column is RETAINED on this table (soft-deprecated). The
    // validator stays `v.id("_storage")` (NOT `v.string()`) —
    // breaking this would invalidate every existing
    // `by_storageId` index entry. New uploads after PR 3c use
    // `b2Key` instead and do not write `storageId`. A follow-up
    // PR migrates the column to `v.optional(v.string())` once the
    // PR 2 backlog has cleared.
    storageId: v.optional(v.id("_storage")),
    fileName: v.string(),
    contentType: v.string(),
    size: v.number(),
    type: v.union(v.literal("image"), v.literal("file")),
    createdBy: v.string(),
    deletedAt: v.optional(v.number()),
    createdAt: v.number(),
    // PR #5: tags the resource to an active video-call session. Drives
    // the "Shared during current call" subpanel in the Links tab,
    // unioned with `workspaceLinks.sessionId`. Optional so existing
    // pre-#5 rows stay valid; pre-#5 resources do not appear in the
    // subpanel (matches the documented pre-#4b links limitation).
    sessionId: v.optional(v.id("sessions")),
    // PR workspace-storage-1 (widen): B2 key when upload went
    // through the new path. Required for new rows after PR 3c
    // flips the cutover flag.
    b2Key: v.optional(v.string()),
  }).index("by_instructorId", ["instructorId"])
    .index("by_workspaceId", ["workspaceId"])
    .index("by_instructorId_and_workspaceId", ["instructorId", "workspaceId"])
    .index("by_workspaceId_sessionId", ["workspaceId", "sessionId"])
    // PR #B: lets the chat-file retention cron detect when the blob is
    // still referenced by a non-deleted resource row.
    .index("by_storageId", ["storageId"])
    // PR workspace-storage-1: parallel index for the B2 ledger
    // lookup in `assertB2FileUploadOwnedByCaller` (used by
    // `shareResourceToChat` / `embedResourceInNote`).
    .index("by_b2Key", ["b2Key"]),

  // PR platform-call-bugs round 7 P1+Security: short-lived
  // nonce rows that gate `recordCallPresenceMessage`. The client
  // must call `prepareCallPresenceMessage` first to mint a nonce
  // bound to (workspaceId, sessionId, userId, kind) with a TTL;
  // the subsequent `recordCallPresenceMessage` call must
  // present the nonce and the server consumes it on use. This
  // stops a malicious workspace participant from posting fake
  // "joined" / "left" notices — they cannot mint a nonce
  // without already being authorized by the prepare mutation,
  // which itself only succeeds if the caller is a real
  // workspace participant.
  //
  // Cleanup: a daily cron (`expireCallPresenceNonces` in
  // `convex/mutations/expireCallPresenceNonces.ts`) marks stale
  // rows as expired and the function ignores them on lookup.
  callPresenceNonces: defineTable({
    workspaceId: v.id("workspaces"),
    sessionId: v.id("sessions"),
    // `callerId` is the Convex auth subject (Clerk user ID).
    // Stored so the nonce cannot be presented by a different
    // caller than the one who minted it.
    callerId: v.string(),
    kind: v.union(v.literal("joined"), v.literal("left")),
    issuedAt: v.number(),
    expiresAt: v.number(),
    consumed: v.boolean(),
  })
    // Look up by (session, caller, kind) — the keys the record
    // mutation uses to find a valid nonce.
    .index("by_session_caller_kind", ["sessionId", "callerId", "kind"])
    // Cleanup cron scans by expiry.
    .index("by_expiresAt", ["expiresAt"])
    // Workspace-scoped admin/diagnostics queries.
    .index("by_workspaceId", ["workspaceId"]),

  workspaceMessages: defineTable({
    workspaceId: v.id("workspaces"),
    userId: v.string(),
    content: v.string(),
    type: v.union(
      v.literal("text"),
      v.literal("image"),
      v.literal("file"),
      // PR platform-call-bugs: a system message posted by the
      // workspace on behalf of an event (e.g. participant-joined /
      // -left in a video call). The row is NOT authored by a user
      // and the Chat tab renders it as a muted, centered notice
      // without an avatar / bubble. See `recordCallPresenceMessage`
      // in `convex/workspaces.ts` and the
      // `participant-joined` / `participant-left` handlers in
      // `apps/platform/lib/hooks/use-video-call.ts`.
      v.literal("system")
    ),
    // PR platform-call-bugs: when `type === "system"`, this is the
    // kind of event that triggered the row. `joined` / `left` come
    // from the Daily `participant-joined` / `participant-left`
    // events; the content string holds the rendered notice
    // (e.g. "Alex joined the call"). The field is intentionally
    // optional so existing rows are unaffected; the Chat tab only
    // reads it for `type === "system"`.
    systemEventKind: v.optional(
      v.union(
        v.literal("joined"),
        v.literal("left"),
        // Posted once at purchase: the first message in the thread, so the
        // student and instructor have a place to start without a manual intro.
        v.literal("onboarding_kickoff"),
        // Posted by the first-contact SLA when an instructor has not replied.
        v.literal("first_contact_escalation")
      )
    ),
    senderRole: v.optional(v.union(v.literal("instructor"), v.literal("student"), v.literal("admin"))),
    // Set when a chat message is posted while a video call is active
    // in the workspace. The Chat tab renders a banner that explains
    // this replaces Daily's in-call chat. The Conversations subpanel
    // for the live call can be filtered through `by_workspaceId_sessionId`.
    sessionId: v.optional(v.id("sessions")),
    // PR workspace-storage-3c (narrow): the legacy `storageId`
    // column is RETAINED on this table (soft-deprecated). The
    // `hardDeleteExpiredChatFiles` cron (PR 3b) reads it as
    // the trusted key, the `propagateMigratedB2KeyToMessages`
    // helper (PR 2) uses the `by_storageId` index to patch
    // b2Key onto matching rows, and the
    // `cleanupMigratedConvexStorageBlobs` cron (PR 3a) uses it
    // as a live-reference check before deleting the legacy
    // Convex Storage blob. Removing the column would break all
    // three paths for any in-flight migration. A follow-up PR
    // drops the column (and the index) once the PR 2 backlog
    // has fully cleared in production.
    storageId: v.optional(v.id("_storage")),
    // PR workspace-storage-1 (widen): B2 key when upload went
    // through the new path. Required for new rows after PR 3c
    // flips the cutover flag — the legacy Convex-storage path
    // (which used `storageId`) is removed.
    b2Key: v.optional(v.string()),
    // Soft-delete timestamp. When set, the message (and its underlying
    // Convex storage blob for `type: "file"` / `"image"`) is hidden from
    // queries. A daily cron (`hardDeleteExpiredChatFiles` in
    // `convex/cleanup/chatFileRetention.ts`) hard-deletes the storage
    // blob and the row once `deletedAt` is older than
    // `CHAT_FILE_RETENTION_DAYS` (30 days).
    deletedAt: v.optional(v.number()),
  }).index("by_workspaceId", ["workspaceId"])
    // Durable kickoff lookup: searching a fixed message window missed the
    // kickoff in an old, busy thread and re-posted it on the next purchase.
    .index("by_workspaceId_systemEventKind", ["workspaceId", "systemEventKind"])
    .index("by_userId", ["userId"])
    .index("by_senderRole", ["senderRole"])
    .index("by_workspaceId_sessionId", ["workspaceId", "sessionId"])
    // PR #convex-egress-1: bounded index for counting file messages by role
    // without scanning the entire chat history.
    .index("by_workspaceId_type_senderRole", ["workspaceId", "type", "senderRole"])
    // First-contact detection needs instructor messages of ANY type; the
    // type-scoped index above misses image/file replies.
    .index("by_workspaceId_senderRole", ["workspaceId", "senderRole"])
    // PR #B: filter out soft-deleted messages directly in the
    // paginated chat-history query so a page of all-deleted rows
    // does not return an empty visible page to the client
    // (Greptile P2: "Filtering creates empty history pages").
    // `q.eq("deletedAt", undefined)` matches rows whose field is
    // absent (Convex treats `undefined` as "field not present" and
    // indexes it as null in this index).
    .index("by_workspaceId_deletedAt", ["workspaceId", "deletedAt"])
    // PR #B chat-file retention: locate soft-deleted messages past their
    // retention window without scanning the entire table.
    .index("by_deletedAt", ["deletedAt"])
    // PR workspace-storage-1 (round 4): lets the chat-file
    // retention cron (`hardDeleteExpiredChatFiles`) and the
    // PR 2 `propagateMigratedB2KeyToMessages` helper find
    // messages that share a legacy `storageId`. Retained in
    // PR 3c (soft-deprecated): see the column comment.
    .index("by_storageId", ["storageId"])
    // PR workspace-storage-1: lets PR 2 migration locate migrated rows.
    .index("by_b2Key", ["b2Key"]),

  // PR #B upload-binding ledger: every storage blob that is referenced
  // by `createWorkspaceImageAndMessage` / `createWorkspaceFileMessage`
  // must have a row here that ties it to the caller and the workspace.
  // The client records the binding via `recordB2FileUpload`
  // immediately after the B2 upload completes; the create mutations
  // verify the row before writing the chat message (Greptile Security
  // P1 — without this, a workspace participant could pass someone
  // else's `b2Key` and cause the retention cron to delete an unrelated
  // B2 object). One row per upload (rejected on a duplicate `b2Key`
  // so a single object cannot be claimed twice).
  fileUploads: defineTable({
    // PR workspace-storage-3c (narrow): the legacy `storageId`
    // column is RETAINED on this ledger (and on the 3
    // referencing tables — see their comments). It is soft-
    // deprecated: no mutation writes to it after the cutover
    // flag flips. The PR-3a `cleanupMigratedConvexStorageBlobs`
    // cron reads `storageId` to call `ctx.storage.delete` for
    // any migrated rows that have not yet been cleaned up
    // (rows where `convexStorageBlobsDeletedAt === undefined`).
    // A follow-up PR drops the column once every migrated row
    // has been cleaned up (after one full `WORKSPACE_RETENTION_MS`
    // cycle post-PR-2) — at that point the PR 2 backlog has
    // fully cleared and no live reference to a `storageId`
    // can exist.
    storageId: v.optional(v.id("_storage")),
    b2Key: v.optional(v.string()),
    uploaderId: v.string(),
    workspaceId: v.id("workspaces"),
    uploadedAt: v.number(),
    // PR workspace-storage-3c (Greptile round 4 fix — confidence
    // 0/5, "Image limits can be bypassed"): the content type the
    // caller supplied when minting the presigned PUT URL. The
    // B2 PUT signature scopes B2 to accept PUTs whose
    // `Content-Type` header matches this value, so the field
    // reflects the actually-uploaded blob's content type. Used
    // by `createWorkspaceImage` and `embedImageInNote` to reject
    // non-image uploads from consuming an image slot.
    // Optional (legacy Convex-storage rows pre-date this column
    // and have `b2Key === undefined` so they are not affected).
    contentType: v.optional(v.string()),
    // PR workspace-storage-3c round 6 (Greptile P1 sec):
    // byte count the caller declared when minting the presigned
    // PUT URL. The AWS SDK signs `content-length` into the
    // canonical request so B2 rejects mismatched bodies at PUT
    // time (verified live: PUT 200 bytes against a URL declaring
    // 100 returns SignatureDoesNotMatch), but the
    // confirmation HEAD also reads this field and rejects if
    // the object's actual content-length differs — defence in
    // depth in case the signed constraint is bypassed. Optional
    // because legacy Convex-storage rows pre-date this column.
    size: v.optional(v.number()),
    // PR workspace-storage-1 (round 4): completion timestamp. The
    // download action needs the ledger row to look up the
    // workspace that owns a `b2Key`, so on bind we mark the row
    // complete instead of deleting it. The pending-count query
    // filters rows by `completedAt === undefined`.
    completedAt: v.optional(v.number()),
    // PR workspace-storage-1 (round 8): cancellation timestamp.
    // Set by `recordB2FileUpload` when the confirmation is
    // rejected (e.g., workspace ended, access removed). A
    // scheduled cleanup action deletes the B2 object that the
    // caller may have already PUT, so the bucket does not
    // accumulate orphan blobs from rejected uploads (Greptile
    // P1: "Rejected uploads remain in B2").
    cancelledAt: v.optional(v.number()),
    // PR workspace-storage-2 (migrate): timestamp at which the
    // backfill action uploaded the Convex-storage blob to B2 and
    // confirmed the resulting ledger row. Set by
    // `migrateConvexStorageRowToB2` only; presence implies the
    // row has both `storageId !== undefined` and `b2Key !==
    // undefined` so PR 3 can drop `storageId` and trust the
    // migratedAt timestamp as the cutover watermark.
    migratedAt: v.optional(v.number()),
    // PR workspace-storage-2 (Greptile round 27 P1 fix):
    // heartbeat observability marker for the daily backfill
    // cron. Greptile round 27 originally used this field as a
    // re-entrancy guard via an unindexed table-scan, which
    // exceeded Convex's read budget. The cron no longer reads
    // it for gating; it is only written as a low-cost
    // "cron-ran-against-this-row" stamp so operators can grep
    // the ledger. PR 3 retires the field once the cutover
    // flag flips.
    scheduledBackfillAt: v.optional(v.number()),
    // PR workspace-storage-3a (post-migration Convex-storage
    // cleanup): set by the daily
    // `cleanupMigratedConvexStorageBlobs` cron when it
    // deletes the Convex Storage blob at the row's `storageId`
    // after confirming there are no live references in
    // workspaceMessages / workspaceImages /
    // workspaceNoteComments / instructorResources. Acts as
    // both an idempotency guard (the cron filter excludes
    // rows with this field set) and an observability marker.
    // The `storageId` column on this ledger is retained in
    // PR 3c solely so this cron can continue to read it; see
    // the column comment above.
    convexStorageBlobsDeletedAt: v.optional(v.number()),
    // PR workspace-storage-3c (narrow): set by the daily
    // `cleanupExpiredWorkspaceB2Uploads` cron when it deletes
    // a cancelled B2 object (the object the caller PUT before
    // `verifyAndConfirmB2Upload` rejected the binding). Acts
    // as both an idempotency guard (the cron filter excludes
    // rows with this field set) and an observability marker
    // (operators can query the ledger for "when was this
    // cancelled upload's B2 object cleaned up").
    trashedAt: v.optional(v.number()),
    // PR workspace-storage-3c: written by the
    // `cleanupExpiredWorkspaceB2Uploads` cron after a successful
    // `deleteFromB2WorkspaceAction` (B2 DELETE returned 2xx or
    // 404). Acts as both an idempotency guard (the cron filter
    // excludes rows with this field set) and an observability
    // marker (operators can query the ledger for "when was
    // this upload past its 18-month retention window and
    // cleaned up"). PR workspace-storage-3c round 4
    // (Greptile P1 "Lifecycle deletes referenced objects"):
    // the retention window is enforced solely by the daily
    // Convex cron. The companion B2 lifecycle rule
    // (`scripts/set-b2-bucket-lifecycle.ts`, removed in PR 3c
    // round 4) used to delete objects in bulk regardless of
    // whether a live reference still pointed at them — a
    // race-condition window where a referenced object could
    // be deleted before the cron read its references.
    retentionDeletedAt: v.optional(v.number()),
  })
    .index("by_storageId", ["storageId"])
    .index("by_workspaceId", ["workspaceId"])
    // PR workspace-storage-1: B2 path uses this index. The
    // legacy Convex-storage `by_storageId` index is retained
    // alongside `by_b2Key` because the `storageId` column is
    // retained on the ledger (see the column comment).
    .index("by_b2Key", ["b2Key"])
    // PR workspace-storage-1 (round 2): bounded index for the
    // "count pending uploads for this caller in this workspace"
    // server-side cap. Range-queries `uploadedAt` so an
    // ever-growing ledger can't blow up the read limit (Greptile
    // P1: "Historical uploads block new uploads"). Pending rows
    // have `completedAt === undefined`.
    .index("by_workspaceId_uploaderId_completedAt_uploadedAt", [
      "workspaceId",
      "uploaderId",
      "completedAt",
      "uploadedAt",
    ])
    // PR workspace-storage-2: the migration scan selects rows
    // where `b2Key === undefined && uploadedAt < NOW - 7 days`
    // across every workspace. Convex indexes require equality
    // on leftmost columns, so the cross-workspace scan keys
    // on `b2Key` (NULL bucket matches legacy rows that have
    // not yet been migrated to B2) and ranges on `uploadedAt`.
    // The post-filter drops rows whose `storageId === undefined`
    // (those have no blob to migrate) and the
    // `migratedAt / cancelledAt` carve-outs.
    .index("by_b2Key_uploadedAt", ["b2Key", "uploadedAt"])
    // PR workspace-storage-3a (post-migration cleanup): the
    // daily `cleanupMigratedConvexStorageBlobs` cron
    // excludes stamped rows from the index scan so a backlog
    // of cleaned-up rows cannot starve later eligible rows
    // of batch reads. The query uses
    // `q.eq("convexStorageBlobsDeletedAt", undefined).gt(
    // "migratedAt", 0)` so the equality filter on the
    // leftmost column narrows the scan before the range
    // filter on `migratedAt` runs. Convex indexes undefined
    // values together so `q.eq(field, undefined)` matches
    // rows whose field is absent.
    .index("by_convexStorageBlobsDeletedAt_migratedAt_uploadedAt",
      ["convexStorageBlobsDeletedAt", "migratedAt", "uploadedAt"])
    // PR workspace-storage-3c: the daily
    // `cleanupExpiredWorkspaceB2Uploads` cron scans for
    // completed uploads past the 18-month retention deadline.
    // The index excludes stamped rows so a backlog of cleaned-
    // up rows cannot starve later eligible rows of batch reads
    // (same idempotency-via-index pattern as the 3a cleanup).
    // Query uses
    // `q.eq("retentionDeletedAt", undefined).gt("completedAt", 0)`
    // so the equality filter narrows the scan before the range
    // filter on `completedAt` runs.
    .index("by_retentionDeletedAt_completedAt",
      ["retentionDeletedAt", "completedAt"])
    // PR workspace-storage-3c: the weekly
    // `cleanupOrphanB2Objects` cron scans for cancelled uploads
    // whose B2 object was never deleted (the immediate
    // `cleanupRejectedB2Upload` action hit a permanent failure
    // it gave up on, or the crons were paused mid-cleanup).
    // Same idempotency-via-index pattern as the retention and
    // 3a cleanups — stamped rows are excluded from the scan.
    // Query uses
    // `q.eq("trashedAt", undefined).gt("cancelledAt", 0)`.
    .index("by_trashedAt_cancelledAt_uploadedAt",
      ["trashedAt", "cancelledAt", "uploadedAt"]),

  workspaceExports: defineTable({
    workspaceId: v.id("workspaces"),
    userId: v.string(),
    // `csv` was added when the Links tab gained its own export. The
    // pdf/markdown values are legacy — no live caller requests them,
    // but existing rows must stay valid.
    format: v.union(
      v.literal("pdf"),
      v.literal("markdown"),
      v.literal("zip"),
      v.literal("csv")
    ),
    // Which tab produced the export. Optional for backwards
    // compatibility: rows created before this field existed are
    // treated as the full-workspace ZIP (`scope` absent). The UI
    // filters exports by scope so the Images tab does not surface a
    // Links CSV (and vice versa).
    scope: v.optional(
      v.union(
        v.literal("workspace"),
        v.literal("images"),
        v.literal("links")
      )
    ),
    // True when the export covers only the images/links the user
    // selected. The tab keeps selection exports out of its single
    // header control, so a partial archive cannot replace the "export
    // everything" action.
    selection: v.optional(v.boolean()),
    // The selected ids the archive was built from (images or links,
    // depending on `scope`). The selection bar only offers the
    // download while the current selection still matches this set.
    selectionIds: v.optional(v.array(v.string())),
    // Source-set change timestamp the archive was actually built from
    // (the Images tab's image set or the Links tab's link set). Written
    // by the worker, not the mutation, because an upload/link can land
    // between row creation and the data read — the archive includes it,
    // so the row's `_creationTime` would otherwise look stale and hide
    // a fresh download.
    sourceUpdatedAt: v.optional(v.number()),
    status: v.union(v.literal("pending"), v.literal("processing"), v.literal("completed"), v.literal("failed")),
    downloadUrl: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
    errorMessage: v.optional(v.string()),
    // Explicit user-cancel marker. Task failures write `errorMessage`;
    // a cancel writes this timestamp instead. Keeping the two separate
    // means a retried task cannot mistake a cancelled row (which may
    // still carry a message from its earlier failed attempt) for a
    // retryable failure and resurrect it.
    cancelledAt: v.optional(v.number()),
  }).index("by_workspaceId", ["workspaceId"])
    .index("by_userId", ["userId"])
    .index("by_status", ["status"])
    // Export housekeeping: lets the prune find completed artifacts whose
    // signed URL (and object) have expired without scanning every row.
    .index("by_expiresAt", ["expiresAt"])
    // Lets each workspace tab load its own most-recent export without
    // competing with the other tab's history for the 10-row cap.
    .index("by_workspaceId_scope", ["workspaceId", "scope"])
    // Full vs selected archives are queried separately so ten newer
    // selection exports cannot hide a still-valid full export (and
    // vice versa).
    .index("by_workspaceId_scope_selection", [
      "workspaceId",
      "scope",
      "selection",
    ]),

  workspaceRetentionNotifications: defineTable({
    workspaceId: v.id("workspaces"),
    userId: v.string(),
    notificationType: v.union(v.literal("expiry_warning"), v.literal("deleted")),
    sentAt: v.number(),
    acknowledgedAt: v.optional(v.number()),
  }).index("by_workspaceId", ["workspaceId"])
    .index("by_userId", ["userId"])
    .index("by_workspaceId_userId", ["workspaceId", "userId"]),

  // R12: per-recipient retention warnings for call recordings
  // (mirror of `workspaceRetentionNotifications`). The Trigger
  // warnings job (`src/trigger/recording-retention-warnings.ts`)
  // writes one row per recipient at each 30/7/1-day window; the
  // in-app banner queries unacknowledged rows. `daysUntilDeletion`
  // + `recordingExpiresAt` are stored so dedupe is deterministic
  // (skip if a row already exists with the same
  // (sessionId, recipientUserId, daysUntilDeletion)).
  recordingRetentionNotifications: defineTable({
    sessionId: v.id("sessions"),
    workspaceId: v.id("workspaces"),
    recipientUserId: v.string(),
    recipientRole: v.union(v.literal("instructor"), v.literal("student")),
    notificationType: v.union(v.literal("expiry_warning"), v.literal("deleted")),
    sentAt: v.number(),
    deliveryStatus: v.optional(v.union(
      v.literal("pending"),
      v.literal("sent"),
      v.literal("failed")
    )),
    providerEmailId: v.optional(v.string()),
    deliveryError: v.optional(v.string()),
    acknowledgedAt: v.optional(v.number()),
    recordingExpiresAt: v.number(),
    daysUntilDeletion: v.number(),
  }).index("by_sessionId", ["sessionId"])
    .index("by_workspaceId", ["workspaceId"])
    .index("by_recipientUserId", ["recipientUserId"])
    .index("by_workspaceId_sessionId", ["workspaceId", "sessionId"])
    .index("by_sessionId_recipientUserId_daysUntilDeletion", ["sessionId", "recipientUserId", "daysUntilDeletion"]),

  // PR recording-ready-notifications (PR #1: schema widen + visibility gate).
  // One row per (sessionId, recipientUserId) — recipient is always the
  // workspace owner (student) for the recording-ready event. Instructors
  // are out of scope for this PR series.
  //
  // State machine (PR #1):
  //   pending_visibility → ready_to_send → sent
  //                                  ↘ failed (email send error, PR #2)
  //   pending_visibility → failed (visibility-gate timeout, PR #1)
  //
  // The visibility gate lives in
  // `internal.sessions.getSessionVisibilityForStudentOwner` — it returns
  // `visible: true` only when the recording actually surfaces in the
  // student's `getCallRecordingsForWorkspace` result. PR #1 is responsible
  // for getting rows to `ready_to_send`; PR #2 wires the email send and
  // flips rows to `sent` (or `failed` on send error).
  recordingReadyNotifications: defineTable({
    sessionId: v.id("sessions"),
    // Workspace is resolved by the visibility gate; we store
    // it as soon as the gate passes (`markReadyToSend`). Until
    // then it's optional because the B2-callback chain fires
    // BEFORE the `backfillSessionWorkspaceLinks` migration has
    // necessarily run on a brand-new session.
    workspaceId: v.optional(v.id("workspaces")),
    recipientUserId: v.string(),
    recordingStartedAt: v.number(),
    recordingCallEndedAt: v.optional(v.number()),
    deliveryStatus: v.union(
      v.literal("pending_visibility"),
      v.literal("ready_to_send"),
      v.literal("sent"),
      v.literal("failed")
    ),
    sentAt: v.optional(v.number()),
    providerEmailId: v.optional(v.string()),
    deliveryError: v.optional(v.string()),
    acknowledgedAt: v.optional(v.number()),
  }).index("by_sessionId", ["sessionId"])
    .index("by_recipientUserId", ["recipientUserId"])
    // One row per (sessionId, recipientUserId). The Trigger task and the
    // B2-callback chain both use this index to enforce idempotency.
    .index("by_sessionId_recipientUserId", ["sessionId", "recipientUserId"])
    // PR #3 R1 fix: the bell reader (`listUnreadForUser`) must
    // return ONLY un-acknowledged rows. Without this index the
    // previous implementation did `.take(50)` on the un-filtered
    // `by_recipientUserId` index and then filtered post-hoc — a
    // user with >50 historical rows (most of them acknowledged)
    // could have newer un-acked rows fall outside the take
    // window. The compound index lets us query
    // `eq(recipientUserId, X).eq(acknowledgedAt, undefined)`
    // directly so the index does the filtering for us.
    .index("by_recipientUserId_acknowledgedAt", ["recipientUserId", "acknowledgedAt"])
    // Powers the future admin sweep (PR #1 only writes here; admin
    // queries come later if needed).
    .index("by_deliveryStatus", ["deliveryStatus"]),

  workspaceAuditLogs: defineTable({
    workspaceId: v.id("workspaces"),
    adminId: v.string(),
    action: v.union(
      v.literal("view_workspace"),
      v.literal("send_message"),
      v.literal("create_workspace"),
      v.literal("create_admin_student_workspace"),
      v.literal("create_admin_instructor_workspace"),
      v.literal("delete_workspace"),
      v.literal("update_workspace"),
      v.literal("transfer_workspace_ownership")
    ),
    details: v.optional(v.string()),
    timestamp: v.number(),
    // PR admin-onboarding #1: programmatic correlation between a workspace
    // created via admin onboarding and its `adminOnboardings` row. The
    // human-readable string stays in `details`; this field is for joins.
    adminOnboardingId: v.optional(v.id("adminOnboardings")),
  }).index("by_workspaceId", ["workspaceId"])
    .index("by_adminId", ["adminId"])
    .index("by_timestamp", ["timestamp"])
    .index("by_adminOnboardingId", ["adminOnboardingId"]),

  auditLogs: defineTable({
    actorId: v.string(),
    actorRole: v.optional(v.union(
      v.literal("admin"),
      v.literal("support"),
      v.literal("instructor"),
      v.literal("student"),
      v.literal("system"),
    )),
    action: v.string(),
    targetType: v.string(),
    targetId: v.string(),
    details: v.optional(v.string()),
    metadata: v.optional(v.record(v.string(), v.any())),
    timestamp: v.number(),
  }).index("by_actorId", ["actorId"])
    .index("by_actorRole", ["actorRole"])
    .index("by_action", ["action"])
    .index("by_targetType", ["targetType"])
    .index("by_targetType_targetId_timestamp", ["targetType", "targetId", "timestamp"])
    .index("by_timestamp", ["timestamp"]),

  marketingWaitlist: defineTable({
    email: v.string(),
    instructorSlug: v.string(),
    mentorshipType: v.union(v.literal("oneOnOne"), v.literal("group")),
    notifiedAt: v.optional(v.number()),
    createdAt: v.number(),
  }).index("by_instructorSlug_mentorshipType", ["instructorSlug", "mentorshipType"])
    .index("by_email_instructorSlug", ["email", "instructorSlug"])
    .index("by_email_and_instructorSlug_and_mentorshipType", [
      "email",
      "instructorSlug",
      "mentorshipType",
    ])
    // PR 7: digest period queries (`getWaitlistSignupsForPeriod`,
    // `getNotificationsSentForPeriod` in `convex/digest.ts`).
    .index("by_createdAt", ["createdAt"])
    .index("by_notifiedAt", ["notifiedAt"]),

  // PR 7 + HUC-41: Kajabi offer → instructor mapping. Source of truth
  // for the Kajabi webhook (`apps/marketing/app/api/webhooks/kajabi/route.ts`)
  // which no longer reads Supabase for this lookup. Backfilled from
  // Supabase `kajabi_offer_mappings` via
  // `scripts/migrate-kajabi-offer-mappings.ts` (one-time).
  kajabiOfferMappings: defineTable({
    offerId: v.string(),
    instructorSlug: v.string(),
    mentorshipType: v.union(
      v.literal("one-on-one"),
      v.literal("group")
    ),
    kajabiOfferUrl: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
    // Supabase PK. Preserves idempotency for the backfill script;
    // null on rows created post-migration.
    legacyId: v.optional(v.string()),
  })
    .index("by_offerId", ["offerId"])
    .index("by_legacyId", ["legacyId"]),

  // PR 7: append-only audit of instructor inventory changes.
  // Source of truth for `getInventoryChangesForPeriod` and the
  // historical "Kajabi purchase" attribution in the weekly digest.
  // Backfilled from Supabase `inventory_change_log` via
  // `scripts/migrate-inventory-change-log.ts` (one-time).
  inventoryChangeLog: defineTable({
    instructorSlug: v.string(),
    mentorshipType: v.optional(
      v.union(v.literal("oneOnOne"), v.literal("group"))
    ),
    changeType: v.union(
      v.literal("manual_update"),
      v.literal("kajabi_purchase"),
      // Native checkout purchase; idempotent on the payment id.
      v.literal("checkout_purchase"),
      // A unit taken at order creation (before payment).
      v.literal("hold_reserved"),
      // A held unit returned when a checkout/order is abandoned or expires.
      v.literal("hold_released"),
      // A unit returned when a seat is released (expiry sweep, admin close,
      // rollover, or refund close-out). Exactly once per seat lifecycle.
      v.literal("seat_released")
    ),
    oldValue: v.number(),
    newValue: v.number(),
    changedAt: v.number(),
    // Free-form source identifier (e.g. `"kajabi:offer_abc123"` for a
    // purchase, `"admin:user_xyz"` for a manual update). Restored
    // from the Supabase `changed_by` column that PR 7 dropped. Lets
    // ops trace an inventory change to its origin during reconciliation.
    source: v.optional(v.string()),
    // Stable external purchase id (e.g. `kajabi:offer_abc123`). Used
    // as the idempotency key for Kajabi purchases so a replayed
    // webhook call does not double-decrement inventory. Null for
    // manual updates (no external purchase id).
    purchaseId: v.optional(v.string()),
    // Migration source row id (Supabase PK). Preserves idempotency
    // for the backfill script; null on rows created post-migration.
    legacyId: v.optional(v.string()),
  })
    .index("by_changedAt", ["changedAt"])
    .index("by_instructorSlug", ["instructorSlug"])
    .index("by_legacyId", ["legacyId"])
    .index("by_purchaseId", ["purchaseId"]),

  // Transaction/payment identity aliases for hardened Kajabi webhook dedupe.
  // Maps any observed transaction or payment alias to the canonical inventory
  // purchaseId in O(1) via by_alias, avoiding history scans.
  kajabiPurchaseAliases: defineTable({
    alias: v.string(),
    purchaseId: v.string(),
    instructorSlug: v.string(),
    createdAt: v.number(),
  }).index("by_alias", ["alias"]),

  /**
   * Time-boxed inventory reservation created with the order, so two buyers
   * cannot both pay for the last seat.
   *
   * `oneOnOneInventory` / `groupInventory` are decremented when the hold is
   * created and returned exactly once when it is released. Fulfilment marks
   * the hold `consumed` instead of decrementing again. Indexed by order for
   * idempotency, and by status+expiry for the release sweep.
   */
  inventoryHolds: defineTable({
    orderId: v.id("orders"),
    instructorId: v.id("instructors"),
    mentorshipType: v.union(v.literal("oneOnOne"), v.literal("group")),
    status: v.union(
      v.literal("held"),
      v.literal("consumed"),
      v.literal("released")
    ),
    expiresAt: v.number(),
    createdAt: v.number(),
    consumedAt: v.optional(v.number()),
    /** `expired`, `canceled`, `checkout_failed`, `refund`, ... */
    releasedReason: v.optional(v.string()),
  })
    .index("by_orderId", ["orderId"])
    .index("by_status_expiresAt", ["status", "expiresAt"])
    .index("by_instructorId_status", ["instructorId", "status"]),

  studentSessionCounts: defineTable({
    userId: v.string(),
    instructorId: v.id("instructors"),
    sessionCount: v.number(),
    notes: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    legacyId: v.optional(v.string()),
  }).index("by_userId", ["userId"])
    .index("by_instructorId", ["instructorId"])
    .index("by_userId_instructorId", ["userId", "instructorId"]),

  contacts: defineTable({
    email: v.string(),
    artGoals: v.optional(v.string()),
    source: v.optional(v.string()),
    optedIn: v.optional(v.boolean()),
    legacyId: v.optional(v.string()),
  }).index("by_email", ["email"]),

  studentInvitations: defineTable({
    email: v.string(),
    instructorId: v.id("instructors"),
    clerkInvitationId: v.optional(v.string()),
    expiresAt: v.number(),
    status: v.union(v.literal("pending"), v.literal("accepted"), v.literal("expired"), v.literal("cancelled")),
    deletedAt: v.optional(v.number()),
    // Deleted-user authorization P0: cancellation/revocation audit fields.
    revokedAt: v.optional(v.number()),
    revokeReason: v.optional(v.string()),
    legacyId: v.optional(v.string()),
  }).index("by_email", ["email"])
    .index("by_instructorId", ["instructorId"])
    .index("by_status", ["status"])
    .index("by_email_instructorId", ["email", "instructorId"]),

  userIdentities: defineTable({
    userId: v.string(),
    provider: v.union(v.literal("discord")),
    providerUserId: v.string(),
    connectedAt: v.optional(v.number()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_userId", ["userId"])
    .index("by_provider", ["provider"])
    .index("by_providerUserId", ["providerUserId"])
    .index("by_userId_provider", ["userId", "provider"]),

  discordActionQueue: defineTable({
    type: v.union(v.literal("assign_student_role"), v.literal("dm_instructor_new_signup")),
    status: v.union(v.literal("pending"), v.literal("processing"), v.literal("done"), v.literal("failed")),
    subjectUserId: v.string(),
    instructorId: v.optional(v.string()),
    instructorUserId: v.optional(v.string()),
    payload: v.any(),
    attempts: v.optional(v.number()),
    lastError: v.optional(v.string()),
    lockedAt: v.optional(v.number()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_status", ["status"])
    .index("by_subjectUserId", ["subjectUserId"])
    .index("by_instructorId", ["instructorId"])
    .index("by_status_createdAt", ["status", "createdAt"]),

  videoEditorAssignments: defineTable({
    videoEditorId: v.string(),
    // Open assignment when undefined: the video editor can upload to any
    // instructor. Specific assignment when set: scoped to that instructor.
    instructorId: v.optional(v.string()),
    assignedAt: v.optional(v.number()),
    assignedBy: v.optional(v.string()),
    storageQuotaBytes: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_videoEditorId", ["videoEditorId"])
    .index("by_instructorId", ["instructorId"])
    .index("by_videoEditorId_instructorId", ["videoEditorId", "instructorId"]),

  /**
   * Denormalized aggregate of every active upload (`uploadedById` ===
   * `videoEditorId`, `status` not in {`deleted`, `deleting`}). Atomically
   * updated by mutations on `instructorUploads`:
   *
   *   - `createUpload` (status: pending) → +size, +1
   *   - `markUploadForCleanup` (any active → deleting) → −size, −1
   *   - `deleteUpload` (any active → deleting) → −size, −1
   *   - `softDeleteUpload` (any active → deleted) → −size, −1
   *
   * Replaces the paginated scan that bounded `getVideoEditorTotalStorageStats`
   * at TOTAL_STORAGE_STATS_PAGE_SIZE = 1000. Once the
   * `backfillVideoEditorStorageCounter` cron has run, the counter is the
   * source of truth and `getVideoEditorTotalStorageStats` returns in O(1)
   * reads. HUC-58 follow-up to PR #887.
   *
   * Widen-migrate-narrow pattern: the table is added in this PR, mutations
   * write to it from day one, and the cron backfills existing rows. The
   * paginated scan is replaced in the same PR (narrow), so there is no
   * window where reads depend on the counter without backfill coverage.
   */
  videoEditorStorageStats: defineTable({
    videoEditorId: v.string(),
    usedBytes: v.number(),
    fileCount: v.number(),
    lastUpdatedAt: v.number(),
    // Set on every mutation that touches a placeholder counter
    // (`lastUpdatedAt === 0`) to the mutation's timestamp. Lets the
    // hourly cron reconcile distinguish (a) a placeholder no
    // mutation has touched since its scan started (safe to
    // overwrite) from (b) a placeholder a concurrent mutation
    // just touched (skip the write to avoid clobbering fresher
    // delta math). Round-33 Greptile P1 #1: the prior sentinel
    // check `existing.lastUpdatedAt > scanStartTime` was
    // unreachable because `lastUpdatedAt: 0` is never greater than
    // any positive scanStartTime. New field is optional so
    // existing rows (written before this PR) keep working — the
    // cron treats undefined as "never touched".
    placeholderTouchedAt: v.optional(v.number()),
  }).index("by_videoEditorId", ["videoEditorId"])
    .index("by_placeholder", ["lastUpdatedAt"]),

  instructorUploads: defineTable({
    // Unassigned uploads (widen): `undefined` means the file has not been
    // assigned to an instructor yet. Admins or video editors can upload
    // without picking an instructor, then an admin assigns one later via
    // `instructorUploads.assignUploadInstructor`. Access to unassigned
    // rows is limited to admins and the uploader (`uploadedById`).
    instructorId: v.optional(v.string()),
    filename: v.string(),
    originalName: v.string(),
    contentType: v.string(),
    size: v.number(),
    b2FileId: v.optional(v.string()),
    b2UploadId: v.optional(v.string()),
    b2PartEtags: v.optional(v.string()),
    status: v.union(v.literal("pending"), v.literal("uploading"), v.literal("completed"), v.literal("archived"), v.literal("failed"), v.literal("deleted"), v.literal("deleting")),
    errorMessage: v.optional(v.string()),
    archivedAt: v.optional(v.number()),
    s3Key: v.optional(v.string()),
    s3Url: v.optional(v.string()),
    transferStatus: v.optional(v.union(v.literal("pending"), v.literal("transferring"), v.literal("completed"), v.literal("failed"))),
    transferRetryCount: v.optional(v.number()),
    notifiedAt: v.optional(v.number()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
    deleteAttemptCount: v.optional(v.number()),
    lastDeleteAttempt: v.optional(v.number()),
    uploadedById: v.optional(v.string()),
  }).index("by_instructorId", ["instructorId"])
    .index("by_status", ["status"])
    .index("by_transferStatus", ["transferStatus"])
    .index("by_createdAt", ["createdAt"])
    .index("by_status_createdAt", ["status", "createdAt"])
    .index("by_legacyId", ["legacyId"])
    .index("by_uploadedById", ["uploadedById"])
    // PR-quotas: per-editor quota enforcement scoped to the assigned instructor.
    .index("by_uploadedById_instructorId", ["uploadedById", "instructorId"])
    // Round-34 Greptile P1: compound `by_uploadedById_status` so
    // the `confirmPlaceholderZeroSweep` cron can probe for active
    // uploads per editor with a narrow index range instead of
    // scanning the full `by_uploadedById` range and applying a
    // status filter (which exhausts the mutation's read budget on
    // editors with large deleted-only histories).
    .index("by_uploadedById_status", ["uploadedById", "status"])
    // PR1: indexed ordered listings for instructor + video-editor
    // dashboard queries (`getAllUploads`, `getVideoEditorUploads`).
    .index("by_instructorId_createdAt", ["instructorId", "createdAt"])
    .index("by_uploadedById_createdAt", ["uploadedById", "createdAt"])
    // PR1: per-filename lookup for `findOrphanedFiles` so the admin
    // orphan-cleanup page does one indexed read per B2 key instead
    // of a full table `.collect()`.
    .index("by_filename", ["filename"]),

  studentOnboardingSubmissions: defineTable({
    userId: v.string(),
    instructorId: v.id("instructors"),
    sessionPackId: v.id("sessionPacks"),
    goals: v.string(),
    // Legacy Supabase storage paths. Kept for backward compatibility while
    // submissions migrate to Convex Storage (imageStorageIds).
    imageObjects: v.optional(v.any()),
    imageStorageIds: v.optional(v.array(v.id("_storage"))),
    reviewedAt: v.optional(v.number()),
    reviewedByUserId: v.optional(v.string()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_userId", ["userId"])
    .index("by_instructorId", ["instructorId"])
    .index("by_sessionPackId", ["sessionPackId"])
    .index("by_legacyId", ["legacyId"]),

  // Temporary upload records used to verify that the storageIds submitted by
  // the student were actually uploaded by the authenticated upload flow.
  // Records are keyed by the submission's legacyId and are validated at submit.
  studentOnboardingUploadRecords: defineTable({
    legacyId: v.string(),
    userId: v.string(),
    storageIds: v.array(v.id("_storage")),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_legacyId", ["legacyId"])
    .index("by_userId", ["userId"]),

  kajabiOffers: defineTable({
    instructorSlug: v.string(),
    type: v.union(v.literal("oneOnOne"), v.literal("group")),
    createdAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_instructorSlug", ["instructorSlug"])
    .index("by_type", ["type"]),

  adminDigestSettings: defineTable({
    enabled: v.optional(v.boolean()),
    frequency: v.optional(v.union(v.literal("daily"), v.literal("weekly"), v.literal("monthly"))),
    adminEmail: v.string(),
    lastSentAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }),

  monthlyStorageCosts: defineTable({
    month: v.string(),
    b2StorageCost: v.optional(v.number()),
    b2DownloadCost: v.optional(v.number()),
    b2ApiCost: v.optional(v.number()),
    s3StorageCost: v.optional(v.number()),
    s3RetrievalCost: v.optional(v.number()),
    totalCost: v.optional(v.number()),
    alertSent: v.optional(v.boolean()),
    alertThreshold: v.optional(v.number()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    legacyId: v.optional(v.string()),
  }).index("by_month", ["month"]),

  pendingClerkDeletions: defineTable({
    clerkUserId: v.string(),
    instructorId: v.id("instructors"),
    attempts: v.optional(v.number()),
    lastError: v.optional(v.string()),
    createdAt: v.optional(v.number()),
  }).index("by_clerkUserId", ["clerkUserId"]),

  // Idempotency/audit receipts for Clerk `user.deleted` webhook processing.
  // Keyed by deterministic `clerk-user-deleted:<clerkUserId>` so delivery
  // retries and out-of-order events are no-ops after a completed receipt.
  clerkDeletionReceipts: defineTable({
    key: v.string(),
    clerkUserId: v.string(),
    source: v.optional(v.string()),
    eventId: v.optional(v.string()),
    occurredAt: v.optional(v.number()),
    status: v.union(
      v.literal("processing"),
      v.literal("completed"),
      v.literal("needs_operator_reconciliation"),
      v.literal("failed")
    ),
    attempts: v.number(),
    error: v.optional(v.string()),
    processedAt: v.optional(v.number()),
    auditLogId: v.optional(v.id("auditLogs")),
    linkedUserCount: v.optional(v.number()),
    deactivatedInstructorCount: v.optional(v.number()),
    cancelledHdInvitationCount: v.optional(v.number()),
    cancelledStudentInvitationCount: v.optional(v.number()),
    clerkRevocationStatus: v.optional(
      v.union(v.literal("pending"), v.literal("completed"), v.literal("failed"))
    ),
    revokedSessionCount: v.optional(v.number()),
    revokedInvitationCount: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_clerkUserId", ["clerkUserId"])
    .index("by_status", ["status"]),

  hdInvitations: defineTable({
    email: v.string(),
    role: v.union(v.literal("student"), v.literal("instructor"), v.literal("admin"), v.literal("video_editor")),
    status: v.union(v.literal("pending"), v.literal("accepted"), v.literal("expired"), v.literal("cancelled")),
    clerkInvitationId: v.optional(v.string()),
    invitedByUserId: v.string(),
    expiresAt: v.number(),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    // Deleted-user authorization P0: cancellation/revocation audit fields.
    revokedAt: v.optional(v.number()),
    revokeReason: v.optional(v.string()),
  }).index("by_status", ["status"])
    .index("by_role", ["role"])
    .index("by_email", ["email"])
    .index("by_invitedByUserId", ["invitedByUserId"])
    // PR1: indexed listings for the admin invitation list page.
    // Used by hdInvitations.listHdInvitations to filter + paginate
    // without an unbounded `collect()` scan.
    .index("by_status_createdAt", ["status", "createdAt"])
    .index("by_role_createdAt", ["role", "createdAt"])
    .index("by_email_createdAt", ["email", "createdAt"]),

  hdShareLinks: defineTable({
    uploadId: v.id("instructorUploads"),
    token: v.string(),
    createdByUserId: v.string(),
    createdAt: v.number(),
    expiresAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    label: v.optional(v.string()),
  }).index("by_token", ["token"])
    .index("by_uploadId", ["uploadId"])
    .index("by_createdByUserId_createdAt", ["createdByUserId", "createdAt"]),

  hdShareAccess: defineTable({
    shareId: v.id("hdShareLinks"),
    viewerUserId: v.string(),
    action: v.union(v.literal("view"), v.literal("download")),
    ip: v.optional(v.string()),
    userAgent: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_shareId_createdAt", ["shareId", "createdAt"])
    .index("by_viewerUserId_createdAt", ["viewerUserId", "createdAt"]),

  // PR #4c-2: in-app + email notification rows for ad-hoc call
  // invitations. One row is created when EITHER the workspace's
  // instructor OR the workspace's student starts an ad-hoc call;
  // the OTHER party is the recipient. Deduped on `(userId,
  // sessionId)` via `by_userId_sessionId` — re-starting the same
  // call does not create a duplicate. `emailSentAt` marks the
  // idempotency token for the Resend task (Trigger.dev retries
  // can run the task repeatedly without spamming the recipient).
  // 24-hour TTL on `expiresAt` so unread badges auto-expire and do
  // not stay red forever when the student never opens them.
  //
  // `callerRole` records who started the call (instructor vs.
  // student) so the toast/email/bell can phrase the invite as
  // "Your instructor has started…" vs "Your student has started…"
  // rather than always defaulting to the instructor framing. The
  // student-initiated case was previously mislabeled as the
  // instructor having started the call. Optional for rows inserted
  // before this field existed; the UI falls back to instructor
  // framing when it is absent.
  inCallNotifications: defineTable({
    userId: v.string(),
    sessionId: v.id("sessions"),
    workspaceId: v.id("workspaces"),
    // PR #3: widened from `v.literal("ad_hoc_call_invite")` to a union
    // so the same bell reader (`getUnreadForUser` in
    // `convex/inCallNotifications.ts`) can render both ad-hoc-call
    // invites AND `recording_ready` entries from the
    // `recordingReadyNotifications` table. The existing rows keep
    // working — they match the first union literal — so this is a
    // non-destructive widen (no data backfill required).
    kind: v.union(
      v.literal("ad_hoc_call_invite"),
      v.literal("recording_ready")
    ),
    callerRole: v.optional(
      v.union(v.literal("instructor"), v.literal("student"))
    ),
    createdAt: v.number(),
    expiresAt: v.number(),
    readAt: v.optional(v.number()),
    emailSentAt: v.optional(v.number()),
  }).index("by_userId_sessionId", ["userId", "sessionId"])
    .index("by_userId_readAt", ["userId", "readAt"])
    .index("by_sessionId", ["sessionId"])
    .index("by_workspaceId_sessionId", ["workspaceId", "sessionId"]),

  // PR admin-onboarding #1: append-only record of every Kajabi admin
  // onboarding submission. Source of truth for idempotency, state machine,
  // recovery dashboard, and per-pair renewal detection audit trail.
  adminOnboardings: defineTable({
    // Identity + provenance
    email: v.string(),                                // normalized lowercase
    flowVersion: v.number(),                          // = 1 for v1
    source: v.union(
      v.literal("kajabi"),
      v.literal("manual"),
      v.literal("import"),
      v.literal("api"),
      // Self-serve Stripe/PayPal purchase. Before this, a native purchase
      // created a pack, seat, and workspace but no onboarding row, so the
      // questionnaire, its reminders, and the instructor review surface never
      // applied to the buyers who did not come through Kajabi or an admin.
      v.literal("checkout")
    ),
    submittedByUserId: v.string(),                    // Clerk userId of the admin who submitted

    // Kajabi purchase id (transaction id, or the canonical payload hash
    // fallback) used to make webhook-driven onboarding idempotent.
    // Optional: manually/admin-created rows have no external purchase.
    externalPurchaseId: v.optional(v.string()),
    // Student display name from the Kajabi member record. The email is the
    // canonical identity; this is only used for nicer email copy.
    studentName: v.optional(v.string()),

    // State machine
    status: v.union(
      v.literal("queued"),
      v.literal("processing"),
      v.literal("completed"),
      v.literal("failed"),
      v.literal("cancelled")
    ),
    failureReason: v.optional(v.string()),
    attemptCount: v.number(),
    lastAttemptAt: v.optional(v.number()),
    cancelledAt: v.optional(v.number()),
    cancelledByUserId: v.optional(v.string()),
    completedAt: v.optional(v.number()),

    // Per-instructor assignment details. One row per pair. `isRenewal = true`
    // means the seat + workspace already existed and were reused; the
    // sessionPack/seatReservation/workspace IDs are still recorded so the
    // dashboard can link to them.
    perInstructor: v.array(v.object({
      instructorId: v.id("instructors"),
      workspaceId: v.optional(v.id("workspaces")),
      seatReservationId: v.optional(v.id("seatReservations")),
      sessionPackId: v.optional(v.id("sessionPacks")),
      isRenewal: v.boolean(),
      sessionsPerInstructor: v.number(),
      expiresAt: v.optional(v.number()),
      clerkInvitationId: v.optional(v.string()),
      capacityOverride: v.optional(v.boolean()),
      // Set when admin onboarding created a new seat for an instructor
      // who was already at `maxActiveStudents`; the mutation grew the
      // instructor's limit to this value. Absent on renewals and on
      // historical `capacityOverride` rows from the old override flow.
      expandedSeatLimitTo: v.optional(v.number()),
    })),

    // Cross-cutting fields
    capacityOverrideReason: v.optional(v.string()),
    notes: v.optional(v.string()),
    isSeparateStudentRecord: v.boolean(),
    onboardingAlias: v.optional(v.string()),
    existingWorkspaceIds: v.array(v.id("workspaces")),

    // PR 12 PR 3: assignedStudentClerkId is set by the `user.created`
    // Clerk webhook once the student signs up via the invite. The
    // /onboarding/[id] page and the auth-redirect helper use this
    // field to authorise the student to view their own onboarding
    // status without leaking existence to non-assigned users. Optional
    // because the student may not have signed up yet (and historically
    // populated adminOnboardings rows are missing this field).
    assignedStudentClerkId: v.optional(v.string()),

    // PR 14 — Student timezone (IANA name, e.g. "America/New_York").
    // Captured by the questionnaire page's <TimezonePicker>
    // (apps/platform/components/onboarding/timezone-picker.tsx),
    // which auto-detects via `Intl.DateTimeFormat().resolvedOptions()
    // .timeZone` on first mount and offers a manual dropdown override.
    // Captured so future scheduling / Google Calendar / Apple Calendar
    // integrations can render the student's preferred local time
    // without a second prompt for the timezone. Set by the assigned
    // student only, via `setStudentTimezone` in adminOnboarding.ts.
    // Additive — pre-existing rows have `undefined`, which renders as
    // "Timezone not set" in the staff review row.
    studentTimezone: v.optional(v.string()),
    studentTimezoneSetAt: v.optional(v.number()),

    // Append-only event history. Bounded by transitions + email sends
    // (typically <20 entries per row) — does not violate Convex's
    // no-unbounded-lists rule.
    timeline: v.array(v.object({
      at: v.number(),
      event: v.union(
        v.literal("queued"),
        v.literal("processing_started"),
        v.literal("email_sent"),
        v.literal("discord_queued"),
        v.literal("completed"),
        v.literal("failed"),
        v.literal("retrying"),
        v.literal("cancelled"),
        v.literal("capacity_override"),
        v.literal("alias_set"),
        v.literal("released"),
        v.literal("invitation_resent")
      ),
      actorUserId: v.optional(v.string()),
      details: v.optional(v.string()),
    })),

    // Email receipts (PR 2 stub sets `stub: true`; PR 3 sets the real
    // recipient-level fields). `instructors` tracks Convex instructor IDs
    // (not userIds) of instructors who received a notification email.
    emailsSent: v.optional(v.object({
      student: v.optional(v.boolean()),
      instructors: v.optional(v.array(v.string())),    // Convex instructor IDs; v.id("instructors") widened in PR 3
      adminSummary: v.optional(v.boolean()),
      // PR 4 cloud-review fix (greptile-apps): per-address tracking so a
      // partial admin-send failure on one recipient does not block retries
      // to the failed recipient. Widened additively — legacy rows without
      // this field simply re-attempt all addresses on next run.
      adminSummaryByEmail: v.optional(v.record(v.string(), v.boolean())),
      stub: v.optional(v.boolean()),
    })),

    createdAt: v.number(),

    // HUC-107: reminder bookkeeping for students who have an assigned
    // adminOnboardings row but never created an onboardingQuestionnaireSubmissions
    // row (the Clerk user.created race). The submission-row cron cannot see
    // these students, so the same reminder cadence is tracked here.
    questionnaireReminderCount: v.optional(v.number()),
    lastQuestionnaireReminderAt: v.optional(v.number()),
  }).index("by_email", ["email"])
    .index("by_status", ["status"])
    .index("by_status_createdAt", ["status", "createdAt"])
    .index("by_submittedByUserId", ["submittedByUserId"])
    .index("by_onboardingAlias", ["onboardingAlias"])
    .index("by_email_source", ["email", "source"])
    .index("by_externalPurchaseId", ["externalPurchaseId"])
    .index("by_assignedStudentClerkId_createdAt", [
      "assignedStudentClerkId",
      "createdAt",
    ]),

  // Email-intake queue for Kajabi purchase confirmations. The Kajabi plan
  // does not expose webhooks, so support@ is added to each offer; Resend
  // receives the confirmation, an Inngest poll parses it, and an admin
  // approves the onboarding from `/admin/kajabi-purchases`.
  kajabiPurchaseInbox: defineTable({
    // Resend received-email id. Primary idempotency key for the poll.
    resendEmailId: v.string(),
    resendThreadId: v.optional(v.string()),
    fromAddress: v.string(),
    subject: v.string(),
    receivedAt: v.number(),

    // Parsed from the confirmation. `offerTitle` is the raw Kajabi product
    // name; `purchaseType` is derived from it.
    offerTitle: v.string(),
    purchaseType: v.union(
      v.literal("one-on-one"),
      v.literal("group"),
      v.literal("unknown")
    ),
    instructorName: v.optional(v.string()),
    studentName: v.optional(v.string()),
    studentEmail: v.optional(v.string()),
    // Kajabi purchase id (stable) and contact id from the "View Customer"
    // link. Either can be used for duplicate detection.
    kajabiPurchaseId: v.optional(v.string()),
    kajabiContactId: v.optional(v.string()),

    // Set when this message claims a purchase id that an earlier message
    // already claims, with a different sender or student. The inbox accepts
    // mail from anyone, so a purchase id is not proof of authenticity; the
    // conflicting row is kept (not silently dropped) so staff can see both
    // claims and dismiss the forgery.
    conflictWith: v.optional(v.id("kajabiPurchaseInbox")),

    // Full plain-text body for admin verification. Never rendered to the
    // student or sent anywhere.
    rawText: v.string(),

    status: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("dismissed")
    ),
    approvedByUserId: v.optional(v.string()),
    approvedAt: v.optional(v.number()),
    onboardingId: v.optional(v.id("adminOnboardings")),
    dismissedByUserId: v.optional(v.string()),
    dismissedAt: v.optional(v.number()),
    dismissReason: v.optional(v.string()),

    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status_createdAt", ["status", "createdAt"])
    .index("by_resendEmailId", ["resendEmailId"])
    .index("by_kajabiPurchaseId", ["kajabiPurchaseId"])
    .index("by_studentEmail", ["studentEmail"]),

  // Dedupe log for onboarding follow-up reminders (48h/5d student
  // sign-up nudges, 7-day admin check-in, 3-day instructor review nudge).
  // One row per dedupe key, so a cron replay cannot double-send.
  /**
   * Staged outbox for the automated onboarding follow-ups.
   *
   * Every nudge the hourly `onboarding-follow-ups` worker would send is first
   * written here as `pending_review`. Nothing leaves until an admin approves
   * it, and "do not send" is expressed by parking the row as `suppressed`
   * with a reason — the dedupe key then keeps the scan from re-queueing it.
   */
  onboardingReminders: defineTable({
    dedupeKey: v.string(),
    onboardingId: v.id("adminOnboardings"),
    kind: v.union(
      v.literal("student_invite_48h"),
      v.literal("student_invite_5d"),
      v.literal("admin_stale_7d"),
      v.literal("instructor_review_3d")
    ),
    recipient: v.string(),
    // Absent until the provider accepts the send.
    sentAt: v.optional(v.number()),
    resendId: v.optional(v.string()),

    // Review staging. Rows written before the outbox existed have neither
    // field and are treated as already sent.
    status: v.optional(
      v.union(
        v.literal("pending_review"),
        v.literal("approved"),
        // Claimed by a worker run. A crashed run leaves the row here; the
        // claim mutation re-claims rows whose claim is stale.
        v.literal("sending"),
        v.literal("sent"),
        v.literal("suppressed")
      )
    ),
    createdAt: v.optional(v.number()),
    claimedAt: v.optional(v.number()),
    recipientName: v.optional(v.string()),
    recipientKind: v.optional(
      v.union(
        v.literal("student"),
        v.literal("instructor"),
        v.literal("admin")
      )
    ),
    subject: v.optional(v.string()),
    // Plain-text body, shown in the review UI. The worker rebuilds the HTML
    // from `context` at send time so the stored row stays small.
    previewText: v.optional(v.string()),
    // JSON of the builder inputs (student/instructor names, days pending, …).
    context: v.optional(v.string()),
    // Why the scan queued it, in one line, for the reviewer.
    reason: v.optional(v.string()),
    reviewedByUserId: v.optional(v.string()),
    reviewedAt: v.optional(v.number()),
    suppressReason: v.optional(v.string()),
  })
    .index("by_dedupeKey", ["dedupeKey"])
    .index("by_onboardingId", ["onboardingId"])
    .index("by_kind_sentAt", ["kind", "sentAt"])
    .index("by_status_createdAt", ["status", "createdAt"]),

  /**
   * First-contact SLA state (PR: 48h instructor nudge / day-4 escalation).
   *
   * One row per mentorship workspace, created when the purchase kickoff is
   * posted. The hourly job resolves it as soon as an instructor message
   * appears; otherwise it nudges at 48h and escalates at 96h.
   */
  firstContactFollowUps: defineTable({
    workspaceId: v.id("workspaces"),
    instructorUserId: v.string(),
    instructorEmail: v.optional(v.string()),
    studentUserId: v.string(),
    instructorName: v.string(),
    studentName: v.string(),
    kickoffAt: v.number(),
    status: v.union(
      v.literal("open"),
      // Escalated rows leave the hourly batch so 500 silent instructors cannot
      // starve later purchases; they stay in the admin queue for a human.
      v.literal("escalated"),
      v.literal("resolved")
    ),
    nudgedAt: v.optional(v.number()),
    // Email delivery is tracked separately from the nudge itself: a Resend
    // failure must not block the day-4 escalation, and a success must not be
    // re-sent on a retry.
    nudgedEmailSentAt: v.optional(v.number()),
    escalatedAt: v.optional(v.number()),
    escalationEmailSentAt: v.optional(v.number()),
    resolvedAt: v.optional(v.number()),
    lastCheckedAt: v.optional(v.number()),
  }).index("by_workspaceId", ["workspaceId"])
    .index("by_status_kickoffAt", ["status", "kickoffAt"])
    // Oldest-checked-first rotation so escalated rows are re-checked for a
    // reply without a fixed slice starving them.
    .index("by_status_lastCheckedAt", ["status", "lastCheckedAt"]),

  /**
   * In-app lifecycle notifications (PR: notification centre).
   *
   * Separate from `inCallNotifications` and `recordingReadyNotifications`:
   * those cover ephemeral call state and keep their own read semantics. This
   * table is for durable lifecycle items (new student, questionnaire
   * submitted, renewal due, seat grace/released) that the bell merges into one
   * list.
   */
  notifications: defineTable({
    userId: v.string(),
    kind: v.union(
      v.literal("new_student"),
      v.literal("questionnaire_submitted"),
      v.literal("renewal_due"),
      v.literal("seat_grace"),
      v.literal("seat_released"),
      v.literal("fulfilment_problem"),
      v.literal("access_review")
    ),
    title: v.string(),
    body: v.optional(v.string()),
    /** In-app path to open when the item is clicked. */
    href: v.optional(v.string()),
    /** Stable key so retries and duplicate events produce one row. */
    dedupeKey: v.string(),
    // Non-optional so the unread index can filter without scanning history.
    // `readAt` keeps the timestamp for display/audit.
    read: v.boolean(),
    readAt: v.optional(v.number()),
    createdAt: v.number(),
  }).index("by_userId_createdAt", ["userId", "createdAt"])
    .index("by_userId_read_createdAt", ["userId", "read", "createdAt"])
    .index("by_dedupeKey", ["dedupeKey"]),

  suppressionEvents: defineTable({
    kind: v.union(
      v.literal("bounce"),
      v.literal("complaint"),
      v.literal("unsubscribe"),
      v.literal("removed")
    ),
    email: v.string(),
    domain: v.string(),
    resendId: v.string(),
    bounceType: v.optional(v.string()),
    reason: v.optional(v.string()),
    receivedAt: v.number(),
    occurredAt: v.number(),
    audienceId: v.optional(v.string()),
    dashboardRelevant: v.optional(v.boolean()),
    raw: v.any(),
  }).index("by_occurredAt", ["occurredAt"])
    .index("by_domain_and_occurredAt", ["domain", "occurredAt"])
    .index("by_kind_and_occurredAt", ["kind", "occurredAt"])
    .index("by_resendId_and_kind", ["resendId", "kind"])
    .index("by_dashboardRelevant_and_occurredAt", ["dashboardRelevant", "occurredAt"]),

  deniedDomains: defineTable({
    domain: v.string(),
    firstDeniedAt: v.number(),
    lastDeniedAt: v.number(),
    kind: v.union(v.literal("bounce"), v.literal("complaint")),
    note: v.optional(v.string()),
    acknowledgedAt: v.optional(v.number()),
    acknowledgedByUserId: v.optional(v.string()),
  })
    .index("by_domain", ["domain"])
    .index("by_lastDeniedAt", ["lastDeniedAt"])
    .index("by_kind", ["kind"]),

  reconcileRunState: defineTable({
    lastStartedAt: v.number(),
    currentRunStartedAt: v.optional(v.number()),
    currentRunId: v.optional(v.string()),
    lastCompletedAt: v.optional(v.number()),
  }),

  // PR Metrics 3a: per-day batched counts from Resend's
  // `GET /v1/emails/metrics?granularity=daily&dimensions=period`.
  // Provides the volume baseline that PR 3b uses to compute
  // bounce / complaint / unsubscribe RATES for the dashboard
  // (Phase 1 PR 2c uses absolute counts over the 7-day window
  // because this table did not exist yet). Idempotency key is
  // `(date, audienceId, kind)` — Resend's daily count for a
  // given (audience, kind) is updated in place on every cron run
  // because the API's "as of now" total for a day refines over
  // time. `source` discriminates between the API path (PR 3a)
  // and the future webhook-aggregated path (PR 3c if requested).
  dailyEmailMetrics: defineTable({
    date: v.string(),
    audienceId: v.optional(v.string()),
    kind: v.union(
      v.literal("bounce"),
      v.literal("complaint"),
      v.literal("delivery"),
      v.literal("open"),
      v.literal("click")
    ),
    count: v.number(),
    source: v.union(v.literal("api"), v.literal("webhook_reconcile")),
    ingestedAt: v.number(),
  })
    .index("by_date", ["date"])
    .index("by_date_and_kind", ["date", "kind"])
    .index("by_date_and_audienceId_and_kind", ["date", "audienceId", "kind"]),

  // PR 12 PR 4: student-facing onboarding questionnaire. One row per
  // `adminOnboardings` id; created lazily on first draft save and
  // updated on every auto-save keystroke. Bumps `questionnaireVersion`
  // whenever the canonical `ONBOARDING_QUESTIONS` const changes; old
  // submissions keep their original version so the instructor view
  // renders historical wording.
  //
  // Greptile P2 (PR 2 #5): avoided a `by_status_updatedAt` index with
  // an infinite time range because the cron filters on `updatedAt <
  // now - 1h`; a sparse `by_stale_drafts` index keyed on
  // `[status, updatedAt]` is exactly what the cron needs to drain
  // candidates cheaply. Because `updatedAt` is appended, the cron
  // can scan the head of the index and stop at the first non-stale
  // row.
  onboardingQuestionnaireSubmissions: defineTable({
    onboardingId: v.id("adminOnboardings"),
    studentClerkId: v.string(),
    questionnaireVersion: v.number(),
    status: v.union(v.literal("draft"), v.literal("submitted")),
    answers: v.array(v.object({
      questionId: v.string(),
      questionText: v.string(),
      answerText: v.string(),
    })),
    inspirations: v.array(v.object({
      name: v.string(),
    })),
    createdAt: v.number(),
    updatedAt: v.number(),
    submittedAt: v.optional(v.number()),
    // Instructor review bookkeeping for the questionnaire flow.
    // Review state is stored PER REVIEWER so one assigned
    // instructor's review never removes the questionnaire from a
    // co-instructor's Unreviewed inbox. Each entry records who
    // reviewed it and when; `/instructor/onboarding` resolves the
    // caller's own entry. Additive — legacy rows without this field
    // simply read as unreviewed.
    reviews: v.optional(v.array(v.object({
      userId: v.string(),
      reviewedAt: v.number(),
    }))),
    // PR 4: abandonment-reminder bookkeeping. The cron
    // (`checkStaleOnboardingDrafts` in
    // `convex/onboardingReminders.ts`) writes these fields; the
    // beacon API route (`/api/onboarding/[id]/abandoned`) only stamps
    // `lastSeenAt` (does NOT count toward `reminderCount`). Cap of
    // `ONBOARDING_REMINDER_MAX_COUNT` enforced by the cron.
    lastSeenAt: v.optional(v.number()),
    lastReminderSentAt: v.optional(v.number()),
    reminderCount: v.optional(v.number()),
    // Greptile round-18 P1 #1: server-side save-ordering
    // counter. Each save (autosave + tab-close flush) sends a
    // monotonic `clientSaveId`; the server keeps the latest
    // value and rejects incoming writes whose `clientSaveId`
    // is not strictly greater. Prevents an older autosave from
    // overwriting a newer tab-close flush when requests
    // arrive out of order.
    lastClientSaveId: v.optional(v.number()),
    // HUC-95: instructor-notification bookkeeping.
    // `submitQuestionnaire` writes this field atomically with
    // the `status: "submitted"` flip so the Inngest consumer
    // (`onboarding-questionnaire-submitted-notification`) has a
    // server-side "this submission has already been claimed for
    // notification" claim that survives Inngest retries. The
    // field is set BEFORE the action emits the
    // `questionnaire/submitted` event, so a re-fire of the
    // action that's somehow re-scheduled (Convex scheduler
    // replay) is a no-op. Resend's per-recipient
    // `idempotencyKey` provides the second layer of dedupe on
    // the consumer side; see the function file for the
    // `questionnaire-submitted-notification:` prefix.
    notifiedInstructorAt: v.optional(v.number()),
  })
    .index("by_onboardingId", ["onboardingId"])
    .index("by_status_updatedAt", ["status", "updatedAt"])
    .index("by_studentClerkId", ["studentClerkId"])
    // Greptile round-15 P1 #2: query submitted questionnaires
    // newest-first by submittedAt so the instructor page sees
    // recent submissions even when older records exist. Combined
    // with the cursor-paginated call site, the instructor can
    // keep paging until they've seen everything.
    .index("by_status_submittedAt", ["status", "submittedAt"])
    // Reminder-scan P2: cron skips exhausted drafts at the
    // index level via `q.lt("reminderCount", MAX)`. New
    // inserts in `saveQuestionnaireDraft` set `reminderCount: 0`;
    // legacy rows with undefined `reminderCount` are excluded
    // from the index until the one-off
    // `backfillReminderCountZeroForLegacyDrafts` migration
    // patches them. After backfill, exhausted drafts (rows
    // whose `reminderCount >= ONBOARDING_REMINDER_MAX_COUNT`)
    // sit past the upper bound and never re-enter the cron's
    // working set.
    .index("by_status_reminderCount_updatedAt", [
      "status",
      "reminderCount",
      "updatedAt",
    ]),

  // PR 12 PR 4: work-example image uploads for the questionnaire.
  // Backs onto B2 with a dedicated `onboarding/<onboardingId>/`
  // prefix so the lifecycle rule can purge them when the
  // `adminOnboardings` row reaches a terminal status. Active rows
  // (status="active") are the ones the instructor view shows;
  // "pending" is the upload-in-flight state minted by
  // `recordWorkExampleUpload`; "deleted" is the terminal state after
  // `purgeWorkExamples` runs.
  onboardingWorkExamples: defineTable({
    onboardingId: v.id("adminOnboardings"),
    studentClerkId: v.string(),
    b2Key: v.string(),
    fileName: v.string(),
    contentType: v.string(),
    size: v.number(),
    status: v.union(v.literal("pending"), v.literal("active"), v.literal("deleted")),
    uploadedAt: v.number(),
    deletedAt: v.optional(v.number()),
    // Set by the 6-month retention sweep after the B2 object (all
    // versions) was removed. A row can be `deleted` (hidden) while its
    // object still exists — cancellation only soft-deletes — so this is
    // the stamp that keeps the sweep from re-listing the same key every
    // day.
    artifactDeletedAt: v.optional(v.number()),
    // Client-supplied id used to correlate the B2 PUT callback with
    // the row. Stable across retries so a re-upload of the same file
    // is idempotent on `recordWorkExampleUpload`.
    fileId: v.string(),
  })
    .index("by_onboardingId", ["onboardingId"])
    .index("by_onboardingId_active", ["onboardingId", "status"])
    // Retention sweep: lists rows that have not had their B2 object
    // removed yet (`artifactDeletedAt` absent) without rescanning the
    // stamped history.
    .index("by_status_artifactDeletedAt_uploadedAt", [
      "status",
      "artifactDeletedAt",
      "uploadedAt",
    ])
    // Greptile round-13 P1 #4: a caller can re-use the same
    // (fileId, fileName) and receive multiple reservations for
    // the same b2Key, which lets a single uploaded object count
    // as N required work examples. Reuse existing pending/active
    // reservations by b2Key for the same onboarding so retries
    // collapse to one row.
    .index("by_onboardingId_b2Key", ["onboardingId", "b2Key"]),

  /**
   * Onboarding artwork ZIP exports. Mirrors `workspaceExports` but is
   * keyed by onboarding instead of workspace, because the reviewer
   * surface (instructor inbox → `/onboarding/[id]`) has no workspace
   * yet — a workspace is only created once the onboarding completes.
   *
   * The Trigger.dev task `process-onboarding-artwork-export` zips the
   * active work-example images straight from the workspace B2 bucket
   * and writes the archive back to B2 under
   * `onboarding/<onboardingId>/exports/...`. Nothing moves through
   * Convex storage.
   */
  onboardingArtworkExports: defineTable({
    onboardingId: v.id("adminOnboardings"),
    // Clerk subject of the instructor/admin/support member who asked
    // for the archive. Derived from auth, never from the client.
    requestedBy: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("processing"),
      v.literal("completed"),
      v.literal("failed")
    ),
    downloadUrl: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
    errorMessage: v.optional(v.string()),
    // Explicit user-cancel marker — see the matching field on
    // `workspaceExports`. Kept separate from `errorMessage` so a
    // retried task cannot revive a cancelled export.
    cancelledAt: v.optional(v.number()),
    // Number of images included. Written by the task on completion so
    // the reviewer can tell a partial archive from a complete one.
    fileCount: v.optional(v.number()),
  })
    .index("by_onboardingId", ["onboardingId"])
    .index("by_status", ["status"])
    .index("by_expiresAt", ["expiresAt"]),

  /**
   * Tech Queue #52 — sanitized recording-health results retained 180 days
   * (purged by `convex/recordingHealth.ts` cron). Only safe hashes/refs,
   * sanitized check ids/outcomes/reasons, timestamps, retention/deployment
   * metadata, and idempotency keys are stored here; raw recording keys/URLs,
   * signed URLs, PII, secrets, and media never enter this table.
   */
  recordingHealthResults: defineTable({
    sessionIdRef: v.string(),
    recordingKeyHash: v.string(),
    sweepPath: v.union(v.literal("new"), v.literal("catchup")),
    idempotencyKey: v.string(),
    status: v.union(v.literal("pass"), v.literal("warn"), v.literal("fail")),
    checks: v.array(
      v.object({
        id: v.string(),
        outcome: v.union(v.literal("pass"), v.literal("warn"), v.literal("fail")),
        reason: v.string(),
      })
    ),
    checkedAt: v.number(),
    recordedAt: v.number(),
    retainUntil: v.number(),
    infrastructureFailure: v.boolean(),
    deploymentVersion: v.optional(v.string()),
  })
    .index("by_idempotencyKey", ["idempotencyKey"])
    .index("by_recordedAt", ["recordedAt"])
    .index("by_retainUntil", ["retainUntil"])
    .index("by_recordingKeyHash", ["recordingKeyHash"])
    .index("by_sessionIdRef", ["sessionIdRef"]),

  /**
   * Tech Queue #52 — singleton rollout state. `shadowStartedAt` is persisted
   * server-side and anchors the 7-day digest-only shadow gate; existing rows
   * are never backdated and hard-failure Discord delivery remains fail-closed.
   */
  recordingHealthRolloutState: defineTable({
    key: v.string(),
    shadowStartedAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  /**
   * Tech Queue #55 — support-inbox alerting shadow singleton state.
   * `shadowStartedAt` is persisted server-side on first enabled run and is
   * never accepted from request bodies or backdated. `lastReceivedAt` /
   * `lastEmailIdHash` form a monotonic watermark alongside immutable
   * `supportInboxMessages.emailIdHash` dedupe.
   */
  supportInboxShadowState: defineTable({
    key: v.string(),
    shadowStartedAt: v.number(),
    lastReceivedAt: v.number(),
    lastEmailIdHash: v.string(),
    lastDigestWindowEnd: v.optional(v.number()),
    // Opaque Resend email-list pagination ids only (no sender/subject/body).
    // `newestSeenId` is the fresh-scan stop boundary; `pollCursor` resumes
    // older-mail scans past the 5-page/50-detail per-poll caps. Cleared when
    // each scan reaches the end of the mailbox.
    newestSeenId: v.optional(v.string()),
    pollCursor: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  /**
   * Tech Queue #55 — minimal sanitized metadata per processed support message.
   * No bodies, excerpts, HTML, attachments, links, or credentials are stored.
   * Rows are deduped by `emailIdHash` and bounded by `retainUntil`.
   */
  supportInboxMessages: defineTable({
    emailIdHash: v.string(),
    groupKey: v.string(),
    sender: v.string(),
    subject: v.string(),
    receivedAt: v.number(),
    firstSeenAt: v.number(),
    priority: v.union(
      v.literal("P1"),
      v.literal("P2"),
      v.literal("P3"),
      v.literal("P4")
    ),
    urgent: v.boolean(),
    quarantined: v.boolean(),
    signalCode: v.string(),
    retainUntil: v.number(),
    createdAt: v.number(),
  })
    .index("by_emailIdHash", ["emailIdHash"])
    .index("by_groupKey", ["groupKey"])
    .index("by_receivedAt", ["receivedAt"])
    .index("by_firstSeenAt", ["firstSeenAt"])
    .index("by_retainUntil", ["retainUntil"]),

  /**
   * Tech Queue #55 — hashes of checked non-support messages so unrelated mail
   * is not detail-fetched on every poll. Stores no sender/subject/body.
   */
  supportInboxIgnoredEmails: defineTable({
    emailIdHash: v.string(),
    firstSeenAt: v.number(),
    retainUntil: v.number(),
    createdAt: v.number(),
  })
    .index("by_emailIdHash", ["emailIdHash"])
    .index("by_retainUntil", ["retainUntil"]),

  /**
   * Tech Queue #55 — atomic day-level claim/delivery ledger for gated daily
   * Muse digest delivery (one row per UTC day; unique `key`).
   */
  supportInboxAlertRuns: defineTable({
    key: v.string(),
    kind: v.union(v.literal("muse_digest")),
    status: v.union(
      v.literal("claimed"),
      v.literal("delivered"),
      v.literal("undelivered")
    ),
    attempts: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
    deliveredAt: v.optional(v.number()),
    deliveryError: v.optional(v.string()),
  })
    .index("by_key", ["key"])
    .index("by_createdAt", ["createdAt"]),

  /**
   * Operational alerts (W6). A row is written before the alert is delivered so
   * dedupe survives across serverless instances; `delivered` + `deliveryError`
   * make a missing/broken alert channel visible on the Admin dashboard.
   */
  opsAlerts: defineTable({
    severity: v.union(
      v.literal("critical"),
      v.literal("warning"),
      v.literal("info")
    ),
    event: v.string(),
    dedupeKey: v.string(),
    message: v.string(),
    source: v.optional(v.string()),
    entityId: v.optional(v.string()),
    /** Pre-sanitized JSON; never a raw provider body or credential. */
    context: v.optional(v.string()),
    delivered: v.boolean(),
    deliveryError: v.optional(v.string()),
    deliveredAt: v.optional(v.number()),
    /** Lease held by one caller while it posts this alert. */
    deliveryClaimedAt: v.optional(v.number()),
    // Set when the condition cleared (e.g. the refund email succeeded on a
    // later path). Resolved rows stay for audit but drop out of the Admin
    // window, so a recovered failure stops looking active.
    resolvedAt: v.optional(v.number()),
    // Explicit so the Admin summary can read exactly the window instead of
    // taking the newest N rows and under-counting a sustained incident.
    createdAt: v.number(),
  })
    .index("by_dedupeKey", ["dedupeKey"])
    .index("by_event", ["event"])
    .index("by_createdAt", ["createdAt"])
    .index("by_event_createdAt", ["event", "createdAt"]),

  /**
   * Stripe failed-payment draft queue. Temporary: this table and its admin
   * page go away when Kajabi subscriptions end.
   */
  stripeFailedPayments: defineTable({
    invoiceId: v.string(),
    status: v.union(
      v.literal("draft"),
      v.literal("sending"),
      v.literal("sent"),
      v.literal("dismissed")
    ),
    payerName: v.string(),
    payerEmail: v.string(),
    invoiceNumber: v.optional(v.string()),
    amountDue: v.number(),
    currency: v.string(),
    subscriptionId: v.optional(v.string()),
    offerName: v.optional(v.string()),
    failureCode: v.optional(v.string()),
    failureMessage: v.optional(v.string()),
    cardBrand: v.optional(v.string()),
    cardLast4: v.optional(v.string()),
    attemptCount: v.optional(v.number()),
    nextPaymentAttempt: v.optional(v.number()),
    hostedInvoiceUrl: v.optional(v.string()),
    studentId: v.optional(v.id("users")),
    draftSubject: v.string(),
    draftBody: v.string(),
    /** Set while an admin send is in flight; blocks edits/dismiss/duplicate sends. */
    sendClaimedAt: v.optional(v.number()),
    sentAt: v.optional(v.number()),
    resendMessageId: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_invoiceId", ["invoiceId"])
    .index("by_status_createdAt", ["status", "createdAt"])
    .index("by_createdAt", ["createdAt"]),

  // Tech Queue #23 Seminar MVP (first slice): additive event + registration
  // tables. Feature is staged behind SEMINAR_MVP_ENABLED (default off).
  seminars: defineTable({
    slug: v.string(),
    title: v.string(),
    description: v.optional(v.string()),
    hostName: v.optional(v.string()),
    hostInstructorId: v.optional(v.id("instructors")),
    startAt: v.number(),
    endAt: v.optional(v.number()),
    timezone: v.optional(v.string()),
    capacity: v.number(),
    status: v.union(
      v.literal("draft"),
      v.literal("published"),
      v.literal("canceled")
    ),
    createdBy: v.string(),
    createdAt: v.number(),
    updatedAt: v.optional(v.number()),
  })
    .index("by_slug", ["slug"])
    .index("by_status_startAt", ["status", "startAt"])
    .index("by_startAt", ["startAt"]),

  seminarRegistrations: defineTable({
    seminarId: v.id("seminars"),
    name: v.string(),
    email: v.string(),
    status: v.union(v.literal("registered"), v.literal("canceled")),
    createdAt: v.number(),
  })
    .index("by_seminar_email", ["seminarId", "email"])
    .index("by_seminar_status", ["seminarId", "status"])
    .index("by_email", ["email"]),
});
