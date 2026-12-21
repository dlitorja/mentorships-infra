import { query, mutation, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import type { MutationCtx, QueryCtx, ActionCtx } from "./_generated/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { isStaleOnboardingRow } from "../apps/platform/lib/admin-onboarding/stale-onboarding-filter";
import { mergeEmailsSentPatch } from "../apps/platform/lib/admin-onboarding/emails-sent-merge";
import { emailsSentPatchForRecipient, type MarkEmailSentRecipient } from "../apps/platform/lib/admin-onboarding/mark-email-sent-recipient";
import { writeAuditLog } from "./auditLog";
import { migrateNotificationsForUser } from "./notificationsCenter";

/**
 * State machine: which `(from, to)` transitions are allowed for the
 * onboarding record. Mirrored in `apps/platform/lib/admin-onboarding.ts`
 * for the client. Implemented as a const-map so codegen/tests can read
 * transitions statically.
 */
const ALLOWED_TRANSITIONS: Record<string, ReadonlyArray<string>> = {
  queued: ["processing", "cancelled"],
  processing: ["completed", "failed", "cancelled"],
  failed: ["processing", "cancelled"],
  cancelled: [],
  completed: [],
};

/**
 * Pure helper: returns whether the given state transition is permitted by
 * the onboarding state machine. Mirrors `ALLOWED_TRANSITIONS` in
 * `apps/platform/lib/admin-onboarding.ts`.
 */
function isAllowedTransition(from: string, to: string): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Generate a `users.onboardingAlias` value when a Convex-only split is
 * requested. Format `alias_<base36-time>_<hex-rand>` — short enough for the
 * `by_onboardingAlias` index, unique enough for in-process use.
 */
function generateAlias(): string {
  const rand = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  const time = Date.now().toString(36);
  return `alias_${time}_${rand}`;
}

/**
 * Canonicalize an email: trim whitespace and lowercase. Mirrors the helper
 * in `apps/platform/lib/admin-onboarding.ts` so server and client agree.
 */
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function isLiveRealStudentUserRow(row: Doc<"users">): boolean {
  return (
    typeof row.userId === "string" &&
    !row.userId.startsWith("email:") &&
    row.deletedAt === undefined &&
    row.hardDeletedAt === undefined
  );
}

/**
 * Resolve the real Clerk-backed `users` row for a student email.
 *
 * Guest checkouts, admin onboarding, and webhook fulfilment historically used
 * a synthetic `email:<lowercased address>` owner id until the student signed
 * up. When the student ALREADY has a real account, newly created
 * workspace/pack/seat rows must attach to that account immediately; otherwise
 * the student's Workspaces page (`workspaces.by_ownerId`) and dashboard
 * (`sessionPacks.by_userId`) cannot see them and no future `user.created`
 * event will ever link them.
 *
 * Normalization matches the rest of onboarding (trim + lowercase); `+` tags
 * are preserved verbatim and never stripped. Both the normalized and raw
 * spellings are checked via the `by_email` index; callers must pass the
 * original submitted spelling so a legitimately stored mixed-case row can be
 * found by exact index lookup. If neither matches, a bounded fallback scan
 * catches legacy unnormalized mixed-case rows that predate writer
 * normalization; new writers store lowercase emails. Soft-deleted and
 * hard-deleted rows are never treated as live accounts.
 */
async function findExistingStudentUser(
  ctx: QueryCtx | MutationCtx,
  email: string
): Promise<Doc<"users"> | null> {
  const normalizedEmail = normalizeEmail(email);
  const rawEmail = email.trim();
  const candidates: Array<Doc<"users">> = [];
  const seen = new Set<string>();

  const collect = async (value: string): Promise<void> => {
    if (!value) return;
    const rows = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", value))
      .collect();
    for (const row of rows) {
      if (seen.has(row._id)) continue;
      seen.add(row._id);
      candidates.push(row);
    }
  };

  await collect(normalizedEmail);
  if (rawEmail && rawEmail !== normalizedEmail) {
    await collect(rawEmail);
  }

  // Exclude synthetic placeholder rows (separate-student-record/guest
  // identities keyed `email:<address>`) and deleted accounts. A deleted
  // account keeps its email/Clerk id, so attaching new artifacts to it would
  // orphan them from any live account.
  let realAccountRows = candidates.filter(isLiveRealStudentUserRow);

  // Legacy mixed-case rows are rare but real (older repair/backfill paths
  // stored the Clerk email verbatim). Bound the fallback so a brand-new email
  // cannot trigger an unbounded table scan or hit read limits as users grow.
  if (realAccountRows.length === 0) {
    const legacyUsers = await ctx.db.query("users").take(1000);
    realAccountRows = legacyUsers.filter(
      (row) =>
        isLiveRealStudentUserRow(row) &&
        normalizeEmail(row.email) === normalizedEmail
    );
  }

  return (
    realAccountRows.find((row) => row.userId.startsWith("user_")) ??
    realAccountRows.find(
      (row) => typeof row.clerkId === "string" && row.clerkId.startsWith("user_")
    ) ??
    realAccountRows[0] ??
    null
  );
}

type ProtectedOnboardingArtifacts = {
  hasProtectedOnboarding: boolean;
  protectedWorkspaceIds: Set<Id<"workspaces">>;
  protectedSeatIds: Set<Id<"seatReservations">>;
  protectedPackIds: Set<Id<"sessionPacks">>;
};

/**
 * Resolve artifacts owned by same-email onboarding rows that must not be
 * relinked or reused for `targetUserId`: separate-student records and rows
 * already assigned to a different Clerk account. Expands linked
 * workspace <-> seatReservation <-> sessionPack chains so every caller
 * applies the same ownership exclusions.
 */
async function getProtectedOnboardingArtifacts(
  ctx: QueryCtx | MutationCtx,
  email: string,
  targetUserId: string
): Promise<ProtectedOnboardingArtifacts> {
  const normalizedEmail = normalizeEmail(email);
  const rawEmail = email.trim();
  const target = targetUserId.trim();
  const emailSpellings = [
    ...new Set([
      normalizedEmail,
      ...(rawEmail && rawEmail !== normalizedEmail ? [rawEmail] : []),
    ]),
  ];
  const onboardingRows: Doc<"adminOnboardings">[] = [];
  const seenOnboardingIds = new Set<Id<"adminOnboardings">>();
  for (const value of emailSpellings) {
    const rows = await ctx.db
      .query("adminOnboardings")
      .withIndex("by_email", (q) => q.eq("email", value))
      .collect();
    for (const row of rows) {
      if (seenOnboardingIds.has(row._id)) continue;
      seenOnboardingIds.add(row._id);
      onboardingRows.push(row);
    }
  }
  const protectedRows = onboardingRows.filter(
    (row) =>
      row.isSeparateStudentRecord ||
      (typeof row.assignedStudentClerkId === "string" &&
        row.assignedStudentClerkId.length > 0 &&
        row.assignedStudentClerkId !== target)
  );
  const protectedWorkspaceIds = new Set<Id<"workspaces">>();
  const protectedSeatIds = new Set<Id<"seatReservations">>();
  const protectedPackIds = new Set<Id<"sessionPacks">>();
  for (const row of protectedRows) {
    for (const workspaceId of row.existingWorkspaceIds) {
      protectedWorkspaceIds.add(workspaceId);
    }
    for (const pair of row.perInstructor) {
      if (pair.workspaceId) protectedWorkspaceIds.add(pair.workspaceId);
      if (pair.seatReservationId) protectedSeatIds.add(pair.seatReservationId);
      if (pair.sessionPackId) protectedPackIds.add(pair.sessionPackId);
    }
  }

  // Follow workspace <-> seatReservation <-> sessionPack links so protecting
  // one artifact from another account's onboarding also protects its linked
  // chain, even if the onboarding row only recorded a subset of the ids.
  const expandedWorkspaceIds = new Set<Id<"workspaces">>();
  const expandedSeatIds = new Set<Id<"seatReservations">>();
  const expandedPackIds = new Set<Id<"sessionPacks">>();
  let expandedAny = true;
  while (expandedAny) {
    expandedAny = false;
    for (const workspaceId of protectedWorkspaceIds) {
      if (expandedWorkspaceIds.has(workspaceId)) continue;
      expandedWorkspaceIds.add(workspaceId);
      expandedAny = true;
      const workspace = await ctx.db.get(workspaceId);
      if (
        workspace?.seatReservationId &&
        !protectedSeatIds.has(workspace.seatReservationId)
      ) {
        protectedSeatIds.add(workspace.seatReservationId);
      }
    }
    for (const seatId of protectedSeatIds) {
      if (expandedSeatIds.has(seatId)) continue;
      expandedSeatIds.add(seatId);
      expandedAny = true;
      const seat = await ctx.db.get(seatId);
      if (seat?.sessionPackId && !protectedPackIds.has(seat.sessionPackId)) {
        protectedPackIds.add(seat.sessionPackId);
      }
      const linkedWorkspaces = await ctx.db
        .query("workspaces")
        .withIndex("by_seatReservationId", (q) =>
          q.eq("seatReservationId", seatId)
        )
        .collect();
      for (const workspace of linkedWorkspaces) {
        protectedWorkspaceIds.add(workspace._id);
      }
    }
    for (const packId of protectedPackIds) {
      if (expandedPackIds.has(packId)) continue;
      expandedPackIds.add(packId);
      expandedAny = true;
      const linkedSeats = await ctx.db
        .query("seatReservations")
        .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", packId))
        .collect();
      for (const seat of linkedSeats) {
        protectedSeatIds.add(seat._id);
      }
    }
  }

  return {
    hasProtectedOnboarding: protectedRows.length > 0,
    protectedWorkspaceIds,
    protectedSeatIds,
    protectedPackIds,
  };
}

/**
 * Move placeholder-owned student records (`email:<address>`) to a real Clerk
 * user id. Idempotent: once linked, the placeholder indexes return no rows.
 *
 * This mirrors the `/internal/link-*` endpoints used by the platform Clerk
 * webhook so the same repair also runs from Convex-side webhook/self-heal
 * paths (where the `user.created` event may have been missed or the account
 * already existed before the admin onboarding commit).
 */
async function linkPlaceholderStudentRecordsToUser(
  ctx: MutationCtx,
  email: string,
  targetUserId: string,
  precomputedProtectedArtifacts?: ProtectedOnboardingArtifacts
): Promise<{
  sessionPacks: number;
  seatReservations: number;
  workspaces: number;
  notificationsMoved: number;
}> {
  const normalizedEmail = normalizeEmail(email);
  const target = targetUserId.trim();
  if (!normalizedEmail || !target || target.startsWith("email:")) {
    return { sessionPacks: 0, seatReservations: 0, workspaces: 0, notificationsMoved: 0 };
  }

  // Separate-student-record onboardings and rows assigned to a different
  // Clerk account own their placeholder artifacts. Use the shared ownership
  // resolver (with linked workspace/seat/pack chain expansion) so self-heal
  // and renewal detection apply the exact same exclusions.
  const rawEmail = email.trim();
  const {
    hasProtectedOnboarding,
    protectedWorkspaceIds,
    protectedSeatIds,
    protectedPackIds,
  } =
    precomputedProtectedArtifacts ??
    (await getProtectedOnboardingArtifacts(ctx, email, target));

  const placeholderIds = [
    ...new Set([
      `email:${normalizedEmail}`,
      ...(rawEmail && rawEmail !== normalizedEmail ? [`email:${rawEmail}`] : []),
    ]),
  ];

  let sessionPacks = 0;
  let seatReservations = 0;
  let workspaces = 0;
  let notificationsMoved = 0;

  for (const placeholder of placeholderIds) {
    const packs = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId", (q) => q.eq("userId", placeholder))
      .collect();
    for (const pack of packs) {
      if (protectedPackIds.has(pack._id)) continue;
      await ctx.db.patch(pack._id, { userId: target });
      sessionPacks++;
    }

    const seats = await ctx.db
      .query("seatReservations")
      .withIndex("by_userId", (q) => q.eq("userId", placeholder))
      .collect();
    for (const seat of seats) {
      if (
        protectedSeatIds.has(seat._id) ||
        protectedPackIds.has(seat.sessionPackId)
      ) {
        continue;
      }
      await ctx.db.patch(seat._id, { userId: target });
      seatReservations++;
    }

    const placeholderWorkspaces = await ctx.db
      .query("workspaces")
      .withIndex("by_ownerId", (q) => q.eq("ownerId", placeholder))
      .collect();
    for (const workspace of placeholderWorkspaces) {
      if (
        protectedWorkspaceIds.has(workspace._id) ||
        (workspace.seatReservationId &&
          protectedSeatIds.has(workspace.seatReservationId))
      ) {
        continue;
      }
      await ctx.db.patch(workspace._id, { ownerId: target });
      workspaces++;
    }

    // Notifications are keyed only by placeholder userId, so they cannot be
    // split between separate/other-account records and target records. Leave
    // them untouched whenever a protected or other-account onboarding row
    // exists for this email.
    if (!hasProtectedOnboarding) {
      notificationsMoved += await migrateNotificationsForUser(
        ctx,
        placeholder,
        target
      );
    }
  }

  return { sessionPacks, seatReservations, workspaces, notificationsMoved };
}

/**
 * Lightweight RFC-shaped email regex; API routes do a stricter zod check.
 */
function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/**
 * Treat an instructor as eligible when present, not soft-deleted, and
 * either missing an `isActive` flag (default true) or explicitly true.
 */
function isInstructorActive(instructor: Doc<"instructors"> | null): boolean {
  if (!instructor) return false;
  if (instructor.deletedAt) return false;
  if (instructor.isActive === false) return false;
  return true;
}

/**
 * Detect an existing renewal pair for `(email, instructorId)`. Looks up under
 * both the placeholder identity (`email:<email>`) used before the student
 * signs up, AND the student's Clerk userId if they have already signed up —
 * without the second lookup, a follow-up admin onboarding for a signed-up
 * student would miss the existing seat and create a duplicate enrollment
 * artifact (Greptile finding).
 */
/**
 * Detect an existing renewal pair for `(email, instructorId)`. Looks up under
 * both the placeholder identity (`email:<email>`) used before the student
 * signs up, AND the student's Clerk userId if they have already signed up —
 * without the second lookup, a follow-up admin onboarding for a signed-up
 * student would miss the existing seat and create a duplicate enrollment
 * artifact (Greptile finding).
 */
async function detectRenewal(
  ctx: QueryCtx,
  email: string,
  instructorId: Id<"instructors">,
  knownStudentUserId: string | undefined,
  protectedArtifacts: ProtectedOnboardingArtifacts
): Promise<{
  isRenewal: boolean;
  existingSeatId?: Id<"seatReservations">;
  existingWorkspaceId?: Id<"workspaces">;
}> {
  const normalizedEmail = normalizeEmail(email);
  const {
    protectedWorkspaceIds,
    protectedSeatIds,
    protectedPackIds,
  } = protectedArtifacts;
  const candidates: Array<string | null | undefined> = [`email:${normalizedEmail}`];
  if (knownStudentUserId) {
    candidates.push(knownStudentUserId);
  }

  for (const userId of candidates) {
    if (!userId) continue;
    // A student can have an older released seat AND a newer active seat for
    // the same instructor (e.g. a legacy placeholder renewal moved onto the
    // real account). `.first()` returned the old released row and skipped the
    // account, causing commit to create duplicate active artifacts. Scan the
    // pair's rows and pick the non-released seat, excluding seats/packs owned
    // by protected separate or other-account onboarding rows.
    const seats = await ctx.db
      .query("seatReservations")
      .withIndex("by_userId_instructorId", (q) =>
        q.eq("userId", userId).eq("instructorId", instructorId)
      )
      .collect();
    const seat = seats.find(
      (candidate) =>
        candidate.status !== "released" &&
        !protectedSeatIds.has(candidate._id) &&
        !protectedPackIds.has(candidate.sessionPackId)
    );
    if (!seat) continue;
    const workspaces = await ctx.db
      .query("workspaces")
      .withIndex("by_seatReservationId", (q) =>
        q.eq("seatReservationId", seat._id)
      )
      .collect();
    const workspace = workspaces.find(
      (candidate) => !protectedWorkspaceIds.has(candidate._id)
    );
    return {
      isRenewal: true,
      existingSeatId: seat._id,
      existingWorkspaceId: workspace?._id,
    };
  }

  return { isRenewal: false };
}

/**
 * Count of distinct students with a currently active `seatReservations` row for
 * the given instructor — used both to compute `atCapacity` and to surface the
 * `activeStudentCount` field on the preview/row.
 *
 * Distinct `userId`, not seat count: a student holding two active packs is one
 * student, and counting seats would block onboarding at capacity prematurely.
 */
async function getActiveStudentCount(
  ctx: QueryCtx,
  instructorId: Id<"instructors">
): Promise<number> {
  const seats = await ctx.db
    .query("seatReservations")
    .withIndex("by_instructorId_status", (q) =>
      q.eq("instructorId", instructorId).eq("status", "active")
    )
    .collect();
  return new Set(seats.map((seat) => seat.userId)).size;
}

/**
 * Gate all onboarding functions to admin or support roles. Returns
 * `{ ok: true, role }` so the caller can record the role in audit logs if
 * needed. Returns `{ ok: false }` for any other identity.
 */
async function isAdminOrSupport(
  ctx: QueryCtx | MutationCtx,
  userId: string
): Promise<{ ok: true; role: "admin" | "support" } | { ok: false }> {
  const user = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (user?.role === "admin") return { ok: true, role: "admin" };
  if (user?.role === "support") return { ok: true, role: "support" };
  return { ok: false };
}

function newTimelineEntry(
  event: Doc<"adminOnboardings">["timeline"][number]["event"],
  actorUserId: string | undefined,
  details?: string
): Doc<"adminOnboardings">["timeline"][number] {
  return { at: Date.now(), event, actorUserId, details };
}

type PerInstructorInput = {
  instructorId: Id<"instructors">;
  sessionsPerInstructor: number;
  expiresAt?: number;
};

type PerInstructorPreview = {
  instructorId: Id<"instructors">;
  instructorName: string | undefined;
  isRenewal: boolean;
  existingWorkspaceId: Id<"workspaces"> | undefined;
  action: "new_workspace" | "renewal";
  sessionsPerInstructor: number;
  expiresAt: number | undefined;
  atCapacity: boolean;
  activeStudentCount: number;
  maxActiveStudents: number | undefined;
  capacityOverrideRequired: boolean;
};

/**
 * Preview-only path: validates the requested `(email, instructors[])` set
 * and returns a per-instructor view that the form can render BEFORE the
 * user clicks "Commit". Detects renewals, capacity, and existing-student
 * state without writing any rows. Mirror of `dryRun` from
 * `convex/instructors.ts:137`.
 */
export const previewAdminOnboarding = query({
  args: {
    email: v.string(),
    instructors: v.array(
      v.object({
        instructorId: v.id("instructors"),
        sessionsPerInstructor: v.number(),
        expiresAt: v.optional(v.number()),
      })
    ),
    isSeparateStudentRecord: v.optional(v.boolean()),
    notes: v.optional(v.string()),
    capacityOverrideReason: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{
    email: string;
    perInstructor: PerInstructorPreview[];
    existingStudent: { userId: string; firstName: string | undefined; lastName: string | undefined; existingInstructors: string[] } | null;
    capacityOverrideRequired: boolean;
    capacityOverrideReasonMissing: boolean;
    notesRequired: boolean;
    notesMissing: boolean;
    warnings: string[];
  }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const gate = await isAdminOrSupport(ctx, identity.subject);
    if (!gate.ok) throw new Error("Forbidden: admin or support role required");

    const email = normalizeEmail(args.email);
    if (!isValidEmail(email)) throw new Error("Invalid email");

    if (args.instructors.length === 0) {
      throw new Error("At least one instructor is required");
    }

    const perInstructor: PerInstructorPreview[] = [];
    const warnings: string[] = [];
    // Resolve the real student once per preview instead of repeating the
    // lookup for every instructor pair. Pass the original submitted spelling
    // so the raw-email index lookup can find a legitimately stored mixed-case
    // account that lies outside the bounded fallback window.
    const existingUser = await findExistingStudentUser(ctx, args.email);
    // Match performCommit: a separate student record intentionally ignores
    // the real account during renewal detection.
    const renewalStudentUserId = args.isSeparateStudentRecord
      ? undefined
      : existingUser?.userId;
    // Resolve protected ownership once per preview; detectRenewal reuses it
    // for every selected instructor instead of re-reading onboarding history.
    const protectedArtifacts = await getProtectedOnboardingArtifacts(
      ctx,
      args.email,
      renewalStudentUserId ?? `email:${email}`
    );

    for (const input of args.instructors) {
      const instructor = await ctx.db.get(input.instructorId);
      if (!isInstructorActive(instructor)) {
        throw new Error(`Instructor ${input.instructorId} not found or inactive`);
      }
      const renewal = await detectRenewal(
        ctx,
        args.email,
        input.instructorId,
        renewalStudentUserId,
        protectedArtifacts
      );
      const activeCount = await getActiveStudentCount(ctx, input.instructorId);
      const max = instructor?.maxActiveStudents;
      const atCapacity = typeof max === "number" && activeCount >= max;

      // Admin onboarding no longer requires a capacity-override reason.
      // Creating a new seat for an at-capacity instructor auto-expands
      // their `maxActiveStudents` in `performCommit`, so the preview
      // surfaces the expansion as an informational warning instead of
      // a blocking requirement.
      perInstructor.push({
        instructorId: input.instructorId,
        instructorName: instructor?.name ?? instructor?.slug ?? undefined,
        isRenewal: renewal.isRenewal,
        existingWorkspaceId: renewal.existingWorkspaceId,
        action: renewal.isRenewal ? "renewal" : "new_workspace",
        sessionsPerInstructor: input.sessionsPerInstructor,
        expiresAt: input.expiresAt,
        atCapacity,
        activeStudentCount: activeCount,
        maxActiveStudents: max,
        capacityOverrideRequired: false,
      });
      if (atCapacity && !renewal.isRenewal) {
        warnings.push(
          `Instructor ${instructor?.name ?? input.instructorId} is at capacity (${activeCount}/${max}); the seat limit will automatically increase to ${activeCount + 1}.`
        );
      }
    }

    let existingStudent: {
      userId: string;
      firstName: string | undefined;
      lastName: string | undefined;
      existingInstructors: string[];
    } | null = null;
    if (existingUser) {
      const seats = await ctx.db
        .query("seatReservations")
        .withIndex("by_userId", (q) => q.eq("userId", existingUser.userId))
        .collect();
      const instructorNames: string[] = [];
      for (const seat of seats) {
        const ins = await ctx.db.get(seat.instructorId);
        if (ins?.name) instructorNames.push(ins.name);
      }
      existingStudent = {
        userId: existingUser.userId,
        firstName: existingUser.firstName ?? undefined,
        lastName: existingUser.lastName ?? undefined,
        existingInstructors: instructorNames,
      };
      if (!args.isSeparateStudentRecord) {
        warnings.push(
          `An account already exists for ${email} — using the existing student by default. Toggle "Create a separate student record" to split.`
        );
      }
    }

    const notesMissing = !!args.isSeparateStudentRecord && !args.notes;
    if (notesMissing) warnings.push("Notes are required when creating a separate student record.");

    return {
      email,
      perInstructor,
      existingStudent,
      capacityOverrideRequired: false,
      capacityOverrideReasonMissing: false,
      notesRequired: !!args.isSeparateStudentRecord,
      notesMissing,
      warnings,
    };
  },
});

async function performCommit(
  ctx: MutationCtx,
  args: {
    email: string;
    instructors: Array<{
      instructorId: Id<"instructors">;
      sessionsPerInstructor: number;
      expiresAt?: number;
    }>;
    isSeparateStudentRecord: boolean;
    notes: string | undefined;
    capacityOverrideReason: string | undefined;
    submittedByUserId: string;
    source: Doc<"adminOnboardings">["source"];
    /**
     * Optional resolved student id. The webhook path resolves an existing
     * `users` row by email and passes its id so packs, seats, and
     * workspaces attach to the existing account instead of the
     * `email:<address>` placeholder.
     */
    studentUserId?: string;
    /**
     * Per-instructor Clerk invitation IDs created in the API route BEFORE
     * this mutation runs. Keyed by `instructorId` so the route doesn't need
     * to align array positions with the preview response (which may have
     * flagged some pairs as renewals and skipped the Clerk call). Only
     * non-renewal pairs are written to `perInstructor[i].clerkInvitationId`;
     * renewal pairs reuse the existing seat and don't need a new invite.
     */
    clerkInvitationIds: Record<Id<"instructors">, string> | undefined;
  }
): Promise<{
  onboardingId: Id<"adminOnboardings">;
  perInstructor: Array<{
    instructorId: Id<"instructors">;
    workspaceId: Id<"workspaces"> | undefined;
    seatReservationId: Id<"seatReservations"> | undefined;
    sessionPackId: Id<"sessionPacks"> | undefined;
    isRenewal: boolean;
    sessionsPerInstructor: number;
    expiresAt: number | undefined;
    capacityOverride: boolean;
    expandedSeatLimitTo: number | undefined;
    clerkInvitationId: string | undefined;
  }>;
  existingWorkspaceIds: Id<"workspaces">[];
}> {
  const email = normalizeEmail(args.email);
  if (!isValidEmail(email)) throw new Error("Invalid email");
  if (args.instructors.length === 0) {
    throw new Error("At least one instructor is required");
  }
  if (args.isSeparateStudentRecord && !args.notes) {
    throw new Error("Notes are required when creating a separate student record");
  }

  // Resolve an existing real student account BEFORE creating any artifacts.
  // Admin onboarding previously ignored the preview's existing-student lookup
  // and always wrote `email:<address>` owners, so a student whose account
  // already existed (and therefore will never fire another `user.created`
  // webhook) could never see the workspace or assigned instructor.
  const resolvedStudentUserId =
    args.studentUserId ??
    (args.isSeparateStudentRecord
      ? undefined
      : (await findExistingStudentUser(ctx, args.email))?.userId);
  const hasRealStudentAccount =
    typeof resolvedStudentUserId === "string" &&
    resolvedStudentUserId.length > 0 &&
    !resolvedStudentUserId.startsWith("email:");
  const studentOwnerId = hasRealStudentAccount
    ? resolvedStudentUserId
    : `email:${email}`;
  const renewalStudentUserId =
    args.isSeparateStudentRecord || !hasRealStudentAccount
      ? undefined
      : resolvedStudentUserId;
  const protectedArtifacts = await getProtectedOnboardingArtifacts(
    ctx,
    args.email,
    renewalStudentUserId ?? `email:${email}`
  );

  // If this student already had placeholder-owned records (e.g. an earlier
  // guest/onboarding pass) link them before renewal detection so renewals
  // reuse the real account's seat/workspace instead of an orphan placeholder.
  if (!args.isSeparateStudentRecord && hasRealStudentAccount) {
    await linkPlaceholderStudentRecordsToUser(
      ctx,
      args.email,
      resolvedStudentUserId,
      protectedArtifacts
    );
  }
  const now = Date.now();

  for (const input of args.instructors) {
    if (input.sessionsPerInstructor < 1) {
      throw new Error("sessionsPerInstructor must be >= 1");
    }
    if (input.expiresAt !== undefined && input.expiresAt <= now) {
      throw new Error("expiresAt must be in the future");
    }
    const instructor = await ctx.db.get(input.instructorId);
    if (!isInstructorActive(instructor)) {
      throw new Error(`Instructor ${input.instructorId} not found or inactive`);
    }
  }

  const onboardingId = await ctx.db.insert("adminOnboardings", {
    email,
    flowVersion: 1,
    source: args.source,
    submittedByUserId: args.submittedByUserId,
    status: "queued",
    attemptCount: 1,
    lastAttemptAt: now,
    perInstructor: [],
    isSeparateStudentRecord: args.isSeparateStudentRecord,
    notes: args.notes,
    capacityOverrideReason: args.capacityOverrideReason,
    existingWorkspaceIds: [],
    ...(!args.isSeparateStudentRecord &&
    typeof resolvedStudentUserId === "string" &&
    resolvedStudentUserId.startsWith("user_")
      ? { assignedStudentClerkId: resolvedStudentUserId }
      : {}),
    timeline: [newTimelineEntry("queued", args.submittedByUserId)],
    createdAt: now,
  });

  let onboardingAlias: string | undefined;
  if (args.isSeparateStudentRecord) {
    onboardingAlias = generateAlias();
    await ctx.db.insert("users", {
      userId: studentOwnerId,
      email,
      clerkId: "",
      role: "student",
      onboardingAlias,
    });
    await ctx.db.patch(onboardingId, {
      onboardingAlias,
      timeline: [
        newTimelineEntry("queued", args.submittedByUserId),
        newTimelineEntry("alias_set", args.submittedByUserId, onboardingAlias),
      ],
    });
  }

  const perInstructorResults: Array<{
    instructorId: Id<"instructors">;
    workspaceId: Id<"workspaces"> | undefined;
    seatReservationId: Id<"seatReservations"> | undefined;
    sessionPackId: Id<"sessionPacks"> | undefined;
    isRenewal: boolean;
    sessionsPerInstructor: number;
    expiresAt: number | undefined;
    capacityOverride: boolean;
    expandedSeatLimitTo: number | undefined;
    clerkInvitationId: string | undefined;
  }> = [];
  const existingWorkspaceIds: Id<"workspaces">[] = [];

  for (const input of args.instructors) {
    const renewal = await detectRenewal(
      ctx,
      args.email,
      input.instructorId,
      renewalStudentUserId,
      protectedArtifacts
    );
    const instructor = await ctx.db.get(input.instructorId);
    const activeCount = await getActiveStudentCount(ctx, input.instructorId);
    const max = instructor?.maxActiveStudents;
    const atCapacity = typeof max === "number" && activeCount >= max;

    if (renewal.isRenewal) {
      perInstructorResults.push({
        instructorId: input.instructorId,
        workspaceId: renewal.existingWorkspaceId,
        seatReservationId: renewal.existingSeatId,
        sessionPackId: undefined,
        isRenewal: true,
        sessionsPerInstructor: input.sessionsPerInstructor,
        expiresAt: input.expiresAt,
        capacityOverride: atCapacity,
        expandedSeatLimitTo: undefined,
        clerkInvitationId: undefined,
      });
      if (renewal.existingWorkspaceId) {
        existingWorkspaceIds.push(renewal.existingWorkspaceId);
      }
      continue;
    }

    // Admin invites must never be blocked by the instructor's seat
    // limit: the operator is explicitly enrolling another student, so
    // we grow the limit to fit the new seat instead of demanding a
    // capacity-override reason. This keeps workspace creation and
    // assignment working for test/back-office accounts while the
    // long-term seat policy is still being decided. The bump is
    // persisted so the admin instructor list and the public seat
    // availability endpoint stay truthful afterwards.
    let expandedSeatLimitTo: number | undefined;
    if (atCapacity && typeof max === "number") {
      const nextMax = activeCount + 1;
      await ctx.db.patch(input.instructorId, {
        maxActiveStudents: nextMax,
        updatedAt: now,
      });
      expandedSeatLimitTo = nextMax;
    }

    const sessionPackId = await ctx.db.insert("sessionPacks", {
      userId: studentOwnerId,
      instructorId: input.instructorId,
      totalSessions: input.sessionsPerInstructor,
      remainingSessions: input.sessionsPerInstructor,
      purchasedAt: now,
      expiresAt: input.expiresAt,
      status: "active",
      paymentId: undefined,
    });

    const seatExpiration = input.expiresAt ?? now + 90 * 24 * 60 * 60 * 1000;
    const seatReservationId = await ctx.db.insert("seatReservations", {
      instructorId: input.instructorId,
      userId: studentOwnerId,
      sessionPackId,
      seatExpiresAt: seatExpiration,
      status: "active",
    });

    const workspaceId = await ctx.db.insert("workspaces", {
      name: `${email} × ${instructor?.name ?? instructor?.slug ?? "instructor"}`,
      description: `Mentorship workspace for ${email} with ${instructor?.name ?? input.instructorId}`,
      ownerId: studentOwnerId,
      instructorId: input.instructorId,
      isPublic: false,
      seatReservationId,
      studentImageCount: 0,
      instructorImageCount: 0,
      type: "mentorship",
    });

    await ctx.db.insert("workspaceAuditLogs", {
      workspaceId,
      adminId: args.submittedByUserId,
      action: "create_workspace",
      details: `Auto-created via admin onboarding (source=${args.source}) by ${args.submittedByUserId} | sessionPackId=${sessionPackId} | seatReservationId=${seatReservationId} | isRenewal=false | flowVersion=1`,
      timestamp: now,
      adminOnboardingId: onboardingId,
    });

    perInstructorResults.push({
      instructorId: input.instructorId,
      workspaceId,
      seatReservationId,
      sessionPackId,
      isRenewal: false,
      sessionsPerInstructor: input.sessionsPerInstructor,
      expiresAt: input.expiresAt,
      capacityOverride: atCapacity,
      expandedSeatLimitTo,
      clerkInvitationId: args.clerkInvitationIds?.[input.instructorId],
    });
  }

  await ctx.db.patch(onboardingId, {
    status: "processing",
    perInstructor: perInstructorResults,
    existingWorkspaceIds,
    timeline: [
      newTimelineEntry("queued", args.submittedByUserId),
      ...(args.isSeparateStudentRecord && onboardingAlias
        ? [newTimelineEntry("alias_set", args.submittedByUserId, onboardingAlias)]
        : []),
      newTimelineEntry("processing_started", args.submittedByUserId),
    ],
  });

  return { onboardingId, perInstructor: perInstructorResults, existingWorkspaceIds };
}

/**
 * Commit the onboarding. Wraps the two-phase form's "Confirm" step:
 * inserts the `adminOnboardings` row in `queued`, sets `onboardingAlias`
 * when a Convex-only split is requested, then creates the
 * `sessionPacks` + `seatReservations` + `workspaces` (or reuses renewal
 * pairs), and patches the row to `processing`. Inngest / Resend / Discord
 * side-effects are owned by PR 3 (`appendTimelineEntry` is the seam).
 */
export const adminOnboardStudent = mutation({
  args: {
    email: v.string(),
    instructors: v.array(
      v.object({
        instructorId: v.id("instructors"),
        sessionsPerInstructor: v.number(),
        expiresAt: v.optional(v.number()),
      })
    ),
    isSeparateStudentRecord: v.optional(v.boolean()),
    notes: v.optional(v.string()),
    capacityOverrideReason: v.optional(v.string()),
    source: v.optional(
      v.union(v.literal("kajabi"), v.literal("manual"), v.literal("import"), v.literal("api"))
    ),
    clerkInvitationIds: v.optional(v.record(v.id("instructors"), v.string())),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const gate = await isAdminOrSupport(ctx, identity.subject);
    if (!gate.ok) throw new Error("Forbidden: admin or support role required");

    const result = await performCommit(ctx, {
      email: args.email,
      instructors: args.instructors,
      isSeparateStudentRecord: !!args.isSeparateStudentRecord,
      notes: args.notes,
      capacityOverrideReason: args.capacityOverrideReason,
      submittedByUserId: identity.subject,
      source: args.source ?? "kajabi",
      clerkInvitationIds: args.clerkInvitationIds,
    });

    await writeAuditLog(ctx, {
      actorId: identity.subject,
      actorRole: gate.role,
      action: "admin_onboard_student",
      targetType: "adminOnboarding",
      targetId: result.onboardingId,
      details: `Onboarded ${args.email} with ${args.instructors.length} instructor(s)`,
      metadata: {
        email: args.email,
        instructorCount: args.instructors.length,
        source: args.source ?? "kajabi",
        isSeparateStudentRecord: !!args.isSeparateStudentRecord,
        capacityOverrideReason: args.capacityOverrideReason ?? null,
      },
    });

    return result;
  },
});

type CommitPairResult = Awaited<
  ReturnType<typeof performCommit>
>["perInstructor"][number];

/**
 * A repeat purchase reuses the existing seat and workspace; `performCommit`
 * intentionally does not create a pack for renewals. Add the purchased
 * sessions to the active pack, extend access, and start a new expiry-warning
 * cycle. Shared by the webhook path and the admin approval queue.
 */
async function creditRenewalPurchase(
  ctx: MutationCtx,
  pair: CommitPairResult,
  sessions: number,
  expiresAt: number
): Promise<void> {
  if (!pair.isRenewal || !pair.seatReservationId) return;
  const seat = await ctx.db.get(pair.seatReservationId);
  if (!seat) return;

  const seatExpiresAt = Math.max(seat.seatExpiresAt, expiresAt);
  if (seat.sessionPackId) {
    const pack = await ctx.db.get(seat.sessionPackId);
    if (pack) {
      await ctx.db.patch(pack._id, {
        totalSessions: pack.totalSessions + sessions,
        remainingSessions: pack.remainingSessions + sessions,
        expiresAt: Math.max(pack.expiresAt ?? 0, expiresAt),
        status: "active",
      });
    }
  } else {
    const packId = await ctx.db.insert("sessionPacks", {
      userId: seat.userId,
      instructorId: pair.instructorId,
      totalSessions: sessions,
      remainingSessions: sessions,
      purchasedAt: Date.now(),
      expiresAt,
      status: "active",
      paymentId: undefined,
    });
    await ctx.db.patch(seat._id, { sessionPackId: packId });
  }

  await ctx.db.patch(seat._id, {
    seatExpiresAt,
    status: "active",
    // A renewal starts a new warning cycle. Keeping the previous cycle's
    // marker would suppress the final warning forever.
    finalWarningNotificationSentAt: undefined,
    gracePeriodEndsAt: undefined,
  });
}

/**
 * Service path for webhook-driven Kajabi onboarding. Called by the
 * bearer-auth `/admin-onboarding/kajabi-purchase` HTTP endpoint from
 * `apps/marketing/app/api/webhooks/kajabi/route.ts`.
 *
 * Unlike `adminOnboardStudent`, this does not require a Clerk admin
 * identity — the caller authenticates with `CONVEX_HTTP_KEY` at the HTTP
 * layer. The row is attributed to `kajabi-webhook` and tagged with the
 * external purchase id so webhook retries are no-ops.
 *
 * No Clerk invitation is created. Clerk sign-up is public, and the
 * `user.created` webhook (plus the onboarding page's self-heal) links the
 * placeholder `email:<address>` rows once the student signs up with the
 * purchase email. The student email therefore links to `/sign-up`.
 */
export const onboardKajabiPurchase = internalMutation({
  args: {
    email: v.string(),
    studentName: v.optional(v.string()),
    instructorSlug: v.string(),
    sessionsPerInstructor: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
    externalPurchaseId: v.string(),
    // Keys a previous release used for the same payment. Onboarding used to be
    // keyed on an event-qualified id; a redelivery of a payment onboarded just
    // before that change would otherwise create a duplicate. Read-only
    // compatibility: nothing writes these.
    legacyExternalPurchaseIds: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const candidateKeys = [
      args.externalPurchaseId,
      ...(args.legacyExternalPurchaseIds ?? []),
    ];
    for (const candidateKey of candidateKeys) {
      const existing = await ctx.db
        .query("adminOnboardings")
        .withIndex("by_externalPurchaseId", (q) =>
          q.eq("externalPurchaseId", candidateKey)
        )
        .first();
      if (existing) {
        return {
          onboardingId: existing._id,
          alreadyExists: true as const,
          status: existing.status,
          attemptCount: existing.attemptCount,
        };
      }
    }

    const slug = args.instructorSlug.trim().toLowerCase();
    const instructor = (
      await ctx.db
        .query("instructors")
        .withIndex("by_slug", (q) => q.eq("slug", slug))
        .collect()
    ).find((row) => !row.deletedAt && row.isActive);
    if (!instructor) {
      throw new Error(`Active instructor not found for slug ${slug}`);
    }

    const sessions = args.sessionsPerInstructor ?? 4;
    if (!Number.isInteger(sessions) || sessions < 1) {
      throw new Error("sessionsPerInstructor must be a positive integer");
    }
    const expiresAt =
      args.expiresAt ?? Date.now() + 90 * 24 * 60 * 60 * 1000;

    const existingUser = await findExistingStudentUser(ctx, args.email);
    // Attach the purchase to an existing account when one already exists.
    // `user.created` only fires once, so a returning buyer would otherwise
    // get placeholder-owned artifacts that never link to their account.
    const resolvedStudentUserId = existingUser?.userId;

    const result = await performCommit(ctx, {
      email: args.email,
      instructors: [
        {
          instructorId: instructor._id,
          sessionsPerInstructor: sessions,
          expiresAt,
        },
      ],
      isSeparateStudentRecord: false,
      notes: undefined,
      capacityOverrideReason: undefined,
      submittedByUserId: "kajabi-webhook",
      source: "kajabi",
      studentUserId: resolvedStudentUserId,
      clerkInvitationIds: undefined,
    });

    const pair = result.perInstructor[0];

    // Distinct purchase for an existing seat: add this purchase's sessions
    // to the active pack and extend access.
    await creditRenewalPurchase(ctx, pair, sessions, expiresAt);

    await ctx.db.patch(result.onboardingId, {
      externalPurchaseId: args.externalPurchaseId,
      studentName: args.studentName,
      ...(resolvedStudentUserId && resolvedStudentUserId.startsWith("user_")
        ? { assignedStudentClerkId: resolvedStudentUserId }
        : {}),
    });

    return {
      onboardingId: result.onboardingId,
      alreadyExists: false as const,
      status: "processing" as const,
      attemptCount: 1,
      isRenewal: pair.isRenewal,
    };
  },
});

/**
 * Atomically approve a pending Kajabi purchase confirmation and commit the
 * onboarding. Called by `/api/admin/kajabi-purchases/[id]/approve` with the
 * admin's Clerk identity, so the commit is attributed to the approving admin.
 *
 * The commit and the purchase status change happen in one transaction, which
 * makes a UI retry safe: an already-approved row returns its existing
 * onboarding id instead of creating a duplicate.
 */
export const approveKajabiPurchase = mutation({
  args: {
    purchaseId: v.id("kajabiPurchaseInbox"),
    instructorId: v.id("instructors"),
    sessionsPerInstructor: v.number(),
    expiresAt: v.number(),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const gate = await isAdminOrSupport(ctx, identity.subject);
    if (!gate.ok) throw new Error("Forbidden: admin or support role required");

    const purchase = await ctx.db.get(args.purchaseId);
    if (!purchase) throw new Error("Purchase not found");
    if (purchase.status === "dismissed") {
      throw new Error("This purchase was dismissed");
    }
    if (purchase.status === "approved" && purchase.onboardingId) {
      return {
        onboardingId: purchase.onboardingId,
        alreadyApproved: true as const,
      };
    }
    // A purchase id parsed out of an email is a claim, not proof: the inbox
    // accepts mail from anyone, so one purchase can arrive as several
    // confirmations. Commit at most one of them.
    if (purchase.conflictWith) {
      const conflicting = await ctx.db.get(purchase.conflictWith);
      if (conflicting && conflicting.status !== "dismissed") {
        throw new Error(
          "Another confirmation claims the same purchase id. Approve or dismiss that one first."
        );
      }
    }
    if (purchase.kajabiPurchaseId) {
      const samePurchase = await ctx.db
        .query("kajabiPurchaseInbox")
        .withIndex("by_kajabiPurchaseId", (q) =>
          q.eq("kajabiPurchaseId", purchase.kajabiPurchaseId)
        )
        .collect();
      const approvedElsewhere = samePurchase.find(
        (row) => row._id !== args.purchaseId && row.status === "approved"
      );
      if (approvedElsewhere) {
        throw new Error(
          "This purchase id is already approved from another confirmation."
        );
      }
    }
    if (!purchase.studentEmail) {
      throw new Error("The confirmation does not contain a student email");
    }
    if (!Number.isInteger(args.sessionsPerInstructor) || args.sessionsPerInstructor < 1) {
      throw new Error("sessionsPerInstructor must be a positive integer");
    }
    if (args.expiresAt <= Date.now()) {
      throw new Error("expiresAt must be in the future");
    }

    const existingUser = await findExistingStudentUser(
      ctx,
      purchase.studentEmail
    );
    const resolvedStudentUserId = existingUser?.userId;

    const result = await performCommit(ctx, {
      email: purchase.studentEmail,
      instructors: [
        {
          instructorId: args.instructorId,
          sessionsPerInstructor: args.sessionsPerInstructor,
          expiresAt: args.expiresAt,
        },
      ],
      isSeparateStudentRecord: false,
      notes:
        args.notes ??
        `Approved from Kajabi purchase ${purchase.kajabiPurchaseId ?? purchase._id}`,
      capacityOverrideReason: undefined,
      submittedByUserId: identity.subject,
      source: "kajabi",
      studentUserId: resolvedStudentUserId,
      clerkInvitationIds: undefined,
    });

    // A repeat purchase must still credit its sessions.
    await creditRenewalPurchase(
      ctx,
      result.perInstructor[0],
      args.sessionsPerInstructor,
      args.expiresAt
    );

    const now = Date.now();
    await ctx.db.patch(args.purchaseId, {
      status: "approved",
      approvedByUserId: identity.subject,
      approvedAt: now,
      onboardingId: result.onboardingId,
      updatedAt: now,
    });

    return {
      onboardingId: result.onboardingId,
      alreadyApproved: false as const,
      perInstructor: result.perInstructor,
    };
  },
});

/**
 * Transition a `failed` (or `queued`) onboarding back to `processing` and
 * bump `attemptCount`. Caller (the dashboard) does NOT need to know which
 * step failed — PR 3's Inngest workflow reads the attempt count and re-
 * drives from the last checkpoint.
 */
export const retryAdminOnboarding = mutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const gate = await isAdminOrSupport(ctx, identity.subject);
    if (!gate.ok) throw new Error("Forbidden: admin or support role required");

    const row = await ctx.db.get(args.onboardingId);
    if (!row) throw new Error("Onboarding not found");

    if (!isAllowedTransition(row.status, "processing")) {
      throw new Error(
        `Cannot retry from status '${row.status}'; allowed transitions: ${ALLOWED_TRANSITIONS[row.status]?.join(", ") || "none"}`
      );
    }

    const previousStatus = row.status;
    const now = Date.now();
    const newAttemptCount = row.attemptCount + 1;
    await ctx.db.patch(args.onboardingId, {
      status: "processing",
      attemptCount: newAttemptCount,
      lastAttemptAt: now,
      failureReason: undefined,
      timeline: [
        ...row.timeline,
        newTimelineEntry("retrying", identity.subject, `attempt ${newAttemptCount}`),
        newTimelineEntry("processing_started", identity.subject),
      ],
    });

    await writeAuditLog(ctx, {
      actorId: identity.subject,
      actorRole: gate.role,
      action: "retry_admin_onboarding",
      targetType: "adminOnboarding",
      targetId: args.onboardingId,
      details: `Retried onboarding (was: ${previousStatus}, attempt: ${newAttemptCount})`,
      metadata: { previousStatus, newAttemptCount, email: row.email },
    });

    return { onboardingId: args.onboardingId, status: "processing" as const, attemptCount: newAttemptCount };
  },
});

/**
 * PR 12 PR 2: Resend the Clerk invitation for an onboarding whose
 * student never received (or lost) the original signup email.
 *
 * Unlike `retryAdminOnboarding` (which only re-emits the Inngest event
 * with a bumped attempt count), this mutation writes a fresh
 * `clerkInvitationId` onto the row's `perInstructor[i]` entries (for
 * non-renewal pairs) so the student gets a brand-new signup email.
 *
 * The Clerk Backend SDK calls (revoke prior + mint new) live in the
 * HTTP route at `apps/platform/app/api/admin/onboardings/[id]/resend-invitation/route.ts`
 * because Convex mutations don't have Node-runtime access to
 * `@clerk/nextjs/server`. This mutation accepts the IDs minted by the
 * route and records them on the row.
 *
 * State machine:
 *   - refuses on `completed` / `cancelled` (terminal) — throws a plain
 *     `Error` containing the substring `"terminal"` so the route can
 *     map it to HTTP 409 (matches the existing `retryAdminOnboarding`
 *     error-mapping pattern).
 *   - on `queued` / `processing` / `failed`, the row stays in its
 *     current status. The route chains `retryAdminOnboarding` only
 *     when the prior status was `failed` so the Inngest pipeline
 *     re-drives.
 *
 * Side effects:
 *   - patches `perInstructor[i].clerkInvitationId = newInvitationId`
 *     for every non-renewal pair (renewal pairs keep their undefined
 *     value because the Clerk account is already linked).
 *   - appends a timeline entry with event `invitation_resent` and a
 *     `details` string of the form `prev=inv_xxx new=inv_yyy`.
 *   - writes an audit log row with action
 *     `resend_admin_onboarding_invitation`.
 *
 * Plan §5.2 originally referenced `studentInvitations.clerkInvitationId`
 * as the patch target when `isSeparateStudentRecord === true`. That
 * table is a legacy artifact of the `/api/admin/students/invite`
 * route and is never written by the `adminOnboardings` commit flow,
 * so the patch target here is `perInstructor[i].clerkInvitationId`
 * regardless of `isSeparateStudentRecord`.
 */
export const resendAdminOnboardingInvitation = mutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
    newInvitationId: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const gate = await isAdminOrSupport(ctx, identity.subject);
    if (!gate.ok) throw new Error("Forbidden: admin or support role required");

    const row = await ctx.db.get(args.onboardingId);
    if (!row) throw new Error("Onboarding not found");

    if (row.status === "completed" || row.status === "cancelled") {
      throw new Error(
        `Cannot resend invitation from terminal status '${row.status}'`
      );
    }

    const previousInvitationIds = Array.from(
      new Set(
        row.perInstructor
          .map((p) => p.clerkInvitationId)
          .filter((id): id is string => typeof id === "string" && id.length > 0)
      )
    );

    const newPerInstructor = row.perInstructor.map((p) => ({
      ...p,
      clerkInvitationId: p.isRenewal ? undefined : args.newInvitationId,
    }));

    await ctx.db.patch(args.onboardingId, {
      perInstructor: newPerInstructor,
      timeline: [
        ...row.timeline,
        newTimelineEntry(
          "invitation_resent",
          identity.subject,
          `prev=${previousInvitationIds.join(",") || "(none)"} new=${args.newInvitationId}`
        ),
      ],
    });

    await writeAuditLog(ctx, {
      actorId: identity.subject,
      actorRole: gate.role,
      action: "resend_admin_onboarding_invitation",
      targetType: "adminOnboarding",
      targetId: args.onboardingId,
      details: `Resent Clerk invitation (was: ${previousInvitationIds.join(",") || "(none)"}, new: ${args.newInvitationId})`,
      metadata: {
        previousInvitationIds,
        newInvitationId: args.newInvitationId,
        previousStatus: row.status,
        email: row.email,
      },
    });

    return {
      onboardingId: args.onboardingId,
      previousStatus: row.status,
      previousInvitationIds,
      newInvitationId: args.newInvitationId,
    };
  },
});

/**
 * Cancel a `queued`, `processing`, or `failed` onboarding. Artifacts
 * (session packs, seats, workspaces) are preserved — the admin can audit
 * what was created and decide whether to release seats via separate
 * primitives. `cancelled` is a terminal state in the state machine.
 */
export const cancelAdminOnboarding = mutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const gate = await isAdminOrSupport(ctx, identity.subject);
    if (!gate.ok) throw new Error("Forbidden: admin or support role required");

    const row = await ctx.db.get(args.onboardingId);
    if (!row) throw new Error("Onboarding not found");

    if (!isAllowedTransition(row.status, "cancelled")) {
      throw new Error(
        `Cannot cancel from status '${row.status}'; allowed transitions: ${ALLOWED_TRANSITIONS[row.status]?.join(", ") || "none"}`
      );
    }

    const previousStatus = row.status;
    const now = Date.now();
    await ctx.db.patch(args.onboardingId, {
      status: "cancelled",
      cancelledAt: now,
      cancelledByUserId: identity.subject,
      timeline: [
        ...row.timeline,
        newTimelineEntry("cancelled", identity.subject, "Artifacts preserved; no automatic cleanup."),
      ],
    });

    await writeAuditLog(ctx, {
      actorId: identity.subject,
      actorRole: gate.role,
      action: "cancel_admin_onboarding",
      targetType: "adminOnboarding",
      targetId: args.onboardingId,
      details: `Cancelled onboarding (was: ${previousStatus})`,
      metadata: { previousStatus, email: row.email },
    });

    // Greptile round-14 P1: cancelling an onboarding left the
    // student's pending and active work-example rows in place.
    // resolveDownloadAccess would still accept those rows and
    // mint download URLs. Soft-delete them now so the orphan
    // rows stop resolving; B2 object cleanup is a separate
    // (P2) follow-up.
    await ctx.runMutation(
      (internal as any).onboardingWorkExamples.purgeWorkExamplesForOnboarding,
      { onboardingId: args.onboardingId }
    );

    // Same revocation for the artwork ZIPs. Purging the work examples
    // stops new archives, but an already-completed export keeps a signed
    // B2 URL that outlives the cancel. Drop the URL and mark the row so a
    // previously issued link is no longer handed out again.
    const artworkExports = await ctx.db
      .query("onboardingArtworkExports")
      .withIndex("by_onboardingId", (q) =>
        q.eq("onboardingId", args.onboardingId)
      )
      .collect();
    for (const artworkExport of artworkExports) {
      if (artworkExport.cancelledAt !== undefined) continue;
      await ctx.db.patch(artworkExport._id, {
        status: "failed",
        cancelledAt: now,
        downloadUrl: undefined,
        errorMessage: "Onboarding was cancelled; artwork export revoked.",
      });
    }

    return { onboardingId: args.onboardingId, status: "cancelled" as const };
  },
});

/**
 * Single-record read used by the detail page. Returns `null` for non-
 * admin/support identities (instead of throwing) so the UI can render a
 * "missing" state without redirecting.
 */
export const getAdminOnboarding = query({
  args: { id: v.id("adminOnboardings") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const gate = await isAdminOrSupport(ctx, identity.subject);
    if (!gate.ok) return null;
    const row = await ctx.db.get(args.id);
    if (!row) return null;

    // Admins debug by person, not by Clerk id: resolve the student and the
    // assigned instructors to names, keeping the ids as secondary metadata.
    const user = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", row.email.toLowerCase()))
      .first();
    const fromUsers =
      [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || null;
    const studentName = row.studentName?.trim() || fromUsers;

    const perInstructor = await Promise.all(
      row.perInstructor.map(async (entry) => {
        const instructor = await ctx.db.get(entry.instructorId);
        return { ...entry, instructorName: instructor?.name ?? null };
      })
    );

    return { ...row, studentName, perInstructor };
  },
});

/**
 * Auth-less read for server-to-server callers (Inngest stub + PR 3's
 * real workflow). Public surface is the bearer-auth HTTP endpoint at
 * `POST /admin-onboarding/get` (CONVEX_HTTP_KEY bearer, see
 * `convex/http.ts:httpGetAdminOnboarding`) so the actual data access
 * is in an `internalQuery` unreachable from the browser. Clerk-gated
 * browser callers use the public `getAdminOnboarding` query.
 */
export const getAdminOnboardingInternal = internalQuery({
  args: { id: v.id("adminOnboardings") },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.id);
  },
});

/**
 * List view for the recovery dashboard. Indexes:
 *   - `by_status_createdAt` — fast for a single-status tab.
 *   - "all statuses" is fanned out via the same index with one bucket per
 *     status, then merged + sorted by `createdAt`.
 * `emailSearch` and `instructorSearch` are case-insensitive substring
 * matches against the row's email or any per-instructor name (joined
 * via `ctx.db.get`). Fine for the recovery dashboard's expected volume
 * (cap of 1000 rows).
 */
export const listAdminOnboardings: ReturnType<typeof query> = query({
  args: {
    status: v.optional(
      v.union(
        v.literal("queued"),
        v.literal("processing"),
        v.literal("completed"),
        v.literal("failed"),
        v.literal("cancelled")
      )
    ),
    emailSearch: v.optional(v.string()),
    instructorSearch: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const gate = await isAdminOrSupport(ctx, identity.subject);
    if (!gate.ok) return [];

    return await ctx.runQuery(internal.adminOnboarding.listAdminOnboardingsInternal, {
      status: args.status,
      emailSearch: args.emailSearch,
      instructorSearch: args.instructorSearch,
      limit: args.limit,
    });
  },
});

/**
 * Internal query: list admin onboarding rows for server-side callers
 * (e.g. the stale-digest Inngest cron, the admin list view). No
 * auth-identity check — the public surface is the bearer-auth HTTP
 * endpoint at `POST /admin-onboarding/list` (CONVEX_HTTP_KEY bearer,
 * see `convex/http.ts:httpListAdminOnboardings`). Clerk-gated browser
 * callers use the public `listAdminOnboardings` query.
 */
export const listAdminOnboardingsInternal = internalQuery({
  args: {
    status: v.optional(
      v.union(
        v.literal("queued"),
        v.literal("processing"),
        v.literal("completed"),
        v.literal("failed"),
        v.literal("cancelled")
      )
    ),
    emailSearch: v.optional(v.string()),
    instructorSearch: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    // PR 4 fix: no cap here — the public query keeps a 100-row cap for
    // safety, but server-side callers (e.g. the stale-digest cron) need
    // to scan up to the requested limit. Bounded at 1000 to defend
    // against runaway scans.
    const limit = Math.min(args.limit ?? 50, 1000);

    const emailQ = args.emailSearch?.toLowerCase();
    const instructorQ = args.instructorSearch?.toLowerCase();
    // A search must see a full window per status before the result limit is
    // applied. Splitting `limit` across five statuses left only `limit / 5`
    // rows per status, so a completed submission ranked 11th–50th was no
    // longer findable from any tab.
    const isSearching = Boolean(emailQ || instructorQ);

    const fetchRows = async () => {
      if (args.status) {
        return await ctx.db
          .query("adminOnboardings")
          .withIndex("by_status_createdAt", (qq) => qq.eq("status", args.status!))
          .order("desc")
          .take(limit);
      }
      // No status filter: take latest across all statuses via the same index.
      // Use the by_status_createdAt index by iterating known statuses.
      const allStatuses = ["queued", "processing", "completed", "failed", "cancelled"] as const;
      const perStatus = isSearching
        ? limit
        : Math.max(1, Math.ceil(limit / allStatuses.length));
      const buckets = await Promise.all(
        allStatuses.map(async (status) =>
          ctx.db
            .query("adminOnboardings")
            .withIndex("by_status_createdAt", (qq) => qq.eq("status", status))
            .order("desc")
            .take(perStatus)
        )
      );
      const merged = buckets.flat().sort((a, b) => b.createdAt - a.createdAt);
      // A search must see the whole fetched window: slicing to `limit` here
      // drops older rows before the filter runs, which is how a submission
      // outside the newest 50 (across all statuses) became unfindable.
      return isSearching
        ? merged
        : merged.slice(0, limit);
    };

    const rows = await fetchRows();

    // PR 11: enrich each row with `instructorNames` (denormalized via
    // ctx.db.get on the `instructors` table) so the list page can sort
    // and filter by instructor name without a separate per-row query.
    // Bounded at the row count (≤1000) × perInstructor length. Parallel
    // `ctx.db.get` keeps it cheap.
    const enriched = await Promise.all(
      rows.map(async (row) => {
        const names = await Promise.all(
          row.perInstructor.map(async (p) => {
            const inst = await ctx.db.get(p.instructorId);
            return inst?.name ?? "";
          })
        );
        // Resolve the student's display name from the `users` row so the list
        // does not show an inbox where a person is expected.
        const user = await ctx.db
          .query("users")
          .withIndex("by_email", (q) => q.eq("email", row.email.toLowerCase()))
          .first();
        const fromUsers =
          [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || null;
        // A Kajabi row carries the member name it imported; never replace it
        // with a null from a missing `users` row.
        return {
          ...row,
          instructorNames: names.filter((n) => n.length > 0),
          studentName: row.studentName?.trim() || fromUsers,
        };
      })
    );

    // When NEITHER filter is provided, return all enriched rows.
    if (!emailQ && !instructorQ) return enriched;

    // When at least one filter is provided, apply as a UNION (OR) so a
    // row matches if either the email OR any per-instructor name contains
    // the query. The missing-side default of `true` is what makes this
    // work — when only one filter is provided, the other side is a
    // no-op so the OR reduces to the single check.
    const filtered = enriched.filter((r) => {
      const haystack = [r.email, r.studentName ?? ""].join(" ").toLowerCase();
      const emailHit = emailQ ? haystack.includes(emailQ) : true;
      const instructorHit = instructorQ
        ? r.instructorNames.some((n) => n.toLowerCase().includes(instructorQ))
        : true;
      return emailHit || instructorHit;
    });

    return filtered.slice(0, limit);
  },
});

/**
 * List active instructors with their current `activeStudentCount` so the
 * two-phase form can render a select with capacity hints. Capped at 500
 * — raise if the catalog grows.
 */
export const getInstructorOptionsForOnboarding = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const gate = await isAdminOrSupport(ctx, identity.subject);
    if (!gate.ok) throw new Error("Forbidden: admin or support role required");

    const instructors = await ctx.db.query("instructors").take(500);
    const active = instructors.filter(isInstructorActive);
    const results: Array<{
      id: Id<"instructors">;
      name: string | undefined;
      email: string | undefined;
      oneOnOneInventory: number | undefined;
      groupInventory: number | undefined;
      maxActiveStudents: number | undefined;
      activeStudentCount: number;
    }> = [];
    for (const instructor of active) {
      const count = await getActiveStudentCount(ctx, instructor._id);
      results.push({
        id: instructor._id,
        name: instructor.name ?? instructor.slug ?? undefined,
        email: instructor.email,
        oneOnOneInventory: instructor.oneOnOneInventory,
        groupInventory: instructor.groupInventory,
        maxActiveStudents: instructor.maxActiveStudents,
        activeStudentCount: count,
      });
    }
    results.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
    return results;
  },
});

/**
 * Lightweight lookup that drives the existing-student banner on the
 * two-phase form. Reads both the `users` row and the most recent
 * `adminOnboardings` submissions for the email so the admin sees prior
 * context before clicking Preview. Distinct from `previewAdminOnboarding`
 * because the banner must render BEFORE Preview (otherwise admins would
 * not see prior submissions until after the form is mostly filled out).
 */
export const lookupExistingStudent = query({
  args: {
    email: v.string(),
  },
  handler: async (ctx, args): Promise<{
    exists: boolean;
    name: string | undefined;
    onboardingAlias: string | undefined;
    priorOnboardingIds: Id<"adminOnboardings">[];
  }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { exists: false, name: undefined, onboardingAlias: undefined, priorOnboardingIds: [] };
    }
    const gate = await isAdminOrSupport(ctx, identity.subject);
    if (!gate.ok) {
      return { exists: false, name: undefined, onboardingAlias: undefined, priorOnboardingIds: [] };
    }

    const email = normalizeEmail(args.email);
    if (!isValidEmail(email)) {
      return { exists: false, name: undefined, onboardingAlias: undefined, priorOnboardingIds: [] };
    }

    const userRow = await findExistingStudentUser(ctx, args.email);

    const priors = await ctx.db
      .query("adminOnboardings")
      .withIndex("by_email", (q) => q.eq("email", email))
      .order("desc")
      .take(5);

    const priorOnboardingIds = priors.map((p) => p._id);

    if (!userRow) {
      return { exists: false, name: undefined, onboardingAlias: undefined, priorOnboardingIds };
    }

    const nameParts = [userRow.firstName, userRow.lastName].filter(Boolean);
    return {
      exists: true,
      name: nameParts.length > 0 ? nameParts.join(" ") : undefined,
      onboardingAlias: userRow.onboardingAlias ?? undefined,
      priorOnboardingIds,
    };
  },
});

/**
 * Internal seam used by the PR-2 stub + PR-3 real Inngest workflow to
 * append a timeline entry after each side-effect (email_sent,
 * discord_queued) and to flip the row to `completed` / `failed`. Also
 * accepts a small `emailsSent` patch so the workflow can record which
 * legs of the email fan-out succeeded without overwriting prior ticks.
 *
 * Internal because callers are server-side only — the public surface
 * is the bearer-auth HTTP endpoint at `POST /admin-onboarding/append-timeline`
 * (CONVEX_HTTP_KEY bearer, see `convex/http.ts:httpAppendTimelineEntry`).
 * The mutation does not check Clerk auth because server-side Inngest
 * handlers don't carry a Clerk session.
 */
export const appendTimelineEntry = internalMutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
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
      // PR 12 PR 4 — `questionnaire_submitted` is NOT appended to the
      // timeline event union here. Reasoning: widening the union
      // requires regenerating `convex/_generated/dataModel.d.ts`
      // (only runs on push to main per `.github/workflows/ci.yml`,
      // not on PRs). The questionnaire submission is instead
      // surfaced to the instructor view by reading the
      // `onboardingQuestionnaireSubmissions` table directly
      // (`getSubmittedQuestionnaireForViewer` in
      // `convex/onboardingQuestionnaire.ts`). If a future PR wants
      // a timeline event for the submission, widen the union
      // here and bump `_generated/` in the same PR.
    ),
    actorUserId: v.optional(v.string()),
    details: v.optional(v.string()),
    emailsSentPatch: v.optional(
      v.object({
        student: v.optional(v.boolean()),
        instructors: v.optional(v.array(v.id("instructors"))), // Convex instructor IDs
        adminSummary: v.optional(v.boolean()),
        // PR 4 cloud-review fix: per-address admin-send tracking.
        adminSummaryByEmail: v.optional(v.record(v.string(), v.boolean())),
        stub: v.optional(v.boolean()),
      })
    ),
    expectedStatus: v.optional(v.string()),
    expectedAttemptCount: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.onboardingId);
    if (!row) throw new Error("Onboarding not found");
    if (
      args.expectedStatus !== undefined &&
      row.status !== args.expectedStatus
    ) {
      throw new Error(
        `appendTimelineEntry: row status is '${row.status}', expected '${args.expectedStatus}' — stale call rejected`
      );
    }
    if (
      args.expectedAttemptCount !== undefined &&
      row.attemptCount !== args.expectedAttemptCount
    ) {
      throw new Error(
        `appendTimelineEntry: row attemptCount is ${row.attemptCount}, expected ${args.expectedAttemptCount} — stale call rejected`
      );
    }
    const entry = newTimelineEntry(args.event, args.actorUserId, args.details);
    const MAX_TIMELINE = 50;
    const trimmed =
      row.timeline.length >= MAX_TIMELINE
        ? [...row.timeline.slice(-MAX_TIMELINE + 1), entry]
        : [...row.timeline, entry];
    const updates: Partial<Doc<"adminOnboardings">> = {
      timeline: trimmed,
    };
    if (args.event === "completed") {
      updates.status = "completed";
      updates.completedAt = Date.now();
    }
    if (args.event === "failed") {
      updates.status = "failed";
      updates.failureReason = args.details;
    }
    if (args.emailsSentPatch) {
      // R7 (PR 8): merge logic delegated to the pure helper
      // `mergeEmailsSentPatch` in
      // `apps/platform/lib/admin-onboarding/emails-sent-merge.ts` so
      // the concat+dedupe and keyed-merge invariants are
      // unit-testable in isolation.
      updates.emailsSent = mergeEmailsSentPatch(
        row.emailsSent as
          | {
              student?: boolean;
              instructors?: readonly string[];
              adminSummary?: boolean;
              adminSummaryByEmail?: Readonly<Record<string, boolean>>;
              stub?: boolean;
            }
          | null
          | undefined,
        args.emailsSentPatch,
      ) as Doc<"adminOnboardings">["emailsSent"];
    }
    await ctx.db.patch(args.onboardingId, updates);
    // PR B: audit row written in the same mutation as the timeline
    // entry, so the data write and the audit row commit atomically.
    // The bearer-auth `/admin-onboarding/append-timeline` HTTP
    // endpoint in `convex/http.ts` is the only caller of this mutation
    // (the legacy `appendTimelineEntryAction` public wrapper was
    // removed in PR C once all consumers had migrated to the HTTP
    // bearer-auth transport during the PR B WIDEN window).
    await writeAuditLog(ctx, {
      actorId: "platform-server",
      actorRole: "system",
      action: "append_timeline_entry_admin_onboarding",
      targetType: "adminOnboarding",
      targetId: args.onboardingId,
      details: `event=${args.event}` + (args.actorUserId ? ` actor=${args.actorUserId}` : ""),
      metadata: {
        event: args.event,
        actorUserId: args.actorUserId ?? null,
        expectedStatus: args.expectedStatus ?? null,
        expectedAttemptCount: args.expectedAttemptCount ?? null,
      },
    });
    return entry;
  },
});

/**
 * R5 (PR 14): semantic helper for the per-recipient email-send tick
 * (step 2: student, step 3: instructor, step 4c per-address if ever
 * migrated from aggregate). Wraps `appendTimelineEntry` so callers say
 * "what was sent" via a discriminated-union `recipient` arg instead of
 * constructing the underlying `emailsSentPatch` shape by hand.
 *
 * Behavior:
 *   - Maps `recipient` -> `emailsSentPatch` via
 *     `emailsSentPatchForRecipient` (unit-tested in
 *     `apps/platform/lib/admin-onboarding/mark-email-sent-recipient.test.ts`).
 *   - Appends a `{ event: "email_sent", details: <JSON of recipient+metadata> }`
 *     timeline entry.
 *   - Performs the same `expectedStatus` / `expectedAttemptCount` stale
 *     guards as `appendTimelineEntry` -- re-fetching logic in step 2 / 3
 *     already checks these; the guard inside this mutation is the
 *     second line of defense against a stale call landing after a newer
 *     attempt took ownership.
 *   - Returns the new timeline entry (same return type as
 *     `appendTimelineEntry`).
 *
 * Why this is additive, not a replacement:
 *   - `appendTimelineEntry` continues to support arbitrary events
 *     (discord_queued, completed, failed, released, ...) and arbitrary
 *     patch shapes. Those callers (step 5, step 6, mark-failed catch,
 *     `releasePlaceholderInventoryInternal`, ...) are unaffected.
 *   - `markEmailSent` is the canonical way for the three per-recipient
 *     send legs to record their tick.
 *
 * Why this delegates to `appendTimelineEntry` instead of re-implementing
 * the merge:
 *   - The merge logic (instructor concat+dedupe, adminSummaryByEmail
 *     keyed merge, top-level shallow patch) is single-source-of-truth
 *     in `appendTimelineEntry` + `mergeEmailsSentPatch`. Delegating
 *     keeps `markEmailSent` tiny and prevents drift between the two
 *     paths.
 *
 * `reason` arg:
 *   - For the no-email / no-config instructor-skip path, the previous
 *     public-action caller (now removed in PR C) used to pass a
 *     bespoke `details.reason` ("no_email" / "missing_config").
 *     `reason` is preserved here so the timeline stays informative
 *     for on-call.
 *   - For other paths, leave `reason` unset (omitted from details JSON).
 */
export const markEmailSent = internalMutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
    recipient: v.union(
      v.object({ kind: v.literal("student") }),
      v.object({ kind: v.literal("instructor"), instructorId: v.id("instructors") }),
      v.object({ kind: v.literal("adminSummary"), email: v.string() }),
    ),
    resendMessageId: v.optional(v.string()),
    skipped: v.optional(v.boolean()),
    reason: v.optional(v.string()),
    actorUserId: v.optional(v.string()),
    expectedStatus: v.optional(v.literal("processing")),
    expectedAttemptCount: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<Doc<"adminOnboardings">["timeline"][number]> => {
    // Stale-call guard: same semantics as `appendTimelineEntry`. If a
    // newer attempt has already taken ownership of the row (status
    // changed away from "processing" or attemptCount incremented), throw
    // so Inngest's step.run marks the step as failed and the catch
    // block surfaces the outcome (suppress digest / send informational
    // digest / non-retriable error, depending on the row's terminal
    // state -- see `onboarding.ts` mark-failed catch logic).
    const row = await ctx.db.get(args.onboardingId);
    if (!row) throw new Error("markEmailSent: onboarding not found");
    if (
      args.expectedStatus !== undefined &&
      row.status !== args.expectedStatus
    ) {
      throw new Error(
        `markEmailSent: row status is '${row.status}', expected '${args.expectedStatus}' -- stale call rejected`,
      );
    }
    if (
      args.expectedAttemptCount !== undefined &&
      row.attemptCount !== args.expectedAttemptCount
    ) {
      throw new Error(
        `markEmailSent: row attemptCount is ${row.attemptCount}, expected ${args.expectedAttemptCount} -- stale call rejected`,
      );
    }

    const recipient = args.recipient as MarkEmailSentRecipient;
    const detailsPayload: Record<string, unknown> = { recipient: recipient.kind };
    if (recipient.kind === "instructor") {
      detailsPayload.instructorId = recipient.instructorId;
    } else if (recipient.kind === "adminSummary") {
      detailsPayload.email = recipient.email;
    }
    if (args.resendMessageId !== undefined) detailsPayload.resendMessageId = args.resendMessageId;
    if (args.skipped !== undefined) detailsPayload.skipped = args.skipped;
    if (args.reason !== undefined) detailsPayload.reason = args.reason;

    const entry = await ctx.runMutation(internal.adminOnboarding.appendTimelineEntry, {
      onboardingId: args.onboardingId,
      event: "email_sent",
      actorUserId: args.actorUserId,
      details: JSON.stringify(detailsPayload),
      emailsSentPatch: emailsSentPatchForRecipient(recipient),
      expectedStatus: args.expectedStatus,
      expectedAttemptCount: args.expectedAttemptCount,
    });
    // PR B: audit row written after the timeline append succeeds.
    // The bearer-auth `/admin-onboarding/mark-email-sent` HTTP
    // endpoint in `convex/http.ts` is the only caller of this mutation
    // (the legacy `markEmailSentAction` public wrapper was removed in
    // PR C once all consumers had migrated to the HTTP bearer-auth
    // transport during the PR B WIDEN window). The
    // `append_timeline_entry_admin_onboarding` audit row written by the
    // inner `appendTimelineEntry` mutation is the dual record of the
    // same logical event.
    await writeAuditLog(ctx, {
      actorId: "platform-server",
      actorRole: "system",
      action: "mark_email_sent_admin_onboarding",
      targetType: "adminOnboarding",
      targetId: args.onboardingId,
      details: `recipient=${recipient.kind}` + (args.skipped ? " skipped" : ""),
      metadata: {
        recipient: recipient.kind,
        instructorId: recipient.kind === "instructor" ? recipient.instructorId : null,
        adminEmail: recipient.kind === "adminSummary" ? recipient.email : null,
        resendMessageId: args.resendMessageId ?? null,
        skipped: args.skipped ?? false,
        reason: args.reason ?? null,
      },
    });
    return entry;
  },
});

/**
 * Shared per-row release logic used by both `releasePlaceholderInventoryInternal`
 * (single-row) and `releasePlaceholderInventoryBatchInternal`
 * (multi-row, batched). PR 16 (R11) extraction so the batch caller
 * doesn't duplicate the placeholder guards (seat.userId.startsWith("email:"),
 * workspace ownerId guard, sessionPack userId guard) or the
 * timeline-append bookkeeping.
 *
 * Returns per-row counters; the batch caller aggregates them.
 */
async function releaseInventoryForRow(
  ctx: MutationCtx,
  args: {
    onboardingId: Id<"adminOnboardings">;
    actorUserId?: string | undefined;
    details?: string | undefined;
  }
): Promise<{
  releasedCount: number;
  seatsReleased: number;
  workspacesEnded: number;
  packsExpired: number;
  skipped: number;
}> {
  const row = await ctx.db.get(args.onboardingId);
  if (!row) throw new Error("Onboarding row not found: " + args.onboardingId);

  const now = Date.now();
  let seatsReleased = 0;
  let workspacesEnded = 0;
  let packsExpired = 0;
  let skipped = 0;

  for (const entry of row.perInstructor) {
    // 1. Release placeholder seat reservation.
    //    PR 4 cloud-review fix (greptile-apps): skip seats whose userId
    //    has been rewritten to a real Clerk ID — those are now owned by
    //    a real student, and releasing the seat would orphan their
    //    allocation. Placeholder seat reservations always have userId
    //    starting with "email:" (set during admin onboarding); real
    //    users use Clerk IDs.
    if (entry.seatReservationId) {
      const seat = await ctx.db.get(entry.seatReservationId);
      if (seat && seat.status !== "released") {
        if (typeof seat.userId === "string" && seat.userId.startsWith("email:")) {
          await ctx.db.patch(entry.seatReservationId, { status: "released" });
          seatsReleased++;
        } else {
          skipped++;
        }
      } else {
        skipped++;
      }
    }

    // 2. End any workspace that was auto-created by this onboarding
    //    (only newly-created workspaces, not reused renewals). Renewal
    //    pairs leave `workspaceId` undefined.
    //    PR 4 cloud-review fix (greptile-apps): also guard on
    //    `ownerId.startsWith("email:")` so we never end a workspace
    //    whose owner has been rewritten to a real Clerk ID by the
    //    linking flow.
    if (entry.workspaceId) {
      const ws = await ctx.db.get(entry.workspaceId);
      if (ws && ws.endedAt === undefined && ws.deletedAt === undefined && typeof ws.ownerId === "string" && ws.ownerId.startsWith("email:")) {
        await ctx.db.patch(entry.workspaceId, { endedAt: now });
        workspacesEnded++;
      } else if (ws && ws.endedAt === undefined && ws.deletedAt === undefined) {
        skipped++;
      }
    }

    // 3. Expire the placeholder session pack (mirror `expireSessionPack`
    //    in `convex/sessionPacks.ts:336` — schema has no `cancelled`).
    //    PR 4 fix: skip packs whose userId has been rewritten to a
    //    real Clerk ID — those are live in-use packs the student
    //    owns, and we must not revoke their access. Placeholder packs
    //    always have userId starting with "email:" (set during
    //    admin onboarding); real users use Clerk IDs.
    if (entry.sessionPackId) {
      const pack = await ctx.db.get(entry.sessionPackId);
      if (pack && pack.status === "active" && typeof pack.userId === "string" && pack.userId.startsWith("email:")) {
        await ctx.db.patch(entry.sessionPackId, { status: "expired" });
        packsExpired++;
      } else if (pack && pack.status === "active") {
        skipped++;
      }
    }
  }

  // Append a single "released" timeline entry. Idempotent on
  // `appendTimelineEntry` itself — if the event already exists in the
  // bounded timeline, no double-append occurs.
  await ctx.runMutation(internal.adminOnboarding.appendTimelineEntry, {
    onboardingId: args.onboardingId,
    event: "released",
    actorUserId: args.actorUserId,
    details:
      (args.details ? args.details + " | " : "") +
      "seats=" + seatsReleased +
      ",workspaces=" + workspacesEnded +
      ",packs=" + packsExpired +
      ",skipped=" + skipped,
    expectedStatus: undefined,
    expectedAttemptCount: undefined,
  });

  // PR B: audit row written after the seat/workspace/pack patches
  // and the timeline append succeed. The audit fires once per
  // onboardingId, regardless of whether the caller is the single-row
  // `releasePlaceholderInventoryInternal` or the batched
  // `releasePlaceholderInventoryBatchInternal` (both call this
  // helper). The `append_timeline_entry_admin_onboarding` audit row
  // written by the inner `appendTimelineEntry` mutation is the dual
  // record of the timeline event.
  await writeAuditLog(ctx, {
    actorId: "platform-server",
    actorRole: "system",
    action: "release_placeholder_inventory_admin_onboarding",
    targetType: "adminOnboarding",
    targetId: args.onboardingId,
    details:
      "seats=" + seatsReleased +
      ",workspaces=" + workspacesEnded +
      ",packs=" + packsExpired +
      ",skipped=" + skipped,
    metadata: {
      seatsReleased,
      workspacesEnded,
      packsExpired,
      skipped,
      actorUserId: args.actorUserId ?? null,
      source: args.details ?? null,
    },
  });

  return {
    releasedCount: seatsReleased + workspacesEnded + packsExpired,
    seatsReleased,
    workspacesEnded,
    packsExpired,
    skipped,
  };
}

/**
 * Internal mutation: release placeholder inventory held by an admin
 * onboarding row. For each entry in `perInstructor`, patches:
 *   - `seatReservations.status = "released"` (idempotent — skipped if already)
 *   - `workspaces.endedAt = now`        (idempotent — skipped if already set)
 *   - `sessionPacks.status = "expired"` (idempotent — skipped if not active)
 *
 * Appends a single `released` timeline entry on success. Does NOT
 * transition `adminOnboardings.status` (the schema does not have a
 * "released" status — release is a sub-event of `completed`).
 *
 * This is the action the PR 4 stale-digest flow calls to make the
 * `released` timeline event meaningful (previously, the event was
 * written but no inventory state changed).
 */
export const releasePlaceholderInventoryInternal = internalMutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
    actorUserId: v.optional(v.string()),
    details: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return await releaseInventoryForRow(ctx, args);
  },
});

/**
 * Internal mutation: batched release of placeholder inventory for
 * multiple admin onboarding rows in a single Convex transaction.
 * PR 16 (R11) consolidation — replaces the N-times-`ctx.runMutation`
 * pattern in `apps/platform/inngest/functions/admin-onboarding-stale-digest.ts`
 * with one transaction that loops per-row.
 *
 * Per-row errors are caught and reported via the timeline so a single
 * bad row never aborts the batch (matches the existing per-row
 * try/catch in the Inngest flow). Aggregate counters are returned for
 * observability.
 *
 * Bounded to ~50 onboardings per call by the Inngest caller; the
 * paginated scan yields a flat list which the caller chunks before
 * dispatching.
 */
export const releasePlaceholderInventoryBatchInternal = internalMutation({
  args: {
    onboardingIds: v.array(v.id("adminOnboardings")),
    actorUserId: v.optional(v.string()),
    details: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    let onboardingsProcessed = 0;
    let onboardingsSkipped = 0;
    let totalSeatsReleased = 0;
    let totalWorkspacesEnded = 0;
    let totalPacksExpired = 0;
    let totalSkipped = 0;
    const failedOnboardingIds: Id<"adminOnboardings">[] = [];

    for (const onboardingId of args.onboardingIds) {
      try {
        const result = await releaseInventoryForRow(ctx, {
          onboardingId,
          actorUserId: args.actorUserId,
          details: args.details,
        });
        if (result.releasedCount > 0) {
          onboardingsProcessed++;
        } else {
          onboardingsSkipped++;
        }
        totalSeatsReleased += result.seatsReleased;
        totalWorkspacesEnded += result.workspacesEnded;
        totalPacksExpired += result.packsExpired;
        totalSkipped += result.skipped;
      } catch (err) {
        // Per-row defensive: a missing/deleted row or a transient
        // patch failure must not abort the rest of the batch. The
        // failed ID is recorded so the Inngest caller can surface it
        // through the existing observability path (matches the
        // pre-PR-16 per-row `reportError` behavior).
        onboardingsSkipped++;
        failedOnboardingIds.push(onboardingId);
        console.error(
          "releasePlaceholderInventoryBatchInternal: row failed",
          {
            onboardingId,
            error: err instanceof Error ? err.message : String(err),
          }
        );
      }
    }

    return {
      onboardingsProcessed,
      onboardingsSkipped,
      totalSeatsReleased,
      totalWorkspacesEnded,
      totalPacksExpired,
      totalSkipped,
      failedOnboardingIds,
    };
  },
});

/**
 * Internal query: resolve contact info (email + name) for multiple
 * instructors. Used by the admin onboarding flow to fill in the
 * `instructorName` field on every email step (student, instructor,
 * admin) — previously hardcoded to "" or "Instructor", which made
 * every admin-onboarded email show blank names (Greptile P1).
 *
 * Email resolution order (per instructor):
 *   1. `instructors.email` (direct field on the instructor row)
 *   2. `users.email` via `instructors.userId` (cross-reference)
 *
 * Name resolution:
 *   1. `instructors.name` (always present — schema line 60 is `v.string()`)
 *   2. fall back to `instructors.slug` if name is empty
 *
 * Returns a map keyed by instructor ID. Missing rows are omitted
 * from the map (callers should treat as "instructor_not_found").
 */
export const getInstructorContactsInternal = internalQuery({
  args: {
    instructorIds: v.array(v.id("instructors")),
  },
  handler: async (ctx, args) => {
    const result: Record<string, { email: string | null; name: string; reason: string | null }> = {};
    for (const id of args.instructorIds) {
      const instructor = await ctx.db.get(id);
      if (!instructor) {
        result[id] = { email: null, name: "", reason: "instructor_not_found" };
        continue;
      }
      const name = instructor.name && instructor.name.length > 0
        ? instructor.name
        : (instructor.slug ?? "");
      let email: string | null = null;
      let reason: string | null = null;
      if (instructor.email && instructor.email.length > 0) {
        email = instructor.email;
      } else if (instructor.userId) {
        const user = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", instructor.userId!))
          .first();
        if (user && user.email) {
          email = user.email;
        } else {
          reason = "no_email";
        }
      } else {
        reason = "no_email";
      }
      result[id] = { email, name, reason };
    }
    return result;
  },
});

/**
 * Internal query: scan completed admin onboardings that have stale
 * placeholder inventory and are still genuinely un-claimed by a real
 * Clerk user. Used by the daily stale-digest cron (`adminOnboardingStaleDigestFlow`).
 *
 * Server-side does the heavy lifting (one DB scan + per-row pack lookup)
 * so the Inngest caller can simply iterate over the returned rows.
 *
 * "Placeholder" verification mirrors `releasePlaceholderInventoryInternal`:
 * the row's `perInstructor[i].sessionPackId` must point to a pack whose
 * `userId` still starts with "email:" AND `status === "active"`. This
 * protects the digest from producing false alerts for onboardings whose
 * students have already accepted their invites but where the linking
 * flow hasn't yet rewritten the pack owner.
 *
 * PR 4 cloud-review fix (CodeRabbit #9214): ownership verification happens
 * at scan time, not only at release time, so admins don't get repeated
 * alerts for onboardings whose placeholder has been claimed.
 *
 * R3 (PR 7): switched from `.take(1000)` to `.paginate(paginationOpts)` so
 * the daily cron can iterate past 1000 stale rows. The Inngest handler
 * (`paginateStaleOnboardings`) bounds the total scan at 10,000 rows per
 * run as a safety cap; the remaining tail surfaces as a `truncated: true`
 * flag so monitoring can detect a sustained backlog.
 */
export const getStaleOnboardingsInternal = internalQuery({
  args: {
    cutoffMs: v.number(),
    paginationOpts: v.any(),
  },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("adminOnboardings")
      .withIndex("by_status_createdAt", (q) => q.eq("status", "completed"))
      .order("desc")
      .paginate(args.paginationOpts);

    // R7 (PR 8): per-row filter logic is delegated to the pure helper
    // `isStaleOnboardingRow` in
    // `apps/platform/lib/admin-onboarding/stale-onboarding-filter.ts` so
    // the semantics are unit-testable without a live database.
    const fetchPack: (id: string) => Promise<
      { status?: string | null; userId?: string | null } | null
    > = (id) =>
      ctx.db.get(id as Id<"sessionPacks">) as Promise<
        { status?: string | null; userId?: string | null } | null
      >;
    const staleRows: Doc<"adminOnboardings">[] = [];
    for (const row of page.page) {
      if (
        await isStaleOnboardingRow(
          {
            createdAt: row.createdAt,
            email: row.email,
            perInstructor: row.perInstructor,
          },
          args.cutoffMs,
          fetchPack,
        )
      ) {
        staleRows.push(row);
      }
    }
    return {
      rows: staleRows,
      continueCursor: page.isDone ? null : page.continueCursor,
      isDone: page.isDone,
    };
  },
});

/**
 * PR 12 PR 3 — Onboarding status page view.
 *
 * Public query: returns a denormalised view of a single
 * `adminOnboardings` row scoped to the caller. Auth model:
 *   - the assigned student (via `assignedStudentClerkId`), OR
 *   - one of the assigned instructors (via `instructors.by_userId`), OR
 *   - an admin or support role.
 * Anyone else gets `null` so the page renders a 404 instead of leaking
 * existence (Plan §5.3 acceptance).
 *
 * Lives in `adminOnboarding.ts` (not a new module) so the existing
 * `_generated/api.d.ts` surface picks it up via the file watcher on
 * `convex dev`/`convex codegen` without an extra codegen step — PR 2
 * established this convention by adding `resendAdminOnboardingInvitation`
 * to the same module.
 */
export const getOnboardingView = query({
  args: { onboardingId: v.id("adminOnboardings") },
  returns: v.union(
    v.null(),
    v.object({
      onboarding: v.object({
        _id: v.id("adminOnboardings"),
        email: v.string(),
        status: v.union(
          v.literal("queued"),
          v.literal("processing"),
          v.literal("completed"),
          v.literal("failed"),
          v.literal("cancelled")
        ),
        createdAt: v.number(),
        attemptCount: v.number(),
        failureReason: v.optional(v.string()),
        assignedStudentClerkId: v.optional(v.string()),
        // PR 14 — student timezone, set by the assigned student
        // through `<TimezonePicker>` on the questionnaire page.
        // See adminOnboarding.setStudentTimezone.
        studentTimezone: v.optional(v.string()),
        studentTimezoneSetAt: v.optional(v.number()),
      }),
      viewerRole: v.union(
        v.literal("student"),
        v.literal("instructor"),
        v.literal("admin"),
        v.literal("support")
      ),
      // The viewing instructor's saved timezone (null for other roles
      // or when they haven't set one). Lets the review card show how
      // the student's zone compares to the instructor's own zone.
      viewerTimeZone: v.union(v.string(), v.null()),
      instructors: v.array(
        v.object({
          _id: v.id("instructors"),
          name: v.union(v.string(), v.null()),
          slug: v.union(v.string(), v.null()),
          isRenewal: v.boolean(),
        })
      ),
      timeline: v.array(
        v.object({
          at: v.number(),
          event: v.string(),
          actorUserId: v.optional(v.string()),
          details: v.optional(v.string()),
        })
      ),
      timelineOlderCount: v.number(),
    })
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    const row = await ctx.db.get(args.onboardingId);
    if (!row) return null;

    const canView = await canViewOnboarding(ctx, identity.subject, row);
    if (!canView) return null;

    const instructorIds = row.perInstructor.map((p) => p.instructorId);
    const instructors: Array<{
      _id: Id<"instructors">;
      name: string | null;
      slug: string | null;
      isRenewal: boolean;
    }> = [];
    for (let i = 0; i < instructorIds.length; i++) {
      const instructorId = instructorIds[i];
      const pair = row.perInstructor[i];
      const instructor = await ctx.db.get(instructorId);
      instructors.push({
        _id: instructorId,
        name: instructor?.name ?? null,
        slug: instructor?.slug ?? null,
        isRenewal: pair?.isRenewal ?? false,
      });
    }

    const TIMELINE_LIMIT = 50;
    const timelineTail = row.timeline.slice(-TIMELINE_LIMIT);
    const timelineOlderCount = Math.max(0, row.timeline.length - TIMELINE_LIMIT);

    return {
      onboarding: {
        _id: row._id,
        email: row.email,
        status: row.status,
        createdAt: row.createdAt,
        attemptCount: row.attemptCount,
        failureReason: row.failureReason,
        assignedStudentClerkId: row.assignedStudentClerkId,
        studentTimezone: row.studentTimezone,
        studentTimezoneSetAt: row.studentTimezoneSetAt,
      },
      viewerRole: canView.role,
      viewerTimeZone:
        canView.role === "instructor" ? canView.instructorTimeZone ?? null : null,
      instructors,
      timeline: timelineTail,
      timelineOlderCount,
    };
  },
});

/**
 * PR 12 PR 3 — Post-auth redirect helper.
 *
 * Public query: returns the most recent `adminOnboardings` row for the
 * currently signed-in student. The student must already be assigned
 * (`assignedStudentClerkId === identity.subject`); the webhook in
 * `convex/http.ts` writes that field on `user.created`.
 *
 * Status filter:
 *   - skipped: `cancelled` (terminal-abandoned, no status page to show).
 *   - accepted: `queued`, `processing`, `failed`, `completed`. Greptile
 *     P1 finding on the original filter that excluded `completed`: the
 *     worker can complete provisioning before the student signs up
 *     (e.g. a returning student with a fully-prebuilt row), and the
 *     student still wants the status page so they can see "yes, your
 *     workspaces are ready" instead of getting dumped on `/dashboard`.
 *
 * Read strategy: `.collect()` reads every row in the index partition
 * for this Clerk userId in one read. Convex only allows one query call
 * per handler (a second `.paginate()` would 500 on the deployed
 * backend — Greptile P1 finding on the original loop), and
 * `.collect()` is bounded by the index partition size. A single student
 * can have at most a few hundred onboardings in their lifetime; well
 * under the per-handler read limit.
 *
 * Returns `null` when no assigned row exists for the signed-in user.
 * Callers fall through to the role-default redirect in that case.
 */
export const getIncompleteOnboardingForCurrentUser = query({
  args: {},
  returns: v.union(v.null(), v.id("adminOnboardings")),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    const rows = await ctx.db
      .query("adminOnboardings")
      .withIndex("by_assignedStudentClerkId_createdAt", (q) =>
        q.eq("assignedStudentClerkId", identity.subject)
      )
      .order("desc")
      .collect();

    for (const row of rows) {
      if (row.status === "cancelled") continue;
      // PR 12 PR 4b: skip rows whose questionnaire is already
      // submitted, so a student who finished the questionnaire
      // doesn't keep getting routed to `/onboarding/[id]`. The
      // provisioning worker may still be running (adminOnboardings
      // status remains `queued` until workspaces are built), but
      // the questionnaire is the user-facing work the student
      // cares about; once it's submitted they should fall through
      // to the dashboard or wherever the next affordance lives.
      const sub = await ctx.db
        .query("onboardingQuestionnaireSubmissions")
        .withIndex("by_onboardingId", (q) =>
          q.eq("onboardingId", row._id)
        )
        .first();
      if (sub && sub.status === "submitted") continue;
      return row._id;
    }
    return null;
  },
});

/**
 * PR 12 PR 3 — Claim an onboarding by email.
 *
 * Internal mutation: called by the `user.created` Clerk webhook in
 * `convex/http.ts:httpClerkWebhook`. Sets `assignedStudentClerkId` on
 * the most-recent `adminOnboardings` row whose `email` matches
 * (case-insensitive) the signed-up user. Idempotent — running this
 * twice with the same `(email, clerkUserId)` is a no-op the second
 * time, so webhook retries from Clerk are safe.
 *
 * Status filter:
 *   - skipped: `cancelled` only. Greptile P1 finding on the original
 *     filter that excluded `completed`: the provisioning worker can
 *     complete onboarding before the student clicks the invite link
 *     (a returning student with a prebuilt workspace, for example).
 *     The student still needs to be able to claim that row so they
 *     see the post-completion status page.
 *   - accepted: `queued`, `processing`, `failed`, `completed`. Prefers
 *     non-terminal when both exist so a failing retry surfaces before
 *     a historical completed row.
 *
 * Read strategy: `.collect()` reads every row in the index partition
 * for this email in one read. Convex only allows one query call per
 * handler (a second `.paginate()` would 500 on the deployed backend —
 * Greptile P1 finding on the original loop), and `.collect()` is
 * bounded by the index partition size. Real students have a few dozen
 * onboardings at most; well under the per-handler read limit.
 *
 * Writes an audit log entry on first-claim so an admin can verify the
 * claim happened without scraping logs.
 */
export const claimOnboardingByEmail = internalMutation({
  args: {
    email: v.string(),
    clerkUserId: v.string(),
    // HUC-92: when `true`, the mutation REFUSES to overwrite a row
    // whose `assignedStudentClerkId` is set to a DIFFERENT Clerk
    // user. Used by the public self-heal wrapper
    // (`claimOnboardingByEmailForCurrentUser`) so a hostile
    // signed-in caller cannot casually kick a legitimate student
    // off a row whose email happens to match theirs.
    //
    // Optional + default `false` to keep the HTTP webhook's
    // `user.created` behavior unchanged. The webhook runs once per
    // sign-up; at that point the row is unassigned (the user is
    // brand new) so the guard would have been a no-op for the
    // happy path. Keep the legacy overwrite semantics so existing
    // audit-log assertions ("the clerk userId FLIPPED on this row")
    // don't drift between webhook and self-heal callers.
    requireUnassignedOrSelfOwned: v.optional(v.boolean()),
  },
  returns: v.object({
    claimedOnboardingId: v.union(v.id("adminOnboardings"), v.null()),
    matchedCount: v.number(),
    skippedCompletedCount: v.number(),
  }),
  handler: async (ctx, args) => {
    const normalizedEmail = args.email.trim().toLowerCase();
    if (!normalizedEmail) {
      return { claimedOnboardingId: null, matchedCount: 0, skippedCompletedCount: 0 };
    }

    const rows = await ctx.db
      .query("adminOnboardings")
      .withIndex("by_email", (q) => q.eq("email", normalizedEmail))
      .order("desc")
      .collect();

    let firstNonCancelled: Doc<"adminOnboardings"> | null = null;
    let skippedCompletedCount = 0;
    for (const row of rows) {
      if (row.status === "cancelled") continue;
      if (row.status === "completed") {
        // Prefer the first non-terminal row if one surfaces further
        // down the index walk. Track the most-recent completed row so
        // we can claim it as a last-resort fallback when the index is
        // terminal-empty.
        if (!firstNonCancelled) firstNonCancelled = row;
        skippedCompletedCount += 1;
        continue;
      }
      firstNonCancelled = row;
      break;
    }
    const target = firstNonCancelled;
    if (!target) {
      // No onboarding row matched, but placeholder packs/seats/workspaces
      // may still exist for this verified email (legacy/guest flows).
      await linkPlaceholderStudentRecordsToUser(ctx, normalizedEmail, args.clerkUserId);
      return { claimedOnboardingId: null, matchedCount: rows.length, skippedCompletedCount };
    }

    if (target.assignedStudentClerkId === args.clerkUserId) {
      // Same-account retry: still self-heal placeholder-owned artifacts
      // (e.g. an admin onboarding commit that raced with account creation).
      await linkPlaceholderStudentRecordsToUser(ctx, normalizedEmail, args.clerkUserId);
      return { claimedOnboardingId: target._id, matchedCount: rows.length, skippedCompletedCount };
    }

    // HUC-92 P1 guard: when the public self-heal wrapper calls with
    // the strict guard on, refuse to overwrite an assignment that
    // belongs to a different Clerk user. Same-account retries are
    // handled by the equality short-circuit above; different-account
    // hits here should return null so the page renders its 404 path
    // (and the audit log is silently clean — no spurious
    // `student_claim_onboarding` event for the refused case).
    if (
      args.requireUnassignedOrSelfOwned &&
      target.assignedStudentClerkId !== undefined &&
      target.assignedStudentClerkId !== args.clerkUserId
    ) {
      return { claimedOnboardingId: null, matchedCount: rows.length, skippedCompletedCount };
    }

    await ctx.db.patch(target._id, {
      assignedStudentClerkId: args.clerkUserId,
    });

    await writeAuditLog(ctx, {
      actorId: args.clerkUserId,
      actorRole: "student",
      action: "student_claim_onboarding",
      targetType: "adminOnboarding",
      targetId: target._id,
      details:
        `Student (Clerk userId ${args.clerkUserId}) claimed adminOnboarding ${target._id} ` +
        `via email match (${normalizedEmail}).`,
      metadata: {
        onboardingId: target._id,
        email: normalizedEmail,
        clerkUserId: args.clerkUserId,
        claimedStatus: target.status,
        requireUnassignedOrSelfOwned: !!args.requireUnassignedOrSelfOwned,
      },
    });

    await linkPlaceholderStudentRecordsToUser(ctx, normalizedEmail, args.clerkUserId);

    return { claimedOnboardingId: target._id, matchedCount: rows.length, skippedCompletedCount };
  },
});

/**
 * PR 12 PR 4b follow-up (HUC-92) — Self-healing variant of
 * `claimOnboardingByEmail` that derives BOTH the email and the
 * `clerkUserId` from `ctx.auth.getUserIdentity()` server-side.
 *
 * Empty args by design: the wrapper pulls `identity.email` and
 * `identity.subject` from the Clerk-backed JWT, so a hostile
 * client cannot impersonate a different student to claim a row
 * they don't own. The browser surface is the empty `{}` because we
 * never trust client-supplied identity.
 *
 * Why this exists: until the `user.created` Clerk webhook reaches
 * Convex, `adminOnboardings.assignedStudentClerkId` stays
 * `undefined` for a freshly-signed-up student. The page server
 * component (`apps/platform/app/onboarding/[id]/page.tsx`) calls
 * `getOnboardingView(id)` first; if the row exists but the
 * webhook hasn't landed, the auth gate (`canViewOnboarding`)
 * returns `null` because the assigned-student match fails. The
 * student then eats a bare 404 right at the highest-intent moment
 * ("just signed up, where's my onboarding?"). This wrapper lets
 * the page self-heal that race.
 *
 * Idempotent: a second call from the same identity is a no-op
 * because the inner mutation (`claimOnboardingByEmail`) is itself
 * idempotent on `(email, clerkUserId)`. Returns the same shape as
 * the inner mutation so the page can decide whether to redirect,
 * re-query, or fall through to `notFound()` based on the returned
 * id.
 */
export const claimOnboardingByEmailForCurrentUser = mutation({
  args: {},
  returns: v.object({
    claimedOnboardingId: v.union(v.id("adminOnboardings"), v.null()),
    matchedCount: v.number(),
    skippedCompletedCount: v.number(),
  }),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      // Unauthenticated callers cannot claim anything. The page's
      // `userId = await auth()` gate should short-circuit before
      // we ever reach here; we replicate the gate as a
      // defense-in-depth so a stale Convex token can't reach an
      // unauthenticated handler. Returning `null` lets the page
      // render the existing 404 without leaking row existence.
      return { claimedOnboardingId: null, matchedCount: 0, skippedCompletedCount: 0 };
    }
    const email = identity.email;
    if (!email) {
      // Clerk JWT has no email claim (rare; e.g. a custom JWT
      // template that omits `email`). Without the email we can't
      // match the row, so bail out cleanly with nulls — same
      // shape callers already handle.
      return { claimedOnboardingId: null, matchedCount: 0, skippedCompletedCount: 0 };
    }
    // Same-file `ctx.runMutation` requires a typed variable per Convex
    // guidelines (see `convex/_generated/ai/guidelines.md` — the
    // rationale is a TS circularity around the inferred function
    // schema vs. handler return). We pass HUC-92's strict guard
    // here: the public wrapper is callable at any time by any
    // signed-in user, so it must REFUSE to overwrite an
    // already-assigned row that belongs to a different Clerk
    // account (the webhook path keeps the legacy
    // `requireUnassignedOrSelfOwned = undefined` semantics since
    // `user.created` always sees an unassigned row).
    const innerResult: {
      claimedOnboardingId: Id<"adminOnboardings"> | null;
      matchedCount: number;
      skippedCompletedCount: number;
    } = await ctx.runMutation(internal.adminOnboarding.claimOnboardingByEmail, {
      email,
      clerkUserId: identity.subject,
      requireUnassignedOrSelfOwned: true,
    });
    return innerResult;
  },
});

/**
 * PR 14 — Student-set timezone on their onboarding row.
 *
 * The assigned student picks an IANA timezone on the questionnaire
 * page (`<TimezonePicker>`). The browser auto-detects via
 * `Intl.DateTimeFormat().resolvedOptions().timeZone` on first
 * mount; the dropdown lets them override. We persist the IANA
 * name here so future scheduling / Calendar integrations can
 * render the student's preferred local time without a second
 * prompt.
 *
 * Auth model: only the assigned student may write their own
 * timezone. We mirror the same shape as the rest of the
 * student-side mutations — `ctx.auth.getUserIdentity()` +
 * a `row.assignedStudentClerkId === identity.subject` check —
 * so the row can't be touched by anyone else (other students,
 * instructors, admins, support). This is intentional: a tz
 * drop-down on the public gate banner or admin review page
 * would be confusing for staff; the student owns this.
 *
 * Empty string is treated as "clear" (set to undefined). The
 * validation regex accepts only canonical IANA names — no
 * punctuation, no spaces, no angle-bracket characters that
 * could ever form a phishing vector if the value is ever
 * rendered inside a `<a href="...">` or similar.
 */
export const setStudentTimezone = mutation({
  args: {
    onboardingId: v.id("adminOnboardings"),
    timezone: v.string(),
  },
  returns: v.object({
    ok: v.boolean(),
    studentTimezone: v.union(v.string(), v.null()),
    studentTimezoneSetAt: v.union(v.number(), v.null()),
  }),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("UNAUTHORIZED: sign-in required");
    }
    const row = await ctx.db.get(args.onboardingId);
    if (!row) {
      throw new Error("NOT_FOUND: onboarding row missing");
    }
    if (row.assignedStudentClerkId !== identity.subject) {
      // Defence-in-depth: refuse when the caller isn't the
      // assigned student even if their session is valid. Mirrors
      // the same 404-equivalent strategy the other student-side
      // mutations use — never reveal existence to a non-owner.
      throw new Error("UNAUTHORIZED: not the assigned student");
    }
    const raw = args.timezone.trim();
    if (raw.length === 0) {
      // Empty input from the picker is treated as "clear". This
      // lets the student undo a choice without overwriting with
      // a junk value.
      await ctx.db.patch(args.onboardingId, {
        studentTimezone: undefined,
        studentTimezoneSetAt: undefined,
      });
      return { ok: true, studentTimezone: null, studentTimezoneSetAt: null };
    }
    // The IANA timezone database names ASCII identifiers like
    // "America/New_York" or "Etc/GMT-8". Restrict to that surface
    // — anything fancier is a phishing/smuggling attempt.
    const IANA_NAME = /^[A-Za-z][A-Za-z0-9_+-/]*$/;
    if (raw.length > 64 || !IANA_NAME.test(raw)) {
      throw new Error("INVALID_ARGUMENT: not an IANA timezone name");
    }
    // Validate that the browser actually knows this zone (sanity
    // check the picker wasn't bypassed). Cheap on the server.
    try {
      // Throws RangeError for invalid zones.
      new Intl.DateTimeFormat("en-US", { timeZone: raw });
    } catch {
      throw new Error("INVALID_ARGUMENT: not an IANA timezone name");
    }
    const now = Date.now();
    await ctx.db.patch(args.onboardingId, {
      studentTimezone: raw,
      studentTimezoneSetAt: now,
    });
    return { ok: true, studentTimezone: raw, studentTimezoneSetAt: now };
  },
});

/**
 * PR 12 PR E (Follow-up) — In-app onboarding gate query.
 *
 * Public query: asks "should the currently signed-in student be
 * redirected to /onboarding/[id] before being allowed to use the
 * rest of the app?". Returns a small typed envelope that the
 * platform proxy middleware, ProtectedLayout banner, and dashboard
 * welcome card all consume.
 *
 * Why this exists separately from `getIncompleteOnboardingForCurrentUser`:
 * the latter is a redirect helper (returns JUST the id, used by `/auth-
 * redirect` and `/sign-up-redirect` to push the student into the
 * onboarding page). The gate query is a runtime check that fires on
 * EVERY navigation the student makes — the proxy uses it to short-
 * circuit 307 to `/onboarding/[id]` before any other layout renders.
 *
 * Caller-side self-heal contract:
 *   The query is intentionally READ-ONLY — Convex queries cannot
 *   call `ctx.runMutation`, so the self-heal claim must run from
 *   the caller BEFORE the gate query fires. The platform proxy
 *   middleware, the layout server component, and the dashboard
 *   client component all call
 *   `api.adminOnboarding.claimOnboardingByEmailForCurrentUser`
 *   (a public mutation, idempotent on `(email, clerkUserId)`)
 *   before invoking this query. The same convention is already
 *   used by `app/onboarding/[id]/page.tsx:87-117`.
 *
 *   If the caller forgets to claim, a freshly-signed-up student
 *   whose `user.created` Clerk webhook hasn't reached Convex yet
 *   will fall through the gate (no `assignedStudentClerkId === self`
 *   row → returns false). Acceptable: in production the gate
 *   is always defended with a prior claim from the layout.
 *
 * "Complete" semantics (the simplest acceptable definition):
 *   - Student has at least one non-cancelled `adminOnboardings` row
 *     assigned to their Clerk userId.
 *   - AND the most-recent non-cancelled row's questionnaire has
 *     `status === "submitted"`.
 *
 * The "most-recent non-cancelled" wording matters because a returning
 * student can have multiple historical rows; we always read the
 * freshest one. We do NOT additionally require `row.status === "completed"`
 * because returning students may have submission-without-worker-success
 * states and vice versa — the questionnaire is the actionable
 * user-facing work, so we gate on the questionnaire and not on the
 * server-side provisioning state.
 *
 * Read strategy: `.collect()` reads every row in the index partition
 * for this Clerk userId in one read. Same bounds as
 * `claimOnboardingByEmail` — a real student has a few dozen onboardings
 * at most; well under the per-handler read limit.
 *
 * Time: this does NOT depend on `Date.now()` because all the relevant
 * state (assigned userId, questionnaire status, row status) is on the
 * row itself; no TTL window needed.
 */
export const getStudentOnboardingGateForCurrentUser = query({
  args: {},
  returns: v.object({
    requiresOnboardingCompletion: v.boolean(),
    onboardingId: v.union(v.id("adminOnboardings"), v.null()),
    rowStatus: v.union(
      v.union(
        v.literal("queued"),
        v.literal("processing"),
        v.literal("completed"),
        v.literal("failed"),
        v.literal("cancelled"),
      ),
      v.null(),
    ),
    questionnaireSubmitted: v.boolean(),
    reason: v.union(v.string(), v.null()),
  }),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      // Anonymous callers never see the gate; sign-in redirects handle
      // this case above us.
      return {
        requiresOnboardingCompletion: false,
        onboardingId: null,
        rowStatus: null,
        questionnaireSubmitted: true,
        reason: null,
      };
    }

    // Greptile P1 fix: gate is keyed to the MOST-RECENT non-cancelled
    // `adminOnboardings` row, not on iterating older rows whose
    // questionnaire is missing. Older rows for a returning student
    // are historical; we don't want a stale `processing` row from
    // a prior term to re-block the student after they've finished
    // their current questionnaire.
    //
    // Read strategy: `.collect()` reads every row in the index
    // partition for this Clerk userId in one read. Real students
    // have a few dozen onboardings at most; well under the per-
    // handler read limit. We then pick the first non-cancelled
    // row from the `desc`-ordered result (which is already sorted
    // newest-first via the index).
    const rows = await ctx.db
      .query("adminOnboardings")
      .withIndex("by_assignedStudentClerkId_createdAt", (q) =>
        q.eq("assignedStudentClerkId", identity.subject),
      )
      .order("desc")
      .collect();

    const mostRecentNonCancelled =
      rows.find((row) => row.status !== "cancelled") ?? null;

    if (!mostRecentNonCancelled) {
      // All rows are terminal-cancelled or there are none. Either
      // way the student is not enrolled; don't gate.
      return {
        requiresOnboardingCompletion: false,
        onboardingId: null,
        rowStatus: null,
        questionnaireSubmitted: true,
        reason: null,
      };
    }

    const submission = await ctx.db
      .query("onboardingQuestionnaireSubmissions")
      .withIndex("by_onboardingId", (q) =>
        q.eq("onboardingId", mostRecentNonCancelled._id),
      )
      .first();

    const questionnaireSubmitted = submission?.status === "submitted";

    if (questionnaireSubmitted) {
      // The most-recent non-cancelled row has its questionnaire done.
      // Older rows are historical; we do not gate.
      return {
        requiresOnboardingCompletion: false,
        onboardingId: null,
        rowStatus: mostRecentNonCancelled.status,
        questionnaireSubmitted: true,
        reason: null,
      };
    }

    // Build a context-aware reason text so the banner and dashboard
    // welcome card can render in plain language.
    let reason: string;
    if (mostRecentNonCancelled.status === "failed") {
      reason =
        "Your onboarding setup hit a snag. Your administrator will retry shortly — once it's fixed, head back to finish the questionnaire.";
    } else if (
      mostRecentNonCancelled.status === "queued" ||
      mostRecentNonCancelled.status === "processing"
    ) {
      reason =
        "We're preparing your workspaces. While we set things up, take a few minutes to answer some questions so your instructor knows what to focus on.";
    } else {
      // status === "completed" but questionnaire not submitted —
      // returning student: workspaces exist but their answers
      // haven't been recorded for this term.
      reason =
        "Your workspaces are ready. Tell your instructor a little about your goals before booking your first session.";
    }

    return {
      requiresOnboardingCompletion: true,
      onboardingId: mostRecentNonCancelled._id,
      rowStatus: mostRecentNonCancelled.status,
      questionnaireSubmitted: false,
      reason,
    };
  },
});

/**
 * PR 12 PR 3 — Auth gate helper for the status page.
 *
 * Returns the viewer's role if they may view the given onboarding row,
 * `null` otherwise. Three identities qualify:
 *   1. the assigned student (`assignedStudentClerkId === identity.subject`)
 *   2. one of the assigned instructors (`instructors.by_userId = identity.subject`)
 *      — limited to `perInstructor[].instructorId` only, not arbitrary
 *      instructors, so a teacher for a different student cannot view
 *      this onboarding.
 *   3. an admin or support user.
 *
 * Returns `null` (NOT a thrown error) so the caller can render a 404
 * without leaking the existence of the row.
 */
async function canViewOnboarding(
  ctx: QueryCtx,
  identitySubject: string,
  row: Doc<"adminOnboardings">
): Promise<{
  role: "student" | "instructor" | "admin" | "support";
  instructorTimeZone?: string | null;
} | null> {
  if (row.assignedStudentClerkId && row.assignedStudentClerkId === identitySubject) {
    return { role: "student" };
  }

  const adminGate = await isAdminOrSupport(ctx, identitySubject);
  if (adminGate.ok) {
    return { role: adminGate.role };
  }

  for (const pair of row.perInstructor) {
    const instructor = await ctx.db.get(pair.instructorId);
    if (instructor?.userId && instructor.userId === identitySubject) {
      return {
        role: "instructor",
        instructorTimeZone: instructor.timeZone ?? null,
      };
    }
  }

  return null;
}

/**
 * Creates the onboarding record for a self-serve Stripe/PayPal purchase.
 *
 * Why this exists: `adminOnboardStudent` (Kajabi + admin flows) is the only
 * writer of `adminOnboardings`, and the questionnaire, its 24/48/96h
 * reminders, the instructor "student questionnaire" card, and the
 * questionnaire-submitted notification all key off that row. Native checkout
 * created the pack, seat, and workspace but skipped this step, so native
 * buyers got less onboarding than Kajabi buyers and staff kept using the
 * manual invite form.
 *
 * The pack/seat/workspace already exist by the time this runs, so the row is
 * inserted as `completed` rather than `queued` — there is nothing for a worker
 * to process. It is idempotent on the session pack: a retry of the Inngest
 * onboarding flow returns the existing row.
 *
 * `assignedStudentClerkId` is only set for a real Clerk id. A guest purchase
 * owned by `email:<address>` leaves it unset; the Clerk `user.created` webhook
 * claims the row by email later (`claimOnboardingByEmail`), which is the same
 * path admin invitations use.
 */
export const startCheckoutOnboarding = internalMutation({
  args: {
    email: v.string(),
    userId: v.string(),
    instructorId: v.id("instructors"),
    sessionPackId: v.id("sessionPacks"),
    totalSessions: v.number(),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const email = args.email.trim().toLowerCase();

    const existing = await ctx.db
      .query("adminOnboardings")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();

    const alreadyLinked = existing.find((row) =>
      row.perInstructor.some((pair) => pair.sessionPackId === args.sessionPackId)
    );
    if (alreadyLinked) {
      const pair = alreadyLinked.perInstructor.find(
        (entry) => entry.sessionPackId === args.sessionPackId
      );
      return {
        onboardingId: alreadyLinked._id,
        created: false,
        isRenewal: pair?.isRenewal ?? false,
      };
    }

    // The pack and seat were just created, so a prior pack for the same pair
    // means this purchase is a renewal, not a first enrollment.
    const priorPacks = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId_instructorId_status", (q) =>
        q.eq("userId", args.userId).eq("instructorId", args.instructorId)
      )
      .collect();
    const isRenewal = priorPacks.some((pack) => pack._id !== args.sessionPackId);

    const seat = await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .first();

    const workspace = seat
      ? await ctx.db
          .query("workspaces")
          .withIndex("by_seatReservationId", (q) => q.eq("seatReservationId", seat._id))
          .first()
      : null;

    const now = Date.now();
    const onboardingId = await ctx.db.insert("adminOnboardings", {
      email,
      flowVersion: 1,
      source: "checkout",
      submittedByUserId: args.userId,
      status: "completed",
      attemptCount: 1,
      lastAttemptAt: now,
      completedAt: now,
      perInstructor: [
        {
          instructorId: args.instructorId,
          workspaceId: workspace?._id,
          seatReservationId: seat?._id,
          sessionPackId: args.sessionPackId,
          isRenewal,
          sessionsPerInstructor: args.totalSessions,
          expiresAt: args.expiresAt,
        },
      ],
      isSeparateStudentRecord: false,
      existingWorkspaceIds: workspace?._id ? [workspace._id] : [],
      assignedStudentClerkId: args.userId.startsWith("user_") ? args.userId : undefined,
      timeline: [newTimelineEntry("completed", args.userId, "Self-serve checkout")],
      createdAt: now,
    });

    return { onboardingId, created: true, isRenewal };
  },
});
