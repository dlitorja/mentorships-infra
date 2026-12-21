import { cronJobs } from "convex/server";
import { internalAction, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { scheduleCronHeartbeat } from "./heartbeats";

/**
 * Scheduled cron jobs for background processing.
 * - send-grace-period-final-warning: Runs hourly, sends final warning to seats entering grace period
 * - check-seat-expiration: Runs hourly, processes expired seats and transitions to grace or released
 * - process-discord-action-queue: Runs every 6 hours as a catch-up safety net for Discord actions.
 *   Event-driven scheduling in `migrateDiscordAction` is the primary path for `pending` rows;
 *   the cron recovers stale `processing` rows (lockedAt older than `LOCK_TTL_MS`) that the
 *   live path does not detect.
 * - process-pending-clerk-deletions: Runs every 5 minutes, processes pending Clerk deletions
 * - retry-pending-deletions: Runs hourly, retries uploads stuck in "deleting" state
 * - audit-video-room-name-drift: Runs every 6 hours, calls the PR #7 audit
 *   query and `console.error`s if any duplicate `videoRoomName` group
 *   appears. See `convex/audit/videoRoomNameAudit.ts`.
 * - audit-recording-transfer-drift: Runs hourly, surfaces Daily → B2
 *   recording transfers stuck in pending/uploading (>10 min) or failed
 *   (>24h). See `convex/audit/recordingTransferAudit.ts`.
 * - audit-recording-retention-drift: Runs hourly, surfaces B2 call
 *   recordings whose `recordingExpiresAt` has passed but were not
 *   marked `purged` by the cleanup schedule. See
 *   `convex/audit/recordingRetentionAudit.ts`.
 * - reconcile-recordings-bucket runs in Trigger.dev as a weekly schedule
 *   (`src/trigger/reconcile-recordings-bucket.ts`), not here: the Convex
 *   deployment's B2 key cannot use the native API, so the job uses the
 *   S3-compatible API via `@mentorships/storage`.
 * - reconcile-resend-suppression-list: Runs every 6 hours, syncs the
 *   Resend Suppression List against `suppressionEvents` to detect
 *   rows the webhook missed + entries that have been removed. See
 *   `convex/actions/resendSuppressionList.ts`.
 * - backfill-suppression-dashboard-relevant: Runs every 24 hours,
 *   idempotently stamps the `dashboardRelevant` flag on every
 *   `suppressionEvents` row whose flag is missing or wrong. The first
 *   run after the schema change backfills all rows; subsequent runs
 *   no-op because the flag is already correct. See
 *   `convex/actions/backfillDashboardRelevant.ts`.
 * - fetch-resend-metrics: Runs every 6 hours, pulls the daily batched
 *   counts from `GET https://api.resend.com/emails/metrics` and
 *   upserts them into `dailyEmailMetrics`. Provides the volume baseline
 *   that PR Metrics 3b uses for rate-based thresholds on the email
 *   health dashboard. See `convex/actions/resendMetrics.ts`.
 * - hard-delete-expired-chat-files: Runs every 24 hours, hard-deletes
 *   the Convex storage blob and the `workspaceMessages` row for chat
 *   file/image messages that were soft-deleted more than
 *   `CHAT_FILE_RETENTION_DAYS` (30) ago. See
 *   `convex/cleanup/chatFileRetention.ts`. PR #B.
 * - cleanup-migrated-convex-storage-blobs: Runs every 24 hours,
 *   deletes the Convex Storage blob at `storageId` for
 *   `fileUploads` rows whose migration settled more than
 *   `BACKFILL_GRACE_MS` (7 days) ago and that have no live
 *   references in `workspaceMessages` / `workspaceImages` /
 *   `workspaceNoteComments` / `instructorResources`. See
 *   `convex/cleanup/postMigrationStorageCleanup.ts`. PR
 *   workspace-storage-3a.
 * - cleanup-expired-workspace-b2-uploads: Runs daily at 03:00 UTC,
 *   deletes the B2 object + stamps the ledger for `fileUploads`
 *   rows whose `completedAt` is older than `WORKSPACE_RETENTION_MS`
 *   (18 months) AND that have no live references in the four
 *   referencing tables. This cron is the SOLE source of truth
 *   for retention — no B2 lifecycle rule is applied (PR
 *   workspace-storage-3c round 4 removed
 *   `scripts/set-b2-bucket-lifecycle.ts` because B2's rule
 *   operates on objects, not references, and could delete a
 *   referenced object before this cron had a chance to read its
 *   live references). See `convex/cleanup/workspaceB2Retention.ts`.
 * - cleanup-orphan-b2-objects: Runs weekly on Sunday at 04:00 UTC,
 *   retries B2 DELETE for cancelled `fileUploads` rows whose
 *   immediate `cleanupRejectedB2Upload` hit a permanent failure
 *   (and stopped trying) OR whose crons were paused mid-cleanup.
 *   Same live-reference check as the retention cron. See
 *   `convex/cleanup/workspaceB2OrphanSweep.ts`. PR
 *   workspace-storage-3c.
 * - cleanup-expired-export-records: Runs hourly, deletes terminal
 *   `workspaceExports` / `onboardingArtworkExports` rows older than
 *   `EXPORT_ARTIFACT_TTL_MS` (72h) and marks abandoned in-flight rows
 *   failed. The matching B2 objects are deleted by the Trigger.dev
 *   `cleanup-export-artifacts` schedule. See
 *   `convex/exportMaintenance.ts`.
 * - backfill-video-editor-storage-counter: Runs hourly, re-aggregates
 *   `instructorUploads` rows into the denormalized
 *   `videoEditorStorageStats` counter. The first run after the
 *   schema change seeds every editor; subsequent runs are no-ops
 *   because the mutation is idempotent. See
 *   `convex/actions/backfillVideoEditorStorageCounter.ts`. HUC-58
 *   follow-up to PR #887.
 * - tier2-digest: Runs hourly and posts the Tier 2 digest only during
 *   the 09:00 America/Chicago hour (Convex crons are UTC, so the
 *   action gates on local time instead of drifting across DST).
 *   Owner: Dee. A per-local-day dedupe key makes a second run a
 *   no-op. See `convex/tier2Digest.ts` and `docs/axiom-alerts-v2.md` §4.
 */
const crons = cronJobs();

crons.interval(
  "run-first-contact-sla",
  { hours: 1 },
  internal.firstContactSla.runFirstContactSla,
  {}
);

crons.interval(
  "send-grace-period-final-warning",
  { hours: 1 },
  internal.seatReservations.sendGracePeriodFinalWarning,
  {}
);

crons.interval(
  "check-seat-expiration",
  { hours: 1 },
  internal.sessions.checkSeatExpiration,
  {}
);

crons.interval(
  "process-discord-action-queue",
  { hours: 6 },
  internal.discordActionQueue.processDiscordActionQueue,
  {}
);

crons.interval(
  "process-pending-clerk-deletions",
  { minutes: 5 },
  internal.clerkDeletion.processPendingClerkDeletions,
  {}
);

crons.interval(
  "retry-pending-deletions",
  { hours: 1 },
  internal.crons.retryStuckDeletions,
  {}
);

// NeetoCal webhook bodies can contain student PII. Clear them 30 days after
// receipt; the body hash and classification remain for idempotency/health.
crons.interval(
  "purge-neetocal-webhook-payloads",
  { hours: 24 },
  internal.neetocal.purgeExpiredRawPayloads,
  {}
);

crons.interval(
  "audit-video-room-name-drift",
  { hours: 6 },
  internal.audit.videoRoomNameAudit.auditVideoRoomNameDriftMonitor,
  {}
);

crons.interval(
  "audit-recording-transfer-drift",
  { hours: 1 },
  internal.audit.recordingTransferAudit.auditRecordingTransferDriftMonitor,
  {}
);

crons.interval(
  "audit-recording-retention-drift",
  { hours: 1 },
  internal.audit.recordingRetentionAudit.auditRecordingRetentionDriftMonitor,
  {}
);

// W2: holds reserved at order creation expire if the buyer never pays.
// Release returns the unit; paid orders are skipped (fulfilment consumes).
// W6: paid orders stuck in fulfilment for >10 minutes, alerted once/order/day.
// Gated by OPS_STUCK_CRON_ENABLED for the Inngest -> Convex shadow cutover.
crons.interval(
  "ops-stuck-fulfilment",
  { minutes: 10 },
  internal.opsAlerts.runStuckFulfilmentAlert,
  {}
);

crons.interval(
  "expire-inventory-holds",
  { minutes: 5 },
  internal.instructors.releaseExpiredHoldsWithHeartbeat,
  {}
);

// W2: nightly reconciliation between stored inventory and the ledger.
crons.cron(
  "audit-inventory-drift",
  "0 5 * * *",
  internal.instructors.auditInventoryDrift,
  {}
);

crons.interval(
  "reconcile-resend-suppression-list",
  { hours: 6 },
  internal.actions.resendSuppressionList.runReconcileSuppressionList,
  {}
);

crons.interval(
  "backfill-suppression-dashboard-relevant",
  { hours: 24 },
  internal.actions.backfillDashboardRelevant.runBackfillDashboardRelevant,
  {}
);

crons.interval(
  "fetch-resend-metrics",
  { hours: 6 },
  internal.actions.resendMetrics.fetchAndStore,
  {}
);

crons.interval(
  "hard-delete-expired-chat-files",
  { hours: 24 },
  internal.cleanup.chatFileRetention.hardDeleteExpiredChatFiles,
  {}
);

crons.interval(
  "cleanup-migrated-convex-storage-blobs",
  { hours: 24 },
  internal.cleanup.postMigrationStorageCleanup.cleanupMigratedConvexStorageBlobs,
  {}
);

// Tech Queue #52: sanitized recording-health results are retained 180 days.
// This cron purges rows whose retainUntil passed (batched/self-rescheduling).
crons.cron(
  "purge-recording-health-results",
  "30 3 * * *",
  internal.recordingHealth.purgeExpiredRecordingHealthResults,
  {}
);

crons.cron(
  "cleanup-expired-workspace-b2-uploads",
  "0 3 * * *",
  internal.cleanup.workspaceB2Retention.cleanupExpiredWorkspaceB2Uploads,
  {}
);

crons.cron(
  "cleanup-orphan-b2-objects",
  "0 4 * * 0",
  internal.cleanup.workspaceB2OrphanSweep.cleanupOrphanB2Objects,
  {}
);

// Generated export artifacts (workspace ZIP/CSV, artwork ZIP) expire
// after 72 hours. The B2 objects are deleted by the Trigger.dev
// `cleanup-export-artifacts` schedule; this cron keeps the rows in step
// (delete terminal rows, fail abandoned in-flight rows).
crons.interval(
  "cleanup-expired-export-records",
  { hours: 1 },
  internal.exportMaintenance.pruneExpiredExportRecords,
  {}
);

crons.interval(
  "backfill-video-editor-storage-counter",
  { hours: 1 },
  internal.actions.backfillVideoEditorStorageCounter.runBackfillVideoEditorStorageCounter,
  {}
);

// Tier 2 digest (docs/axiom-alerts-v2.md §4): daily at 09:00
// America/Chicago, owner Dee. The cron fires at minute 0 every hour and the
// action gates on the local hour, so the digest lands at 09:00 local and does
// not move across DST. A zero-signal day is skipped rather than posted.
crons.cron(
  "tier2-digest",
  "0 * * * *",
  internal.tier2Digest.runTier2Digest,
  {}
);

export const retryStuckDeletions = internalAction({
  args: {},
  handler: async (ctx) => {
    await scheduleCronHeartbeat(ctx, {
      cron: "retry-pending-deletions",
      expectedEveryMinutes: 60,
    });

    const stuckUploads = await ctx.runQuery(
      internal.crons.getStuckDeletions,
      { olderThan: Date.now() - 2 * 3600_000 }
    );

    for (const upload of stuckUploads) {
      if ((upload.deleteAttemptCount ?? 0) < 3) {
        await ctx.scheduler.runAfter(0, internal.instructorUploads.deleteUploadFromStorage, {
          uploadId: upload.legacyId ?? upload._id,
          filename: upload.filename || undefined,
          s3Key: upload.s3Key || undefined,
          b2FileId: upload.b2FileId || undefined,
          b2UploadId: upload.b2UploadId || undefined,
        });
      }
    }
  },
});

export const getStuckDeletions = internalQuery({
  args: { olderThan: v.number() },
  handler: async (ctx, args) => {
    const uploads = await ctx.db
      .query("instructorUploads")
      .withIndex("by_status", (q) => q.eq("status", "deleting"))
      .collect();

    return uploads.filter(u =>
      u.status === "deleting" &&
      (u.lastDeleteAttempt ?? u.updatedAt ?? 0) < args.olderThan
    );
  },
});

// W5b: buyers who paid as guests and never signed up still have packs under
// `email:<address>`. Gated by UNLINKED_BUYERS_DIGEST_ENABLED; the Admin panel
// is the primary surface and this only nudges staff once a day.
crons.interval(
  "unlinked-buyers-digest",
  { hours: 24 },
  internal.unlinkedBuyerDigest.runUnlinkedBuyerDigest,
  {}
);

// W1c: one access-review notice per pack whose review date passed with
// sessions left. Once per pack via `accessReviewNotifiedAt`.
// 15-minute cadence: a failed/interrupted send is retried inside Resend's
// 24-hour idempotency window, so a retry dedupes instead of double-sending.
crons.interval(
  "send-access-review-notices",
  { minutes: 15 },
  internal.accessReviewNotices.sendAccessReviewNotices,
  {}
);

export default crons;