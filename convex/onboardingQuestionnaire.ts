import {
  mutation,
  query,
  internalMutation,
  internalQuery,
  MutationCtx,
  QueryCtx,
} from "./_generated/server";
import { v } from "convex/values";
import { Doc, Id } from "./_generated/dataModel";
// HUC-95: import the typed `internal` reference so we can
// `ctx.scheduler.runAfter(0, internal.onboardingQuestionnaireActions.X, ...)`
// from `submitQuestionnaire`. The compiled bundle exposes
// `internal` as a per-module constant from `_generated/api.ts`
// per Convex file-routing convention.
import { internal } from "./_generated/api";
import { createNotification } from "./notificationsCenter";

import {
  MAX_WORK_EXAMPLES_PER_ONBOARDING,
  MIN_INSPIRATIONS,
  MAX_INSPIRATIONS,
  MIN_WORK_EXAMPLES_PER_SUBMISSION,
  ONBOARDING_REQUIRED_QUESTION_IDS,
  ONBOARDING_REMINDER_MAX_COUNT,
  ONBOARDING_REMINDER_OFFSETS_MS,
  ONBOARDING_REMINDER_MIN_GAP_MS,
} from "./workspaceConstants";

/**
 * PR 12 PR 4 — student-facing onboarding questionnaire.
 *
 * Mutations:
 *   - `saveQuestionnaireDraft` — auto-save on every field change,
 *     debounced client-side at ~500ms. Upserts the
 *     `onboardingQuestionnaireSubmissions` row keyed by
 *     `onboardingId`. No-op once `status === "submitted"`.
 *   - `submitQuestionnaire`    — locks the row to `submitted`,
 *     stamps `submittedAt`. The submission status is read by
 *     `getSubmittedQuestionnaireForViewer` for the instructor
 *     view; we do NOT append a `adminOnboardings.timeline`
 *     event here because widening that union requires
 *     regenerating `_generated/` (only happens on push to main
 *     per `.github/workflows/ci.yml`, not on PRs).
 *   - `getQuestionnaireForCurrentUser` — read-side query used by
 *     the `/onboarding/[id]/questionnaire` page to hydrate the
 *     form on mount.
 *   - `getSubmittedQuestionnaireForViewer` — read-side query
 *     used by the instructor view on `/onboarding/[id]` to
 *     render submitted answers + image gallery read-only.
 *   - `recordQuestionnaireSeen` (internal) — stamps `lastSeenAt`
 *     on the submission row, called by the beacon API route.
 *     Does NOT count toward `reminderCount` — only the cron
 *     does that.
 *
 * Permissions:
 *   - Save/submit/getQuestionnaireForCurrentUser: gated on
 *     `assignedStudentClerkId === identity.subject`.
 *   - getSubmittedQuestionnaireForViewer: gated on assigned
 *     student OR matching instructor OR admin/support.
 *
 * Greptile P2 (carryover from PR 2 #5): avoid letting
 * `inspirations` grow unbounded — capped at 4 client-side
 * (`MAX_INSPIRATIONS`) AND server-side (`submitQuestionnaire`
 * throws on > 4).
 */

async function loadDraftOrNull(
  ctx: QueryCtx | MutationCtx,
  onboardingId: Id<"adminOnboardings">
): Promise<Doc<"onboardingQuestionnaireSubmissions"> | null> {
  const rows = await ctx.db
    .query("onboardingQuestionnaireSubmissions")
    .withIndex("by_onboardingId", (q) => q.eq("onboardingId", onboardingId))
    .take(1);
  return rows[0] ?? null;
}

async function ensureAssignedStudent(
  ctx: MutationCtx,
  onboardingId: Id<"adminOnboardings">
): Promise<Doc<"adminOnboardings">> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) {
    throw new Error("UNAUTHORIZED: sign-in required");
  }
  const row = await ctx.db.get("adminOnboardings", onboardingId);
  if (!row) {
    throw new Error("NOT_FOUND: onboarding row missing");
  }
  if (row.assignedStudentClerkId !== identity.subject) {
    // 404-equivalent: throw a stable error code so the page renders
    // notFound() instead of leaking existence (PR 3 plan §5.3).
    throw new Error("NOT_FOUND: not your onboarding");
  }
  if (row.status === "cancelled") {
    throw new Error("TERMINAL: onboarding was cancelled");
  }
  return row;
}

const QUESTIONNAIRE_ANSWERS_VALIDATOR = v.array(
  v.object({
    questionId: v.string(),
    questionText: v.string(),
    answerText: v.string(),
  })
);

const QUESTIONNAIRE_INSPIRATIONS_VALIDATOR = v.array(
  v.object({
    name: v.string(),
  })
);

/**
 * Auto-save a draft. Called by the form on every field change
 * (debounced ~500ms). Upserts the submission row.
 *
 * Validation here is intentionally LAX — we accept partial
 * answers so the student can save mid-thought. The hard gate
 * lives in `submitQuestionnaire`.
 */
export const saveQuestionnaireDraft = mutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
    questionnaireVersion: v.number(),
    answers: QUESTIONNAIRE_ANSWERS_VALIDATOR,
    inspirations: QUESTIONNAIRE_INSPIRATIONS_VALIDATOR,
    // Greptile round-18 P1 #1: monotonic client-side save
    // counter so the server can reject out-of-order saves.
    // Each save (autosave + tab-close flush) increments this
    // and the server stores the latest accepted value;
    // incoming `clientSaveId <= stored` is a no-op so an
    // older autosave in flight can never overwrite a newer
    // tab-close flush.
    clientSaveId: v.number(),
    // Greptile round-27 P1 #14: the `/api/onboarding/.../abandoned`
    // beacon route calls this mutation with `force: true` when
    // the client is closing the tab. A closing tab has the
    // most-recent user activity (otherwise they wouldn't be
    // closing it) but its local clientSaveIdCounter was seeded
    // at mount and may be BELOW whatever another tab saved in
    // the meantime — the server's strict-greater-than guard
    // would otherwise drop the closing tab's latest edits.
    // `force: true` bypasses the ordering check so the
    // closing tab's payload wins. Limited to the abandoned
    // beacon path; never set from the autosave PATCH route.
    force: v.optional(v.boolean()),
    // HUC-93: payload recency gate. The closing tab's beacon
    // captures `Date.now()` when it snapshots the answers+
    // inspirations on `beforeunload` (or component unmount)
    // and forwards it as `payloadCapturedAt`. The force:true
    // gate below rejects snapshots that are OLDER than the
    // server's `existing.updatedAt` — without this, a stale
    // tab that hasn't been editable for minutes could clobber
    // a fresher sibling tab's recent edits. Required when
    // `force === true`; ignored otherwise. Convex validators
    // don't support conditional-required, so the runtime
    // check lives in the handler.
    payloadCapturedAt: v.optional(v.number()),
  },
  returns: v.object({
    submissionId: v.id("onboardingQuestionnaireSubmissions"),
    status: v.union(v.literal("draft"), v.literal("submitted")),
    // Echo the latest stored clientSaveId so the client can
    // confirm its write took effect (and detect out-of-order
    // drops for future telemetry).
    storedClientSaveId: v.number(),
    // Greptile round-25 P2: explicit accept flag so the
    // client doesn't have to infer success from id equality.
    // `accepted === true` means THIS save's payload landed
    // on the server; `accepted === false` means an older
    // (or equal) write already won and this one was a
    // no-op. Returning storedClientSaveId alone is
    // ambiguous: stored === sent can mean "accepted" or
    // "duplicate was a no-op". Treating the equal case as
    // a retry, as round 24 did, doubled successful
    // autosave traffic.
    accepted: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("UNAUTHORIZED: sign-in required");
    const row = await ensureAssignedStudent(ctx, args.onboardingId);

    // Lame array-length cap to keep the document size bounded —
    // Convex's 1MB doc limit plus the `no unbounded lists` rule
    // from `convex/_generated/ai/guidelines.md`. Client-side
    // already caps at MAX_INSPIRATIONS = 4; this is the
    // server-side backstop.
    if (args.inspirations.length > MAX_INSPIRATIONS) {
      throw new Error(
        `Too many inspirations: ${args.inspirations.length} > ${MAX_INSPIRATIONS}`
      );
    }

    const now = Date.now();
    const existing = await loadDraftOrNull(ctx, args.onboardingId);

    if (existing && existing.status === "submitted") {
      // Locked. Return the existing submission; the form should
      // also have switched to read-only mode.
      return {
        submissionId: existing._id,
        status: "submitted" as const,
        storedClientSaveId: existing.lastClientSaveId ?? 0,
        accepted: false,
      };
    }

    // Out-of-order guard: if we already stored a newer (or
    // equal) clientSaveId, drop this write. The chain on the
    // client serialises order-of-FETCH, but the network can
    // reorder request-of-ARRIVAL at the Convex backend, so the
    // server is the only place we can guarantee ordering.
    // Greptile round-27 P1 #14 + round-28 P1 #15: `force: true`
    // (only set by the tab-close beacon route) bypasses the
    // guard so the closing tab's payload lands even when its
    // local counter is below the latest stored value.
    // Greptile round-28 P1 #15: a naive force=true can lower
    // the stored counter and let a delayed non-forced save
    // (with id between the old stored and the forced id)
    // pass the ordering check and overwrite the closing
    // tab's edits. Fix: on force, never lower the stored
    // counter. If clientSaveId < stored, bump stored to
    // stored + 1 (one above the highest known) and write
    // the payload. Subsequent saves with id > newStored
    // still win the race.
    //
    // HUC-93: payload recency gate. Before honouring the
    // force:true bypass, require the client's snapshot
    // timestamp (`payloadCapturedAt`) to be at least as new
    // as the server's `existing.updatedAt`. Without this,
    // the rare two-tab clobber above the guard could still
    // happen: Tab B makes its last edit at T+25min, then
    // Tab A's beacon fires at T+30min with Tab A's 9:00
    // snapshot; force:true would let Tab A's stale payload
    // overwrite Tab B's fresher edits. Reject with
    // accepted:false so the closing tab can show an "unsaved"
    // indicator instead of silent data loss.
    if (existing && args.force === true) {
      if (typeof args.payloadCapturedAt !== "number") {
        // Required for force:true — refuse undocumented writes.
        throw new Error(
          "saveQuestionnaireDraft: `payloadCapturedAt` is required when `force: true` (closing-tab beacon must capture a snapshot timestamp before sending)."
        );
      }
      // Equal or newer is OK (a tab whose user just stopped
      // editing may very well have captured milliseconds
      // before another tab's network write landed).
      if (args.payloadCapturedAt < existing.updatedAt) {
        return {
          submissionId: existing._id,
          status: "draft" as const,
          storedClientSaveId: existing.lastClientSaveId ?? 0,
          accepted: false,
        };
      }
    }
    const stored = existing?.lastClientSaveId ?? 0;
    const forcedOverwrite = existing && args.force === true;
    if (
      existing &&
      args.clientSaveId <= stored &&
      !forcedOverwrite
    ) {
      return {
        submissionId: existing._id,
        status: "draft" as const,
        storedClientSaveId: stored,
        accepted: false,
      };
    }

    if (existing) {
      // Greptile round-28 P1 #15: on forced overwrite, bump
      // stored to max(stored + 1, clientSaveId) so the
      // counter never goes DOWN. The closing tab's payload
      // lands (we wrote it) but the next non-forced save
      // from any tab still has to beat the bumped value.
      const newStored = forcedOverwrite
        ? Math.max(stored + 1, args.clientSaveId)
        : args.clientSaveId;
      await ctx.db.patch(existing._id, {
        questionnaireVersion: args.questionnaireVersion,
        answers: args.answers,
        inspirations: args.inspirations,
        updatedAt: now,
        lastClientSaveId: newStored,
      });
      return {
        submissionId: existing._id,
        status: "draft" as const,
        storedClientSaveId: newStored,
        accepted: true,
      };
    }

    // First save — insert a new row keyed by onboardingId.
    // Reminder-scan P2: seed `reminderCount: 0` so the row
    // immediately participates in the
    // `by_status_reminderCount_updatedAt` index range used by
    // `listStaleDraftsForReminder`. Legacy rows with undefined
    // `reminderCount` are excluded from that index until the
    // one-off backfill in `convex/onboardingQuestionnaire.ts`
    // patches them.
    const submissionId = await ctx.db.insert(
      "onboardingQuestionnaireSubmissions",
      {
        onboardingId: args.onboardingId,
        studentClerkId: row.assignedStudentClerkId!,
        questionnaireVersion: args.questionnaireVersion,
        status: "draft",
        answers: args.answers,
        inspirations: args.inspirations,
        createdAt: now,
        updatedAt: now,
        reminderCount: 0,
        lastClientSaveId: args.clientSaveId,
      }
    );
    return {
      submissionId,
      status: "draft" as const,
      storedClientSaveId: args.clientSaveId,
      accepted: true,
    };
  },
});

/**
 * Submit a completed questionnaire. Hard-validates against the
 * canonical question bank AND the server-counted active work
 * examples, then flips `status` to "submitted". Idempotent —
 * re-submitting an already-submitted row is a no-op.
 *
 * Greptile P1 #3 fix (this PR): the original draft of this
 * mutation trusted the client-supplied `activeWorkExampleCount`
 * and accepted an empty `answers` array. Both are now
 * server-derived: we read the actual active row count from the
 * `onboardingWorkExamples` table and require one non-empty
 * answer entry per `ONBOARDING_REQUIRED_QUESTION_IDS` id.
 */
export const submitQuestionnaire = mutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
    questionnaireVersion: v.number(),
    answers: QUESTIONNAIRE_ANSWERS_VALIDATOR,
    inspirations: QUESTIONNAIRE_INSPIRATIONS_VALIDATOR,
  },
  returns: v.object({
    submissionId: v.id("onboardingQuestionnaireSubmissions"),
    submittedAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("UNAUTHORIZED: sign-in required");
    const row = await ensureAssignedStudent(ctx, args.onboardingId);

    // ---- Canonical question-id coverage check (Greptile P1 #3) ----
    // Require one non-empty answer entry per canonical question id.
    // The validator is intentionally loose (`v.array(v.object({...}))`)
    // so the draft-save path can accept partial / out-of-order
    // answers; the gate lives here, not in the validator.
    const answeredIds = new Set<string>();
    for (const ans of args.answers) {
      if (ans.answerText.trim()) {
        answeredIds.add(ans.questionId);
      }
    }
    const missingIds = ONBOARDING_REQUIRED_QUESTION_IDS.filter(
      (id) => !answeredIds.has(id)
    );
    if (missingIds.length > 0) {
      throw new Error(
        `Missing required answers: ${missingIds.join(", ")}`
      );
    }

    // ---- Inspirations bounds ----
    if (args.inspirations.length < MIN_INSPIRATIONS) {
      throw new Error(
        `Need at least ${MIN_INSPIRATIONS} inspirations (got ${args.inspirations.length})`
      );
    }
    if (args.inspirations.length > MAX_INSPIRATIONS) {
      throw new Error(
        `Too many inspirations: ${args.inspirations.length} > ${MAX_INSPIRATIONS}`
      );
    }
    for (const entry of args.inspirations) {
      if (!entry.name.trim()) {
        throw new Error("Inspiration entry has empty name");
      }
    }

    // ---- Server-counted work-example gate (Greptile P1 #3) ----
    // Don't trust the client arg — read the active row count from
    // `onboardingWorkExamples`. This stops a form from submitting
    // with `activeWorkExampleCount: 4` and zero uploaded bytes.
    const activeWorkExamples = await ctx.db
      .query("onboardingWorkExamples")
      .withIndex("by_onboardingId_active", (q) =>
        q.eq("onboardingId", args.onboardingId).eq("status", "active")
      )
      .collect();
    if (activeWorkExamples.length < MIN_WORK_EXAMPLES_PER_SUBMISSION) {
      throw new Error(
        `Need at least ${MIN_WORK_EXAMPLES_PER_SUBMISSION} active work examples (got ${activeWorkExamples.length})`
      );
    }
    if (activeWorkExamples.length > MAX_WORK_EXAMPLES_PER_ONBOARDING) {
      throw new Error(
        `Too many work examples: ${activeWorkExamples.length} > ${MAX_WORK_EXAMPLES_PER_ONBOARDING}`
      );
    }

    const now = Date.now();
    const existing = await loadDraftOrNull(ctx, args.onboardingId);

    if (existing && existing.status === "submitted") {
      // Idempotent — return the existing submission timestamp
      // so the page can render a confirmation screen.
      return {
        submissionId: existing._id,
        submittedAt: existing.submittedAt ?? existing.updatedAt,
      };
    }

    const submissionId = existing
      ? (await ctx.db.patch(existing._id, {
          questionnaireVersion: args.questionnaireVersion,
          answers: args.answers,
          inspirations: args.inspirations,
          status: "submitted",
          submittedAt: now,
          updatedAt: now,
          // Greptile round-1 P1 #1: do NOT pre-claim the
          // `notifiedInstructorAt` field here. Doing so made
          // the bridge action a no-op on its first run (the
          // action's idempotency check saw the field already
          // set and skipped before emitting the Inngest
          // event, so ordinary submissions never produced an
          // email). The action now sets the field AFTER it
          // successfully posts to Inngest; an idempotent
          // re-fire of the action sees the field then and
          // skips without re-emitting. Resend handles
          // per-recipient dedupe separately via its
          // `idempotencyKey`.
        }), existing._id)
      : await ctx.db.insert("onboardingQuestionnaireSubmissions", {
          onboardingId: args.onboardingId,
          studentClerkId: row.assignedStudentClerkId!,
          questionnaireVersion: args.questionnaireVersion,
          status: "submitted",
          answers: args.answers,
          inspirations: args.inspirations,
          createdAt: now,
          updatedAt: now,
          submittedAt: now,
        });

    // HUC-95: bridge to Inngest so the assigned instructor(s)
    // get a "new mentor intro submitted" email. We schedule the
    // action via the Convex scheduler rather than calling it
    // inline because the action uses `"use node"` to perform
    // outbound HTTP (Inngest's `inn.gs/e/...` event endpoint).
    // `submitQuestionnaire` itself is a transaction; the action
    // runs after the writes commit and reads the post-patch row
    // state.
    //
    // Failure modes:
    //   * If the action's Inngest send fails (network / DNS),
    //     the action `throw`s so the Convex scheduler retries
    //     (default 5 attempts). On a successful retry the
    //     action posts the event and writes
    //     `notifiedInstructorAt`, idempotency-claiming the
    //     row.
    //   * If the Inngest send succeeds but the Inngest
    //     consumer errors, Inngest retries the consumer;
    //     Resend's per-recipient `idempotencyKey` dedupes any
    //     double-send.
    // In-app twin of the instructor email (HUC-95 only sends email). One row
    // per assigned instructor, deduped on submission + instructor so a retry
    // of the scheduler action cannot post twice.
    for (const pair of row.perInstructor) {
      const instructor = await ctx.db.get(pair.instructorId);
      if (!instructor?.userId) continue;
      await createNotification(ctx, {
        userId: instructor.userId,
        kind: "questionnaire_submitted",
        title: `${row.email} submitted their questionnaire`,
        href: `/onboarding/${args.onboardingId}`,
        dedupeKey: `questionnaire:${submissionId}:${instructor.userId}`,
      });
    }

    ctx.scheduler.runAfter(
      0,
      internal.onboardingQuestionnaireActions.notifyInstructorOnSubmission,
      { submissionId }
    );

    // PR 12 PR 4: do NOT call `appendTimelineEntry` here.
    // Reasoning: the timeline event union in
    // `convex/adminOnboarding.ts` does not include a
    // `questionnaire_submitted` variant (widening the union
    // requires regenerating `convex/_generated/`, which only
    // happens on push to main per `.github/workflows/ci.yml`,
    // not on PRs). The questionnaire submission is surfaced to
    // the admin onboarding detail page and the instructor view
    // by reading the
    // `onboardingQuestionnaireSubmissions` table directly
    // (`getSubmittedQuestionnaireForViewer` in this file). If a
    // future PR wants a timeline event, widen the union AND
    // regenerate `_generated/` in the same PR.

    return {
      submissionId,
      submittedAt: now,
    };
  },
});

/**
 * Read-side: hydrate the questionnaire form on mount. Returns
 * `null` if no draft yet exists (fresh form). Returns the
 * stored answers if a draft exists, OR the submitted payload
 * if the student already submitted.
 */
export const getQuestionnaireForCurrentUser = query({
  args: { onboardingId: v.id("adminOnboardings") },
  returns: v.union(
    v.null(),
    v.object({
      submissionId: v.id("onboardingQuestionnaireSubmissions"),
      status: v.union(v.literal("draft"), v.literal("submitted")),
      questionnaireVersion: v.number(),
      answers: QUESTIONNAIRE_ANSWERS_VALIDATOR,
      inspirations: QUESTIONNAIRE_INSPIRATIONS_VALIDATOR,
      submittedAt: v.optional(v.number()),
      updatedAt: v.number(),
      // Greptile round-19 P1: return the stored save counter
      // so the client can seed its monotonic counter on
      // subsequent visits. Without this, a returning student
      // restarts at 0 and the server drops every save (its
      // stored value is still > 0 from the previous visit).
      lastClientSaveId: v.optional(v.number()),
    })
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const row = await ctx.db.get("adminOnboardings", args.onboardingId);
    if (!row) return null;
    if (row.assignedStudentClerkId !== identity.subject) {
      // 404-equivalent (matches PR 3 plan §5.3 — no existence
      // leakage to non-assigned identities).
      return null;
    }
    const submission = await loadDraftOrNull(ctx, args.onboardingId);
    if (!submission) return null;
    return {
      submissionId: submission._id,
      status: submission.status,
      questionnaireVersion: submission.questionnaireVersion,
      answers: submission.answers,
      inspirations: submission.inspirations,
      submittedAt: submission.submittedAt,
      updatedAt: submission.updatedAt,
      lastClientSaveId: submission.lastClientSaveId,
    };
  },
});

/**
 * Read-side: instructor/admin views. Returns the submitted
 * answers + active work-example rows for the given onboarding
 * IF a submitted row exists. Returns `null` when no
 * submission yet (instructor sees "Awaiting student's
 * questionnaire").
 */
export const getSubmittedQuestionnaireForViewer = query({
  args: { onboardingId: v.id("adminOnboardings") },
  returns: v.union(
    v.null(),
    v.object({
      submission: v.object({
        submittedAt: v.number(),
        questionnaireVersion: v.number(),
        answers: QUESTIONNAIRE_ANSWERS_VALIDATOR,
        inspirations: QUESTIONNAIRE_INSPIRATIONS_VALIDATOR,
      }),
      workExamples: v.array(
        v.object({
          _id: v.id("onboardingWorkExamples"),
          b2Key: v.string(),
          contentType: v.string(),
          size: v.number(),
          uploadedAt: v.number(),
        })
      ),
    })
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const row = await ctx.db.get("adminOnboardings", args.onboardingId);
    if (!row) return null;

    // Permission: the assigned student (read-only mirror of
    // their own submission), OR one of the assigned
    // instructors, OR an admin/support. Reuses the same gate
    // shape as `getOnboardingView` so we don't need a separate
    // "is assigned instructor" path.
    const isAssignedStudent =
      row.assignedStudentClerkId === identity.subject;
    let isAssignedInstructor = false;
    if (!isAssignedStudent) {
      for (const p of row.perInstructor) {
        const instructor = await ctx.db.get("instructors", p.instructorId);
        if (instructor?.userId === identity.subject) {
          isAssignedInstructor = true;
          break;
        }
      }
    }
    if (!isAssignedStudent && !isAssignedInstructor) {
      // Greptile round-18 P1 #3: staff rows can have
      // `clerkId !== userId` (split identity). Check BOTH
      // indexes — the status page (`getOnboardingView`) uses
      // `by_userId`, but a split-identity staff may match on
      // `by_clerkId` only and have a different `userId`.
      // Choose the row that has a staff role; if neither does,
      // the caller is a student and we return null. Mirrors
      // `lookupStaffRole`.
      const byClerk = await ctx.db
        .query("users")
        .withIndex("by_clerkId", (q) => q.eq("clerkId", identity.subject))
        .first();
      const byUserId = await ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
        .first();
      const staffRow = [byClerk, byUserId].find(
        (r): r is NonNullable<typeof r> =>
          r != null && (r.role === "admin" || r.role === "support")
      );
      if (!staffRow) {
        return null;
      }
    }

    const submission = await loadDraftOrNull(ctx, args.onboardingId);
    if (!submission || submission.status !== "submitted") {
      return null;
    }

    // Greptile round 1 P1 lesson: instructors with no
    // userId attached must still match. The `perInstructor`
    // entries store instructor IDs; resolve to userIds via
    // the instructors table when needed.
    const examples = await ctx.db
      .query("onboardingWorkExamples")
      .withIndex("by_onboardingId_active", (q) =>
        q.eq("onboardingId", args.onboardingId).eq("status", "active")
      )
      .collect();

    return {
      submission: {
        submittedAt: submission.submittedAt ?? submission.updatedAt,
        questionnaireVersion: submission.questionnaireVersion,
        answers: submission.answers,
        inspirations: submission.inspirations,
      },
      workExamples: examples.map((ex) => ({
        _id: ex._id,
        b2Key: ex.b2Key,
        contentType: ex.contentType,
        size: ex.size,
        uploadedAt: ex.uploadedAt,
      })),
    };
  },
});

/**
 * Greptile P1 follow-up: instructor-facing list of adminOnboardings
 * where this instructor is one of the assigned pair AND the student
 * has submitted the questionnaire. Drives the new "Student
 * questionnaires" section on `/instructor/onboarding` so an
 * instructor has a discoverable deep link to each submitted answer
 * set instead of only seeing the legacy `studentOnboardingSubmissions`
 * rows.
 *
 * Lookup strategy: `adminOnboardings` has no index keyed on
 * `perInstructor[].instructorId`, so we walk the table in pages.
 * Convex queries can only `.paginate()` once per handler, so each
 * call returns ONE page plus a `nextCursor` for the caller to
 * carry forward. The caller (`/instructor/onboarding` page server
 * component) loops with the cursor until `isDone` or the page is
 * empty.
 *
 * For PR 4b scale (~hundreds of onboardings) the first page is
 * almost always enough; a `by_perInstructor` index would be a
 * PR 4c follow-up if the table grows.
 */
const LIST_SCAN_LIMIT = 200;

export const listSubmittedQuestionnairesForInstructor = query({
  args: {
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    rows: v.array(
      v.object({
        onboardingId: v.id("adminOnboardings"),
        studentEmail: v.string(),
        submittedAt: v.number(),
        instructorCount: v.number(),
        reviewedAt: v.union(v.number(), v.null()),
        reviewedByUserId: v.union(v.string(), v.null()),
        // Student timezone is scheduling context the reviewer needs
        // while reading the answers. Returned alongside the row so
        // the inbox can show it without a second query.
        studentTimezone: v.union(v.string(), v.null()),
      })
    ),
    nextCursor: v.union(v.string(), v.null()),
    isDone: v.boolean(),
  }),
  handler: async (ctx, args): Promise<{
    rows: Array<{
      onboardingId: Id<"adminOnboardings">;
      studentEmail: string;
      submittedAt: number;
      instructorCount: number;
      reviewedAt: number | null;
      reviewedByUserId: string | null;
      studentTimezone: string | null;
    }>;
    nextCursor: string | null;
    isDone: boolean;
  }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { rows: [], nextCursor: null, isDone: true };
    }

    // Staff can see every onboarding; an instructor can only see
    // rows where they are one of the assigned instructors.
    const staffRole = await lookupStaffRole(ctx, identity.subject);
    const isStaff = staffRole !== null;

    // Greptile round-15 P1 #2: scan the SUBMISSIONS table newest-
    // first via the new by_status_submittedAt index. The old
    // approach scanned adminOnboardings by id (= insertion
    // order, oldest first); older records filled the ROW_CAP
    // and newer submissions fell off the bottom of the page.
    const page = await ctx.db
      .query("onboardingQuestionnaireSubmissions")
      .withIndex("by_status_submittedAt", (q) => q.eq("status", "submitted"))
      // Greptile round-27 P1 #6: order newest-first. The
      // index's default order is ascending by submittedAt,
      // which means ROW_CAP / SCAN_LIMIT fills with the
      // oldest submissions and newer ones fall off the end
      // of the page once either limit is reached. Ordering
      // desc keeps the recent questionnaires visible to
      // instructors.
      .order("desc")
      .paginate({ numItems: LIST_SCAN_LIMIT, cursor: args.cursor });

    const rows: Array<{
      onboardingId: Id<"adminOnboardings">;
      studentEmail: string;
      submittedAt: number;
      instructorCount: number;
      reviewedAt: number | null;
      reviewedByUserId: string | null;
      studentTimezone: string | null;
    }> = [];

    for (const submission of page.page) {
      const onboarding = await ctx.db.get(submission.onboardingId);
      if (!onboarding) continue;

      if (!isStaff) {
        // Instructor check: walk `perInstructor` and resolve
        // each `instructorId` to its `userId`.
        let matched = false;
        for (const p of onboarding.perInstructor) {
          const inst = await ctx.db.get("instructors", p.instructorId);
          if (inst?.userId && inst.userId === identity.subject) {
            matched = true;
            break;
          }
        }
        if (!matched) continue;
      }

      // Review state is per reviewer: return the caller's own review
      // timestamp so a co-instructor's review never hides the row from
      // this instructor's Unreviewed tab.
      const callerReview = (submission.reviews ?? []).find(
        (review) => review.userId === identity.subject
      );
      rows.push({
        onboardingId: submission.onboardingId,
        studentEmail: onboarding.email,
        submittedAt: submission.submittedAt ?? submission.updatedAt,
        instructorCount: onboarding.perInstructor.length,
        reviewedAt: callerReview?.reviewedAt ?? null,
        reviewedByUserId: callerReview?.userId ?? null,
        studentTimezone: onboarding.studentTimezone ?? null,
      });
    }

    return {
      rows,
      nextCursor: page.continueCursor,
      isDone: page.isDone,
    };
  },
});



/**
 * Marks a submitted questionnaire as reviewed (or clears the review
 * when `reviewed === false`). Powers the "Reviewed" / "Unreviewed"
 * categorization on `/instructor/onboarding`.
 *
 * Authorization mirrors `listSubmittedQuestionnairesForInstructor`:
 * admin/support can review anything, and an instructor can review a
 * submission only when they are one of the onboarding's assigned
 * instructors. Instructors are matched through
 * `instructors.userId === identity.subject` rather than a
 * client-supplied id, so a caller cannot review another instructor's
 * student by guessing an onboarding id.
 */
export const markQuestionnaireSubmissionReviewed = mutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
    reviewed: v.optional(v.boolean()),
  },
  returns: v.object({
    ok: v.boolean(),
    error: v.union(
      v.literal("not_found"),
      v.literal("not_submitted"),
      v.literal("forbidden"),
      v.null()
    ),
  }),
  handler: async (
    ctx,
    args
  ): Promise<{
    ok: boolean;
    error: "not_found" | "not_submitted" | "forbidden" | null;
  }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { ok: false, error: "forbidden" };
    }

    // Authorize BEFORE reading the submission so an unrelated caller
    // cannot distinguish "no submission" from "draft submission" from
    // "submitted submission" by observing the error code.
    const staffRole = await lookupStaffRole(ctx, identity.subject);
    if (staffRole === null) {
      const onboarding = await ctx.db.get(args.onboardingId);
      if (!onboarding) {
        return { ok: false, error: "forbidden" };
      }
      let matched = false;
      for (const assigned of onboarding.perInstructor) {
        const instructor = await ctx.db.get(
          "instructors",
          assigned.instructorId
        );
        if (instructor?.userId && instructor.userId === identity.subject) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        return { ok: false, error: "forbidden" };
      }
    }

    const submission = await ctx.db
      .query("onboardingQuestionnaireSubmissions")
      .withIndex("by_onboardingId", (q) =>
        q.eq("onboardingId", args.onboardingId)
      )
      .first();
    if (!submission) {
      return { ok: false, error: "not_found" };
    }
    if (submission.status !== "submitted") {
      return { ok: false, error: "not_submitted" };
    }

    // Review state is per reviewer. Replace only the caller's entry so
    // a co-instructor keeps their own Unreviewed row until they review
    // it themselves.
    const shouldReview = args.reviewed ?? true;
    const otherReviews = (submission.reviews ?? []).filter(
      (review) => review.userId !== identity.subject
    );
    const reviews = shouldReview
      ? [...otherReviews, { userId: identity.subject, reviewedAt: Date.now() }]
      : otherReviews;
    await ctx.db.patch(submission._id, {
      reviews: reviews.length > 0 ? reviews : undefined,
    });

    return { ok: true, error: null };
  },
});

async function lookupStaffRole(
  ctx: QueryCtx,
  identitySubject: string
): Promise<"admin" | "support" | null> {
  const byClerk = await ctx.db
    .query("users")
    .withIndex("by_clerkId", (q) => q.eq("clerkId", identitySubject))
    .first();
  if (byClerk && (byClerk.role === "admin" || byClerk.role === "support")) {
    return byClerk.role;
  }
  const byUserId = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", identitySubject))
    .first();
  if (byUserId && (byUserId.role === "admin" || byUserId.role === "support")) {
    return byUserId.role;
  }
  return null;
}

/**
 * Stamp `lastSeenAt` on the submission row. Called by the
 * `/api/onboarding/[id]/abandoned` beacon route.
 *
 * Made public (not internal) because the beacon flow requires a
 * browser → Next.js → Convex call path. The auth check is
 * server-side: reads `ctx.auth` and verifies the caller's Clerk
 * subject matches the submission's `studentClerkId`. Does NOT
 * increment `reminderCount` — only the cron does that.
 *
 * Greptile round 1 P2 finding on PR 2: the beacon must not race
 * with the cron. Idempotent on `lastSeenAt` (just patches the
 * timestamp). Returns null silently when unauthorized so the
 * beacon's failure mode is indistinguishable from success on the
 * wire — `beforeunload` requests can be aborted by the browser.
 */
export const recordQuestionnaireSeen = mutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const submission = await loadDraftOrNull(ctx, args.onboardingId);
    if (!submission) return null;
    if (submission.studentClerkId !== identity.subject) return null;
    if (submission.status === "submitted") return null;
    await ctx.db.patch(submission._id, { lastSeenAt: Date.now() });
    return null;
  },
});

/**
 * PR 12 PR 4b — internal helpers for the reminder cron. Bearer-auth
 * via the HTTP actions in `convex/http.ts:httpOnboardingStaleQuestionnaire`
 * etc. The HTTP layer is the auth gate; these functions trust that
 * the caller is the platform cron and run unscoped.
 *
 * Read strategy: scans the `by_status_reminderCount_updatedAt`
 * index for `status === "draft" AND reminderCount <
 * ONBOARDING_REMINDER_MAX_COUNT`. Exhausted drafts (rows whose
 * `reminderCount >= ONBOARDING_REMINDER_MAX_COUNT`) sit past
 * the index range and never re-enter the cron's working set.
 * Rows with `reminderCount === undefined` (legacy, predating
 * the index addition) are excluded from this index entirely —
 * the `backfillReminderCountZeroForLegacyDrafts` internal
 * mutation patches them in one pass. New inserts in
 * `saveQuestionnaireDraft` set `reminderCount: 0` so they
 * participate immediately.
 *
 * The remaining in-JS filters are:
 *   - `latestActivity >= targetCutoff` (PR onboarding-reminder-
 *     cadence) — each candidate uses
 *     `ONBOARDING_REMINDER_OFFSETS_MS[reminderCount]` as its
 *     threshold, so reminder #1 fires after ~24h of inactivity
 *     and reminder #2/#3 require progressively longer gaps.
 *     Re-engagement via autosave (which bumps `updatedAt` +
 *     `lastSeenAt`) resets the timer for the next nudge.
 *   - `lastReminderSentAt < now - ONBOARDING_REMINDER_MIN_GAP_MS`
 *     — wall-clock minimum gap between consecutive reminders.
 *     Necessary because `markReminderSent` does NOT bump
 *     `updatedAt` or `lastSeenAt`, so a previous reminder sent
 *     long after its intended offset would otherwise satisfy
 *     every successive activity threshold on the very next
 *     tick (reminder #N+1 would fire minutes after reminder #N).
 *     Do not remove this guard; without it the per-reminder
 *     offset alone cannot keep the cadence spaced.
 *   - `onboarding.status !== "cancelled"`.
 */

const STALE_BATCH_LIMIT = 50;
// Greptile round-16 P1 #3: page size matches the batch limit
// so the cursor advances past every row the page examined.
// Previously STALE_SCAN_PAGE_SIZE was 200 while
// STALE_BATCH_LIMIT was 50, so the loop collected only the
// first 50 candidates, broke out of the inner loop, but the
// returned cursor still pointed past all 200 rows. Rows
// 51-200 of the page were never visited; the next call
// resumed past them, so they fell into a per-hour blind
// spot and got reminders several hours late.
const STALE_SCAN_PAGE_SIZE = STALE_BATCH_LIMIT;

export const listStaleDraftsForReminder = internalQuery({
  args: {
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    candidates: v.array(
      v.object({
        onboardingId: v.id("adminOnboardings"),
        submissionId: v.id("onboardingQuestionnaireSubmissions"),
        studentEmail: v.string(),
        studentName: v.union(v.string(), v.null()),
        reminderCount: v.number(),
        lastSeenAt: v.union(v.number(), v.null()),
        // PR onboarding-reminder-cadence: forward
        // `lastReminderSentAt` so the Inngest per-row send step
        // can apply the wall-clock min-gap guard against the
        // *server-known* timestamp (the value sent in the scan
        // response) instead of having to re-fetch the row.
        lastReminderSentAt: v.union(v.number(), v.null()),
      })
    ),
    nextCursor: v.union(v.string(), v.null()),
    isDone: v.boolean(),
    pageHadEligible: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();

    // PR onboarding-reminder-cadence: each candidate's per-row
    // offset is keyed off `ONBOARDING_REMINDER_OFFSETS_MS[reminderCount]`,
    // not a single shared stale cutoff. Reminder #1 fires when
    // the row has been quiet for `OFFSETS[0]` (24h), reminder #2
    // fires when the row has been quiet for `OFFSETS[1]` (48h),
    // and so on. Re-engagement via autosave resets the timer for
    // the next nudge.
    //
    // This per-reminder offset is necessary but NOT sufficient
    // on its own. If a previous send was severely delayed
    // (Inngest queue stall, account pause), `markReminderSent`
    // does NOT bump `updatedAt` / `lastSeenAt`. Without a second
    // wall-clock layer, a delayed reminder #1 (e.g. 96h+ late)
    // would leave the row satisfying every successive offset on
    // the very next tick — reminder #2 would fire minutes after
    // #1. The `ONBOARDING_REMINDER_MIN_GAP_MS` check below
    // guards against that. Don't let a future cleanup remove
    // it.

    // Greptile P1 follow-up: each call reads one page. Convex
    // queries can only `.paginate()` once per handler, so the
    // caller (the Inngest cron) loops with `nextCursor` until
    // `isDone` or the candidate batch fills up.
    const candidates: Array<{
      onboardingId: Id<"adminOnboardings">;
      submissionId: Id<"onboardingQuestionnaireSubmissions">;
      studentEmail: string;
      studentName: string | null;
      reminderCount: number;
      lastSeenAt: number | null;
      lastReminderSentAt: number | null;
    }> = [];

    const page = await ctx.db
      .query("onboardingQuestionnaireSubmissions")
      // Reminder-scan P2: exhausted drafts (reminderCount >=
      // MAX) are excluded by the index range, so the cron
      // doesn't re-read them every hour. Legacy rows whose
      // `reminderCount` is undefined are also excluded; the
      // `backfillReminderCountZeroForLegacyDrafts` migration
      // patches them.
      .withIndex("by_status_reminderCount_updatedAt", (q) =>
        q
          .eq("status", "draft")
          .lt("reminderCount", ONBOARDING_REMINDER_MAX_COUNT)
      )
      .paginate({ numItems: STALE_SCAN_PAGE_SIZE, cursor: args.cursor });

    let pageHadEligible = false;

    for (const row of page.page) {
      // `reminderCount` is guaranteed by the index range to be
      // < ONBOARDING_REMINDER_MAX_COUNT, but we still read it
      // off the row to forward to the caller.
      const reminderCount = row.reminderCount ?? 0;
      pageHadEligible = true;

      // Greptile P2 #14: a student who is actively editing the
      // form updates `updatedAt` on every debounced save; only
      // the tab-close beacon updates `lastSeenAt`. Treat the
      // latest of either as the activity signal so an actively
      // edited draft never lands in the reminder queue.
      const latestActivity = Math.max(
        row.updatedAt,
        row.lastSeenAt ?? 0
      );

      // PR onboarding-reminder-cadence: pick the threshold for
      // the *next* reminder number (1-indexed), so a row that
      // has already had reminder #1 sent needs to be quiet for
      // `#2`'s offset (48h), not the same 24h offset that drove
      // #1. `reminderCount = i` ⇒ next = i + 1 ⇒ index `i`.
      const nextReminderNumber = reminderCount + 1;
      // Defensive: belt-and-suspenders against a future change
      // that bumps `ONBOARDING_REMINDER_MAX_COUNT` without
      // extending `ONBOARDING_REMINDER_OFFSETS_MS`. Length
      // should already match (see docstring on the constant).
      const offsetForNext = ONBOARDING_REMINDER_OFFSETS_MS[nextReminderNumber - 1];
      if (offsetForNext === undefined) continue;
      const targetCutoff = now - offsetForNext;
      const isFresh = latestActivity >= targetCutoff;
      if (isFresh) continue;

      // Greptile follow-up (round 1, PR onboarding-reminder-cadence):
      // a wall-clock minimum gap between consecutive reminders for
      // the SAME draft. The activity-based per-reminder offset
      // above is necessary but not sufficient — `markReminderSent`
      // does NOT bump `updatedAt` or `lastSeenAt`, so a delayed
      // reminder (e.g. Inngest queue stall) could satisfy the
      // next-reminder threshold immediately on the following
      // tick. Without this guard a worst-case 96h-delayed #1
      // could be followed by #2 within minutes.
      if (row.lastReminderSentAt !== undefined) {
        const minGapCutoff = now - ONBOARDING_REMINDER_MIN_GAP_MS;
        if (row.lastReminderSentAt > minGapCutoff) continue;
      }

      const onboarding = await ctx.db.get(row.onboardingId);
      if (!onboarding) continue;
      // Greptile P2 #15: a cancelled onboarding leaves its
      // questionnaire as a draft, and the questionnaire
      // mutations reject further writes. Skip those parents.
      if (onboarding.status === "cancelled") continue;

      const student = onboarding.assignedStudentClerkId
        ? await ctx.db
            .query("users")
            .withIndex("by_clerkId", (q) =>
              q.eq("clerkId", onboarding.assignedStudentClerkId!)
            )
            .first()
        : null;

      candidates.push({
        onboardingId: row.onboardingId,
        submissionId: row._id,
        studentEmail: student?.email ?? onboarding.email,
        studentName: student?.firstName
          ? `${student.firstName}${student.lastName ? " " + student.lastName : ""}`
          : null,
        reminderCount,
        lastSeenAt: row.lastSeenAt ?? null,
        lastReminderSentAt: row.lastReminderSentAt ?? null,
      });

      if (candidates.length >= STALE_BATCH_LIMIT) break;
    }

    return {
      candidates,
      nextCursor: page.continueCursor,
      isDone: page.isDone,
      pageHadEligible,
    };
  },
});

/**
 * HUC-107: scan assigned adminOnboardings rows that have no questionnaire
 * submission row at all (the Clerk user.created race). The submission-row
 * scan above never sees these students, so reminders were silently skipped.
 *
 * One page per call (Greptile P2: do not `collect()` the whole table).
 * The HTTP handler carries `nextCursor` and loops until it has filled
 * the batch, so enrollment history growth costs pages, not one giant
 * read that can fail the draft scan too.
 * Rows that have a submission (draft or submitted) are handled by the
 * existing scan, so they are excluded here to avoid double sends.
 */
export const listStaleOnboardingsWithoutSubmission = internalQuery({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.object({
    candidates: v.array(
      v.object({
        onboardingId: v.id("adminOnboardings"),
        studentEmail: v.string(),
        studentName: v.union(v.string(), v.null()),
        reminderCount: v.number(),
        lastReminderSentAt: v.union(v.number(), v.null()),
      })
    ),
    nextCursor: v.union(v.string(), v.null()),
    isDone: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const page = await ctx.db.query("adminOnboardings").paginate({
      numItems: 100,
      cursor: args.cursor ?? null,
    });
    const rows = page.page;
    const out: Array<{
      onboardingId: Id<"adminOnboardings">;
      studentEmail: string;
      studentName: string | null;
      reminderCount: number;
      lastReminderSentAt: number | null;
    }> = [];

    for (const row of rows) {
      if (!row.assignedStudentClerkId) continue;
      if (row.status === "cancelled") continue;

      const reminderCount = row.questionnaireReminderCount ?? 0;
      if (reminderCount >= ONBOARDING_REMINDER_MAX_COUNT) continue;

      const lastReminderSentAt = row.lastQuestionnaireReminderAt ?? null;
      if (
        lastReminderSentAt !== null &&
        lastReminderSentAt > now - ONBOARDING_REMINDER_MIN_GAP_MS
      ) {
        continue;
      }

      const offset = ONBOARDING_REMINDER_OFFSETS_MS[reminderCount];
      if (offset === undefined) continue;
      if (row.createdAt >= now - offset) continue;

      const existing = await ctx.db
        .query("onboardingQuestionnaireSubmissions")
        .withIndex("by_onboardingId", (q) =>
          q.eq("onboardingId", row._id)
        )
        .first();
      if (existing) continue;

      const student = await ctx.db
        .query("users")
        .withIndex("by_clerkId", (q) =>
          q.eq("clerkId", row.assignedStudentClerkId!)
        )
        .first();

      out.push({
        onboardingId: row._id,
        studentEmail: student?.email ?? row.email,
        studentName: student?.firstName
          ? `${student.firstName}${student.lastName ? " " + student.lastName : ""}`
          : null,
        reminderCount,
        lastReminderSentAt,
      });

      if (out.length >= STALE_BATCH_LIMIT) break;
    }

    return {
      candidates: out,
      nextCursor: page.continueCursor,
      isDone: page.isDone,
    };
  },
});

/** HUC-107: race-safe eligibility re-check for an onboarding-only reminder. */
export const getOnboardingReminderEligibility = internalQuery({
  args: { onboardingId: v.id("adminOnboardings") },
  returns: v.union(v.object({ eligible: v.literal(true) }), v.null()),
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.onboardingId);
    if (!row || !row.assignedStudentClerkId) return null;
    if (row.status === "cancelled") return null;
    const existing = await ctx.db
      .query("onboardingQuestionnaireSubmissions")
      .withIndex("by_onboardingId", (q) =>
        q.eq("onboardingId", args.onboardingId)
      )
      .first();
    if (existing) return null;
    return { eligible: true as const };
  },
});

/** HUC-107: persist the onboarding-only reminder counter. */
export const markOnboardingReminderSent = internalMutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
    next: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.onboardingId);
    if (!row) return null;
    const current = row.questionnaireReminderCount ?? 0;
    // Idempotent: never move the counter backwards on a retry.
    if (args.next <= current) return null;
    await ctx.db.patch(args.onboardingId, {
      questionnaireReminderCount: Math.min(
        args.next,
        ONBOARDING_REMINDER_MAX_COUNT
      ),
      lastQuestionnaireReminderAt: Date.now(),
    });
    return null;
  },
});

/**
 * Read-only status read used by the cron's per-row race-safe re-check
 * (see `onboarding-questionnaire-reminders.ts:fetchReadOnlyDraftStatus`).
 * Returns `null` if the submission row is missing, has been
 * submitted since the scan, OR the parent onboarding was cancelled
 * (Greptile P2 #15: cancelled parents keep their draft row but the
 * student can no longer submit — don't send a reminder).
 */
export const getDraftStatusForReminder = internalQuery({
  args: { onboardingId: v.id("adminOnboardings") },
  returns: v.union(
    v.object({
      status: v.literal("draft"),
      latestActivityAt: v.number(),
    }),
    v.literal("submitted"),
    v.null()
  ),
  handler: async (ctx, args) => {
    const sub = await ctx.db
      .query("onboardingQuestionnaireSubmissions")
      .withIndex("by_onboardingId", (q) => q.eq("onboardingId", args.onboardingId))
      .first();
    if (!sub) return null;
    if (sub.status === "submitted") return "submitted";
    const onboarding = await ctx.db.get(args.onboardingId);
    if (!onboarding || onboarding.status === "cancelled") return null;
    // Greptile round-14 P2: also return the latest activity
    // timestamp so the per-row send step can re-check freshness
    // before firing the email. The scan reads at T1; if the
    // student edits between T1 and T2, the send step would
    // still fire without this.
    //
    // PR onboarding-reminder-cadence: the per-row send step
    // re-applies the same per-reminder offset the scan used
    // (rather than a single shared stale cutoff), so the
    // freshness check has to know `latestActivityAt` to compare
    // against `now - ONBOARDING_REMINDER_OFFSETS_MS[reminderCount]`.
    const latestActivityAt = Math.max(sub.updatedAt, sub.lastSeenAt ?? 0);
    return { status: "draft" as const, latestActivityAt };
  },
});

/**
 * HUC-95 — Read the submission row from inside the
 * `notifyInstructorOnSubmission` action so a Convex scheduler
 * replay sees the post-mutation state. Returns `null` if the
 * row is missing (the action handles that as a hard error to
 * be retried). Returns a wide shape with the fields the
 * action actually needs (the action narrows this with an
 * explicit type annotation per the Convex guidelines'.
 * "same-file annotation" guidance.
 */
export const getSubmissionForInstructorNotification = internalQuery({
  args: {
    submissionId: v.id("onboardingQuestionnaireSubmissions"),
  },
  returns: v.union(
    v.null(),
    v.object({
      _id: v.id("onboardingQuestionnaireSubmissions"),
      onboardingId: v.id("adminOnboardings"),
      studentClerkId: v.string(),
      status: v.union(v.literal("draft"), v.literal("submitted")),
      submittedAt: v.union(v.number(), v.null()),
      notifiedInstructorAt: v.union(v.number(), v.null()),
    })
  ),
  handler: async (ctx, args) => {
    const sub = await ctx.db.get(args.submissionId);
    if (!sub) return null;
    return {
      _id: sub._id,
      onboardingId: sub.onboardingId,
      studentClerkId: sub.studentClerkId,
      status: sub.status,
      submittedAt: sub.submittedAt ?? null,
      notifiedInstructorAt: sub.notifiedInstructorAt ?? null,
    };
  },
});

/**
 * HUC-95 — Hydrate the parent onboarding's perInstructor
 * list with `{ instructorId, name, email }` resolved from
 * the `instructors` table. Read by the Convex HTTP endpoint
 * `/onboarding/submission-for-instructor-notification` (an
 * `httpAction` does NOT expose `ctx.db` directly, so the
 * endpoint calls this query via `ctx.runQuery`).
 *
 * Returns `[]` if the parent is missing or has no
 * perInstructor entries, rather than throwing — the
 * Inngest consumer treats an empty recipient list as a
 * benign no-op.
 */
export const getInstructorRecipientsForSubmissionNotification = internalQuery({
  args: {
    submissionId: v.id("onboardingQuestionnaireSubmissions"),
  },
  returns: v.array(
    v.object({
      instructorId: v.id("instructors"),
      name: v.union(v.string(), v.null()),
      email: v.union(v.string(), v.null()),
    })
  ),
  handler: async (ctx, args) => {
    const sub = await ctx.db.get(args.submissionId);
    if (!sub) return [];
    const parent = await ctx.db.get(sub.onboardingId);
    if (!parent) return [];
    const perInstructor = parent.perInstructor ?? [];
    if (perInstructor.length === 0) return [];
    // De-dup by instructorId; an instructor can appear in
    // `perInstructor` multiple times across distinct
    // onboarding segments (e.g. 1:1 + group). The email is
    // per instructor, not per segment.
    const uniqueIds = Array.from(
      new Set(perInstructor.map((p) => p.instructorId))
    );
    const rows = await Promise.all(
      uniqueIds.map((id) => ctx.db.get(id as Id<"instructors">))
    );
    return rows
      .filter(
        (r): r is Doc<"instructors"> & { _id: Id<"instructors"> } =>
          r !== null
      )
      .map((r) => ({
        instructorId: r._id,
        name: r.name ?? null,
        email: r.email ?? null,
      }));
  },
});

/**
 * HUC-95 — Mark a submission as instructor-notified AFTER
 * the bridge action has successfully posted the
 * `questionnaire/submitted` event to Inngest. Idempotent on
 * `notifiedInstructorAt`: a re-fire of the action whose
 * first run already wrote the timestamp returns without
 * overwriting it.
 *
 * Lives in the same module as `submitQuestionnaire` so the
 * patch always runs inside the same Convex txn surface
 * (no cross-module coordination needed); the action calls
 * it via `ctx.runMutation(internal.X.markInstructorNotified, ...)`
 * — actions themselves don't expose `ctx.db`, so this
 * internalMutation is the only correct way to write the
 * field after the Inngest send.
 */
export const markInstructorNotified = internalMutation({
  args: {
    submissionId: v.id("onboardingQuestionnaireSubmissions"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const sub = await ctx.db.get(args.submissionId);
    if (!sub) return null;
    if (sub.notifiedInstructorAt != null) {
      // Already written — a re-fire, not a duplicate.
      return null;
    }
    await ctx.db.patch(args.submissionId, {
      notifiedInstructorAt: Date.now(),
    });
    return null;
  },
});

/**
 * HUC-95 — Resolve the student that submitted a
 * questionnaire by `studentClerkId`. Read by the Convex HTTP
 * endpoint `/onboarding/submission-for-instructor-notification`
 * (Greptile round-1 P1 #5: the email must name the
 * student, not the instructor). Returns `null` if the
 * `studentClerkId` doesn't resolve to a `users` row, in
 * which case the Inngest consumer falls back to the
 * generic "a new student" greeting.
 *
 * No identity check — this query is intentionally
 * internal-only and called from `httpAction`, which is
 * bearer-authenticated by `CONVEX_HTTP_KEY`. The public
 * equivalent `getUsersByClerkIds` requires a Clerk identity
 * (returns [] without one); an internal variant is required
 * so the HTTP endpoint can resolve the student server-side.
 *
 * Index: `users.by_userId` (Clerk user id).
 *
 * The `users` table has firstName + lastName as separate
 * fields (no joined `name`), so we concatenate and fall
 * back to whichever side is present.
 */
export const getStudentForInstructorNotification = internalQuery({
  args: {
    studentClerkId: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      name: v.union(v.string(), v.null()),
      email: v.union(v.string(), v.null()),
    })
  ),
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.studentClerkId))
      .first();
    if (!user) return null;
    const first =
      typeof user.firstName === "string" && user.firstName.length > 0
        ? user.firstName
        : "";
    const last =
      typeof user.lastName === "string" && user.lastName.length > 0
        ? user.lastName
        : "";
    const joined = `${first} ${last}`.trim();
    const name = joined.length > 0 ? joined : null;
    const email =
      typeof user.email === "string" && user.email.length > 0
        ? user.email
        : null;
    return { name, email };
  },
});

/**
 * Patch `lastReminderSentAt` + `reminderCount` after a successful
 * send. Idempotent on `next` (advancing twice with the same `next`
 * is a no-op the second time, so a cron retry that re-sent the same
 * reminder email won't double-count).
 */
export const markReminderSent = internalMutation({
  args: {
    submissionId: v.id("onboardingQuestionnaireSubmissions"),
    next: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const sub = await ctx.db.get(args.submissionId);
    if (!sub) return null;
    if (sub.status === "submitted") return null;
    if ((sub.reminderCount ?? 0) + 1 !== args.next) return null;
    await ctx.db.patch(args.submissionId, {
      lastReminderSentAt: Date.now(),
      reminderCount: args.next,
    });
    return null;
  },
});

/**
 * Reminder-scan P2 — one-off migration that backfills
 * `reminderCount = 0` onto legacy draft rows whose field is
 * `undefined`. New inserts in `saveQuestionnaireDraft` already
 * seed `reminderCount: 0`, so this only matters for rows that
 * predate the index addition. The migration is idempotent
 * (skips rows where `reminderCount` is already set), paginates
 * to stay inside Convex transaction limits, and returns a
 * summary so a human operator can verify completion.
 *
 * Greptile round-1 P1: callers MUST pass the
 * `continueCursor` returned by the previous invocation back
 * in as `args.cursor`; otherwise the second call reads the
 * same first page again and silently stops. Each call caps
 * at 200 patches to stay inside the per-mutation write
 * budget.
 *
 * Run via `npx convex run onboardingQuestionnaire:backfillReminderCountZeroForLegacyDrafts '{ "cursor": null }'`
 * repeatedly until `isDone` is `true`, once per deployment
 * after the new `by_status_reminderCount_updatedAt` index
 * finishes backfilling. Safe to re-run.
 */
export const backfillReminderCountZeroForLegacyDrafts = internalMutation({
  args: {
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({
    scanned: v.number(),
    patched: v.number(),
    isDone: v.boolean(),
    continueCursor: v.string(),
  }),
  handler: async (ctx, args) => {
    // Single page per call. The caller loops with the
    // returned `continueCursor` until `isDone` is true so a
    // large legacy set can be drained in 200-row chunks.
    const page = await ctx.db
      .query("onboardingQuestionnaireSubmissions")
      .withIndex("by_status_updatedAt", (q) => q.eq("status", "draft"))
      .paginate({ numItems: 200, cursor: args.cursor });

    let patched = 0;
    for (const row of page.page) {
      if (row.reminderCount !== undefined) continue;
      await ctx.db.patch(row._id, { reminderCount: 0 });
      patched += 1;
    }

    return {
      scanned: page.page.length,
      patched,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});
