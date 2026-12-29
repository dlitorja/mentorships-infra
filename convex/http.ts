import { httpRouter } from "convex/server";
import { httpAction, env } from "./_generated/server";
import { api } from "./_generated/api";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  SUPPORT_INBOX_MAX_FILTER_HASHES,
  SUPPORT_INBOX_MAX_INGEST_MESSAGES_PER_REQUEST,
  isSupportInboxPriority,
  isSupportInboxSha256Hex,
  isSupportInboxSignalCode,
} from "./lib/supportInboxPolicy";
import { getRateLimitRetryAfterSeconds } from "./rateLimits";

const CONVEX_HTTP_KEY = process.env.CONVEX_HTTP_KEY;

function unauthorizedResponse(): Response {
  return new Response(JSON.stringify({ error: "Unauthorized" }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}

function verifyAuth(request: Request): boolean {
  // Greptile round-27 P1 #11: in PRODUCTION, refuse every
  // request when CONVEX_HTTP_KEY is missing or empty.
  // The previous implementation computed
  // `expected = "Bearer ${CONVEX_HTTP_KEY}"`, so when the
  // env var was undefined, ANY caller sending the literal
  // `Authorization: Bearer undefined` matched — leaking
  // student data through the reminder scan / mark
  // endpoints and letting attackers exhaust reminder
  // counts without sending any email.
  if (process.env.NODE_ENV === "production") {
    if (!CONVEX_HTTP_KEY) return false;
    const authHeader = request.headers.get("Authorization");
    if (!authHeader) return false;
    return authHeader === `Bearer ${CONVEX_HTTP_KEY}`;
  }

  // Only skip auth for seed endpoint in development
  if (request.url.includes("/seed/")) {
    const allowDevSeed = process.env.ALLOW_DEV_SEED === "true";
    if (!allowDevSeed) {
      console.warn("Seed endpoint access denied - set ALLOW_DEV_SEED=true in dev only");
      return false;
    }
    return true;
  }

  // Skip auth in development mode if no key is configured
  if (!CONVEX_HTTP_KEY) {
    return true;
  }

  const authHeader = request.headers.get("Authorization");
  if (!authHeader) return false;
  return authHeader === `Bearer ${CONVEX_HTTP_KEY}`;
}

/** Returns workspaces past the 18-month retention period that are pending deletion. */
export const httpGetWorkspacesNeedingDeletion = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const workspaces = await ctx.runQuery(internal.queries.http.getWorkspacesNeedingDeletion);

  return new Response(JSON.stringify({ workspaces }), {
    headers: { "Content-Type": "application/json" },
  });
});

/** Returns workspaces approaching deletion that are due for a retention notification. */
export const httpGetWorkspacesForNotification = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const notifications = await ctx.runQuery(internal.queries.http.getWorkspacesForNotification);

  return new Response(JSON.stringify({ notifications }), {
    headers: { "Content-Type": "application/json" },
  });
});

/** Deletes all notes, links, images, and messages associated with a workspace. */
export const httpDeleteAllWorkspaceContent = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { workspaceId } = await request.json();

  const result = await ctx.runMutation(internal.mutations.http.deleteAllWorkspaceContent, { workspaceId: workspaceId as Id<"workspaces"> });

  return new Response(JSON.stringify({ deleted: result.deleted }), {
    headers: { "Content-Type": "application/json" },
  });
});

/** Creates a retention notification record for a workspace user. */
export const httpCreateRetentionNotification = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { workspaceId, userId, notificationType } = await request.json();

  const result = await ctx.runMutation(internal.mutations.http.createRetentionNotification, {
    workspaceId: workspaceId as any,
    userId,
    notificationType,
  });

  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

/** Retrieves a user's email address by their Clerk ID. */
export const httpGetUserEmail = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { clerkId } = await request.json();

  const result = await ctx.runQuery(api.queries.http.getUserEmail, { clerkId });

  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

/** Fetches a workspace's notes and images for data export. */
export const httpGetWorkspaceExportData = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { workspaceId, imageIds, linkIds, scope } = await request.json();

  try {
    const result = await ctx.runQuery(internal.queries.http.getWorkspaceExportData, {
      workspaceId: workspaceId as any,
      imageIds: imageIds as any,
      linkIds: linkIds as any,
      scope: scope as any,
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    const status = message.includes("not found") ? 404 : 500;
    return new Response(JSON.stringify({ error: message }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/**
 * Task-facing data for an onboarding artwork ZIP: the active work
 * examples plus the student email (used for the archive name). Gated by
 * CONVEX_HTTP_KEY like the workspace export routes.
 */
export const httpGetOnboardingArtworkExportData = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { onboardingId } = await request.json();

  try {
    const result = await ctx.runQuery(
      internal.onboardingArtworkExports.getOnboardingArtworkExportData,
      { onboardingId: onboardingId as any }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    const status = message.toLowerCase().includes("not found") ? 404 : 500;
    return new Response(JSON.stringify({ error: message }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/** Updates an onboarding artwork export row's status + download URL. */
export const httpUpdateOnboardingArtworkExportStatus = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { exportId, status, downloadUrl, expiresAt, errorMessage, fileCount } =
    await request.json();

  try {
    const result = await ctx.runMutation(
      internal.onboardingArtworkExports.updateOnboardingArtworkExportStatus,
      {
        exportId: exportId as any,
        status,
        downloadUrl,
        expiresAt,
        errorMessage,
        fileCount,
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    const status = message.toLowerCase().includes("not found") ? 404 : 500;
    return new Response(JSON.stringify({ error: message }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/** Updates a workspace export record's status, download URL, and expiration. */
export const httpUpdateWorkspaceExportStatus = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { exportId, status, downloadUrl, expiresAt, errorMessage, sourceUpdatedAt } =
    await request.json();

  try {
    const result = await ctx.runMutation(internal.mutations.http.updateWorkspaceExportStatus, {
      exportId: exportId as any,
      status,
      downloadUrl,
      expiresAt,
      errorMessage,
      sourceUpdatedAt,
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    const status = message.includes("not found") ? 404 : 500;
    return new Response(JSON.stringify({ error: message }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/**
 * PR #4b-fix: returns the owner + workspace of an export so the
 * trigger task can email the requesting user on completion. Mirrors
 * the pattern of `httpGetWorkspaceExportData` — single-record
 * lookup gated by CONVEX_HTTP_KEY.
 */
export const httpGetWorkspaceExport = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { exportId } = await request.json();

  try {
    const exportDoc = await ctx.runQuery(internal.queries.http.getWorkspaceExport, {
      exportId: exportId as any,
    });
    if (!exportDoc) {
      return new Response(JSON.stringify({ error: "Export not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify(exportDoc), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    const status = message.includes("not found") ? 404 : 500;
    return new Response(JSON.stringify({ error: message }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }
});

const typeMap: Record<string, "oneOnOne" | "group"> = {
  "one-on-one": "oneOnOne",
  "oneOnOne": "oneOnOne",
  group: "group",
};

/** Decrements an instructor's mentorship inventory slot for a given type. */
export const httpDecrementInventory = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const body = await request.json();
  const { instructorId, type } = body;

  if (!instructorId) {
    return new Response(JSON.stringify({ success: false, error: "Missing instructorId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const normalizedType = typeMap[type] || type;
  const resolvedIdTyped = instructorId as any;

  try {
    // Must be a generated function reference. A direct function import is
    // not a functionReference, and `ctx.runMutation` rejects it at runtime.
    const result = await ctx.runMutation(internal.instructors.decrementInventory, {
      id: resolvedIdTyped,
      type: normalizedType,
    });
    return new Response(JSON.stringify({ success: true, inventory: result }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    return new Response(JSON.stringify({ success: false, error: message }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/** Increments an instructor's mentorship inventory by a given quantity and type. */
export const httpIncrementInventory = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const body = await request.json();
  const { instructorId, type, quantity } = body;

  if (!instructorId) {
    return new Response(JSON.stringify({ success: false, error: "Missing instructorId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const normalizedType = typeMap[type] || type;
  const resolvedIdTyped = instructorId as any;
  const qty = quantity || 1;

  try {
    let result;
    for (let i = 0; i < qty; i++) {
      // Must be a generated function reference (see decrement above).
      result = await ctx.runMutation(internal.instructors.incrementInventory, {
        id: resolvedIdTyped,
        type: normalizedType,
      });
    }
    return new Response(JSON.stringify({ success: true, inventory: result }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    return new Response(JSON.stringify({ success: false, error: message }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/** Sets an instructor's one-on-one and/or group inventory to specific values. */
export const httpSetInventory = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const body = await request.json();
  const { instructorId, oneOnOneInventory, groupInventory } = body;

  if (!instructorId) {
    return new Response(JSON.stringify({ success: false, error: "Missing instructorId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const resolvedIdTyped = instructorId as any;

  try {
    const updates: Record<string, any> = {};
    if (oneOnOneInventory !== undefined) {
      updates.oneOnOneInventory = oneOnOneInventory;
    }
    if (groupInventory !== undefined) {
      updates.groupInventory = groupInventory;
    }

    const result = await ctx.runMutation(internal.instructors.updateInstructorInternal, {
      id: resolvedIdTyped,
      ...updates,
    });
    return new Response(JSON.stringify({ success: true, inventory: result }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    return new Response(JSON.stringify({ success: false, error: message }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/** HUC-46: public read of `oneOnOneInventory` + `groupInventory` by slug.
 *
 * The marketing `/api/instructor/inventory` route used to read the
 * legacy Supabase `instructor_inventory` table. After PR #873 made
 * Convex the sole inventory write target, that read became stale
 * (a Kajabi purchase decremented Convex but never touched Supabase),
 * so a sold-out offer kept showing the Kajabi checkout CTA instead
 * of the waitlist action.
 *
 * This HTTP action reads from `getPublicInventoryBySlug`, which is
 * the narrow public query added alongside it (returns only the
 * inventory fields the public offer page needs). It is auth-gated
 * with the same `verifyAuth` flow as the rest of `convex/http.ts`
 * so the marketing API route continues to authenticate against
 * `CONVEX_HTTP_KEY` like every other internal caller.
 */
export const httpGetPublicInventoryBySlug = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let slug: string;
  try {
    const body = await request.json();
    slug = body.slug;
  } catch {
    return new Response(
      JSON.stringify({ success: false, error: "Invalid JSON body" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (typeof slug !== "string" || slug.length === 0) {
    return new Response(
      JSON.stringify({ success: false, error: "Missing or empty slug" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  try {
    const result = await ctx.runQuery(api.instructors.getPublicInventoryBySlug, { slug });
    if (!result) {
      return new Response(
        JSON.stringify({ success: false, error: "Instructor not found" }),
        {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
    return new Response(
      JSON.stringify({
        success: true,
        // Forward `null` vs `number` per field so the route can
        // distinguish "Convex has been touched (e.g. Kajabi
        // decremented this row to 0)" from "Convex has not been
        // touched (the field is unset, fall back to Supabase
        // during the rollout window)". The route collapses these
        // to a final per-field number before sending to the
        // client, which still receives the snake_case contract.
        one_on_one_inventory: result.oneOnOneInventory,
        group_inventory: result.groupInventory,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    const message = (error as Error).message;
    return new Response(JSON.stringify({ success: false, error: message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/**
 * HUC-46 Phase 3 prerequisite (Greptile P1, PR #883 round 22):
 * Returns the slug + raw inventory fields for every public-listed
 * instructor. Used by the `VERIFY_PUBLIC_COVERAGE=1` mode of
 * `scripts/migrate-to-convex/backfill-instructor-inventory.ts` to
 * verify that EVERY public instructor has explicit (non-null)
 * Convex inventory fields BEFORE the Phase 3 narrow SQL migration
 * drops the Supabase fallback. The script then prints a coverage
 * report and exits non-zero if any public instructor is missing
 * non-null inventory.
 *
 * Auth-gated via the same `verifyAuth` flow as the rest of
 * `convex/http.ts`. The script sends the same `Authorization:
 * Bearer ${CONVEX_HTTP_KEY}` header used by every other internal
 * caller.
 */
export const httpListPublicInstructorSlugsForBackfill = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  try {
    const result = await ctx.runQuery(
      internal.instructors.listPublicInstructorSlugsForBackfill,
      {}
    );
    return new Response(
      JSON.stringify({
        success: true,
        // Stable order so the script's diff output is reproducible.
        instructors: [...result].sort((a, b) => a.slug.localeCompare(b.slug)),
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    const message = (error as Error).message;
    return new Response(JSON.stringify({ success: false, error: message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/** Syncs instructor inventory from admin (called by Inngest after Drizzle writes). Looks up by slug and creates/updates. */
export const httpAdminSyncInventory = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { slug, name, email, oneOnOneInventory, groupInventory, maxActiveStudents } = await request.json();

  try {
    // Look up existing instructor by slug using runQuery
    const existing: any = await ctx.runQuery(internal.instructors.getInstructorBySlugInternal, { slug });

    if (existing) {
      // Update existing record using runMutation
      const updated = await ctx.runMutation(internal.instructors.updateInstructorInternal, {
        id: existing._id,
        name: name ?? undefined,
        email: email ?? undefined,
        oneOnOneInventory: oneOnOneInventory ?? existing.oneOnOneInventory,
        groupInventory: groupInventory ?? existing.groupInventory,
        maxActiveStudents: maxActiveStudents ?? existing.maxActiveStudents,
      });
      return new Response(JSON.stringify({ success: true, action: "updated", id: existing._id }), {
        headers: { "Content-Type": "application/json" },
      });
    } else {
      // Create new instructor record using runMutation. Intentionally
      // omit `userId` so the Clerk `user.created` webhook can claim
      // the row with the real Clerk user ID when the instructor signs
      // in. (Previously this wrote an `admin-${slug}` placeholder
      // that the webhook DID recognize and overwrite — but the
      // matching `seed-${slug}` placeholder from `seed-instructors.ts`
      // was not recognized, leaving some instructors unable to use
      // video calling. With the format-based placeholder check, both
      // legacy rows are healed on the next Clerk sign-in.)
      const id = await ctx.runMutation(internal.instructors.createInstructorWithDetailsInternal, {
        name: name ?? undefined,
        slug: slug,
        email: email ?? undefined,
        oneOnOneInventory: oneOnOneInventory ?? 0,
        groupInventory: groupInventory ?? 0,
        maxActiveStudents: maxActiveStudents ?? 10,
      });
      return new Response(JSON.stringify({ success: true, action: "created", id }), {
        headers: { "Content-Type": "application/json" },
      });
    }
  } catch (error) {
    const message = (error as Error).message;
    return new Response(JSON.stringify({ success: false, error: message }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/** Marks waitlist entries as notified when an instructor has availability. */
export const httpNotifyWaitlist = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { instructorSlug, mentorshipType } = await request.json();

  const normalizedType = mentorshipType ? typeMap[mentorshipType] || mentorshipType : undefined;

  try {
    const result = await ctx.runMutation(internal.waitlist.markNotifiedByInstructorInternal, {
      instructorSlug,
      mentorshipType: normalizedType,
    });
    return new Response(JSON.stringify({ success: true, notifiedCount: result.count }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    return new Response(JSON.stringify({ success: false, error: message }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/** Returns unnotified waitlist entries (id, email, createdAt) for an instructor + type.
 * Server-only: read-only. The notification workers pair this with
 * /waitlist/mark-notified; per-(slug, type) Inngest concurrency prevents
 * two events for the same offer from running simultaneously, so the
 * read-then-write window is small and the seven-day cooldown handles any
 * edge case that slips through.
 */
export const httpGetUnnotifiedWaitlist = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { instructorSlug, mentorshipType } = await request.json();
  if (!instructorSlug) {
    return new Response(JSON.stringify({ success: false, error: "Missing instructorSlug" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const normalizedType = mentorshipType ? typeMap[mentorshipType] || mentorshipType : undefined;

  const entries = await ctx.runQuery(internal.waitlist.internalGetUnnotifiedWaitlist as any, {
    instructorSlug,
    mentorshipType: normalizedType,
  });

  const items = entries.map((e: any) => ({
    id: e._id,
    email: e.email,
    createdAt: e.createdAt,
  }));

  return new Response(JSON.stringify({ success: true, items }), {
    headers: { "Content-Type": "application/json" },
  });
});

/** Marks specific waitlist entries as notified by their Convex IDs. Server-only. */
export const httpMarkWaitlistNotified = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { ids } = await request.json();
  if (!Array.isArray(ids) || ids.length === 0) {
    return new Response(JSON.stringify({ success: true, count: 0 }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  const result = await ctx.runMutation(internal.waitlist.internalMarkWaitlistNotified as any, {
    ids,
  });

  return new Response(JSON.stringify({ success: true, count: result.count }), {
    headers: { "Content-Type": "application/json" },
  });
});

/** Bulk-imports waitlist entries from Supabase. Server-only: called by the
 * one-time migration script `scripts/migrate-marketing-waitlist.ts`. Gated by
 * CONVEX_HTTP_KEY. Idempotent: skips triples that already exist.
 */
export const httpBulkImportWaitlist = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const body = await request.json();
  const entries = body?.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    return new Response(JSON.stringify({ success: true, inserted: 0, skipped: 0 }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  const result = await ctx.runMutation(internal.waitlist.internalBulkImportWaitlist as any, {
    entries,
  });

  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

/** Normalizes one page of marketingWaitlist rows: lowercases mixed-case
 * emails and consolidates duplicates by (email, slug, type). The caller
 * (scripts/migrate-marketing-waitlist.ts) loops with the returned
 * nextCursor until isDone=true so each transaction stays under Convex's
 * per-call document limit. Server-only; CONVEX_HTTP_KEY-gated.
 */
export const httpNormalizeWaitlistEmails = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const body = await request.json().catch(() => ({}));
  const cursor = typeof body?.cursor === "string" ? body.cursor : null;
  const limit = typeof body?.limit === "number" && body.limit > 0 ? Math.min(body.limit, 200) : 50;

  const result = await ctx.runMutation(
    internal.waitlist.internalNormalizeEmailsToLowercase as any,
    { cursor, limit }
  );

  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

/** HTTP action wrappers for Inngest payment processing.
 *
 * These expose the minimal set of internal/public Convex functions needed by
 * `inngest/functions/payments.ts` so it can use the shared `convexServerCall`
 * helper instead of hand-rolling raw HTTP requests to `/api/query` and
 * `/api/mutation`. Each endpoint is protected by CONVEX_HTTP_KEY.
 */

const httpGetOrderPublicStatus = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { id } = await request.json();
  const result = await ctx.runQuery(api.orders.getOrderPublicStatus, { id });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

/**
 * Authenticated wrapper for the internal-only `getOrderByIdInternal` query.
 *
 * Server-side payment processors (apps/web Inngest PayPal handler) need the
 * full order document to populate the payment record — `totalAmount`,
 * `currency`, and `userId` are not exposed by `getOrderPublicStatus` because
 * they leak through the public unauthenticated path. This wrapper calls the
 * internal query via `ctx.runQuery` and gates on the bearer token, so only
 * callers with `CONVEX_HTTP_KEY` can fetch the full order.
 */
const httpGetCheckoutStatus = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { id } = await request.json();
  const result = await ctx.runQuery(internal.orders.getCheckoutStatus, { id });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpGetOrderByIdInternal = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { id } = await request.json();
  const result = await ctx.runQuery(internal.orders.getOrderByIdInternal, { id });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpCompleteOrder = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { id, totalAmount, currency } = await request.json();
  const result = await ctx.runMutation(api.orders.completeOrder, {
    id,
    serviceKey: CONVEX_HTTP_KEY ?? "",
    // Present only when the caller reconciled the order with the provider's
    // charged amount (Stripe promotion codes make this lower than the catalog
    // price). Absent keeps the existing catalog total.
    ...(totalAmount !== undefined ? { totalAmount } : {}),
    ...(currency !== undefined ? { currency } : {}),
  });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpRefundOrder = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { id } = await request.json();
  const result = await ctx.runMutation(api.orders.refundOrder, { id, serviceKey: CONVEX_HTTP_KEY ?? "" });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpCreateOrder = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  try {
    const result = await ctx.runMutation(internal.orders.createOrderInternal, args);
    return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
  } catch (error) {
    const retryAfter = getRateLimitRetryAfterSeconds(error);
    if (retryAfter !== null) {
      return new Response(
        JSON.stringify({
          error: "Too Many Requests",
          code: "RATE_LIMITED",
          retryAfter,
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": String(retryAfter),
          },
        },
      );
    }
    throw error;
  }
});

const httpCreatePayment = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.payments.createPaymentInternal, args);
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpGetPaymentByProviderId = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { provider, providerPaymentId } = await request.json();
  if (!provider || !providerPaymentId) {
    return new Response(
      JSON.stringify({ error: "Missing provider or providerPaymentId" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }
  const result = await ctx.runQuery(internal.payments.getPaymentByProviderIdInternal, {
    provider,
    providerPaymentId,
  });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpRefundPayment = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { id, refundedAmount } = await request.json();
  const result = await ctx.runMutation(internal.payments.refundPaymentInternal, { id, refundedAmount });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpApplyProviderRefund = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { paymentId, refundedTotal, refundAmount, refundId, source } =
    await request.json();

  // Three calling shapes, in order of preference:
  //   - `refundId` + `refundAmount`: a provider refund event, applied once per
  //     provider id (PayPal echoes refunds the admin route already recorded).
  //   - `refundedTotal`: Stripe's cumulative amount, concurrency-safe without
  //     needing a refund id.
  //   - `refundAmount`: legacy delta callers.
  const result =
    typeof refundId === "string" && refundId.length > 0
      ? await ctx.runMutation(internal.payments.applyProviderRefundEventInternal, {
          paymentId,
          refundId,
          refundAmount,
          source:
            source === "stripe:webhook"
              ? ("stripe:webhook" as const)
              : ("paypal:webhook" as const),
        })
      : refundedTotal !== undefined
        ? await ctx.runMutation(internal.payments.applyProviderRefundTotalInternal, {
            paymentId,
            refundedTotal,
            source:
              source === "paypal:webhook" ? ("paypal:webhook" as const) : ("stripe:webhook" as const),
          })
        : await ctx.runMutation(internal.payments.applyProviderRefundInternal, {
            paymentId,
            refundAmount,
          });

  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpGetPublicProductById = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { id } = await request.json();
  const result = await ctx.runQuery(api.products.getPublicProductById, { id });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpGetProductsByInstructorId = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { instructorId } = await request.json();
  const result = await ctx.runQuery(api.products.getProductsByInstructorId, { instructorId });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpCreateUser = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.users.createUser, args);
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpCheckDeletedUserEmail = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  let email = "";
  try {
    const body = (await request.json()) as { email?: unknown };
    email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!email) {
    return new Response(JSON.stringify({ error: "email is required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const deleted = await ctx.runQuery(internal.users.hasDeletedUserForEmail, {
    email,
  });
  return new Response(JSON.stringify({ deleted }), {
    headers: { "Content-Type": "application/json" },
  });
});

/**
 * Upsert a Discord action queue row. Protected by CONVEX_HTTP_KEY.
 *
 * Used by the post-purchase / admin-onboarding Inngest flows. The
 * underlying mutation is internal-only because a public version let any
 * caller insert queue rows whose `payload` the bot would later execute.
 */
const httpMigrateDiscordAction = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.discordActionQueue.migrateDiscordAction, args);
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpCreateSessionPack = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.sessionPacks.createSessionPackInternal, args);
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpGetSessionPackByPaymentId = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { paymentId } = await request.json();
  const result = await ctx.runQuery(internal.sessionPacks.getSessionPackByPaymentIdInternal, { paymentId });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpRefundSessionPack = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { id } = await request.json();
  const result = await ctx.runMutation(internal.sessionPacks.refundSessionPackInternal, { id });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpUpsertUserIdentity = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.userIdentities.upsertUserIdentityInternal, args);
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpCreateSeatReservation = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.seatReservations.createSeatReservation, args);
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpGetSeatReservationBySessionPack = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { sessionPackId } = await request.json();
  const result = await ctx.runQuery(internal.seatReservations.getSeatReservationBySessionPackInternal, { sessionPackId });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const httpGetInstructorNameById = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { id } = await request.json();
  const result = await ctx.runQuery(api.instructors.getInstructorNameById, { id });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

/**
 * Strict bearer check for endpoints that return credentials.
 *
 * `verifyAuth` deliberately allows unauthenticated requests in
 * development when `CONVEX_HTTP_KEY` is unset (and for the seed
 * endpoint). That is acceptable for ordinary data endpoints, but not for
 * one that returns a Google refresh token: require a configured key and
 * an exact match in every environment. Reads the env var at call time so
 * a missing key can never be captured as "no auth required".
 */
function verifyCredentialAuth(request: Request): boolean {
  const expected = process.env.CONVEX_HTTP_KEY;
  if (!expected) return false;
  return request.headers.get("Authorization") === `Bearer ${expected}`;
}

/**
 * Server-only fetch of an instructor's Google OAuth credential.
 *
 * The refresh token is intentionally absent from every public instructor
 * query: Convex queries are callable directly by any signed-in browser,
 * so returning it there let any authenticated user read any instructor's
 * Google credential. The Next.js calendar / booking routes fetch it here
 * instead, gated by `CONVEX_HTTP_KEY`. Returns
 * `{ googleRefreshToken, googleCalendarId, googleAvailabilityCalendarIds }`
 * or `null` when the instructor no longer exists.
 */
const httpGetInstructorGoogleCredentials = httpAction(async (ctx, request) => {
  if (!verifyCredentialAuth(request)) return unauthorizedResponse();
  const { instructorId } = await request.json();
  if (!instructorId) {
    return new Response(JSON.stringify({ error: "Missing instructorId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const result = await ctx.runQuery(internal.instructors.getInstructorGoogleCredentialsInternal, {
    instructorId,
  });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

const http = httpRouter();

/**
 * Task-facing retention data: work-example rows older than the 6-month
 * upload window. Gated by CONVEX_HTTP_KEY.
 */
export const httpListExpiredWorkExamples = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { now, limit } = await request.json();

  try {
    const result = await ctx.runQuery(
      internal.onboardingWorkExamples.listExpiredWorkExamples,
      {
        now: typeof now === "number" ? now : Date.now(),
        limit: typeof limit === "number" ? limit : 100,
      }
    );
    return new Response(JSON.stringify({ workExamples: result }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/**
 * Marks work examples deleted after the retention task removed their B2
 * objects. Idempotent. Gated by CONVEX_HTTP_KEY.
 */
export const httpMarkExpiredWorkExamples = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { workExampleIds } = await request.json();
  if (!Array.isArray(workExampleIds)) {
    return new Response(JSON.stringify({ error: "workExampleIds must be an array" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const marked = await ctx.runMutation(
      internal.onboardingWorkExamples.markWorkExamplesExpired,
      { workExampleIds }
    );
    return new Response(JSON.stringify({ marked }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});


http.route({
  path: "/workspace/retention/delete",
  method: "POST",
  handler: httpDeleteAllWorkspaceContent,
});

http.route({
  path: "/workspace/retention/needing-deletion",
  method: "GET",
  handler: httpGetWorkspacesNeedingDeletion,
});

http.route({
  path: "/workspace/retention/for-notification",
  method: "GET",
  handler: httpGetWorkspacesForNotification,
});

http.route({
  path: "/workspace/retention/notify",
  method: "POST",
  handler: httpCreateRetentionNotification,
});

http.route({
  path: "/users/email",
  method: "POST",
  handler: httpGetUserEmail,
});

http.route({
  path: "/workspace/export/data",
  method: "POST",
  handler: httpGetWorkspaceExportData,
});

http.route({
  path: "/workspace/export/update-status",
  method: "POST",
  handler: httpUpdateWorkspaceExportStatus,
});

http.route({
  path: "/workspace/export/get",
  method: "POST",
  handler: httpGetWorkspaceExport,
});

http.route({
  path: "/onboarding/artwork-export/data",
  method: "POST",
  handler: httpGetOnboardingArtworkExportData,
});

http.route({
  path: "/onboarding/artwork-export/update-status",
  method: "POST",
  handler: httpUpdateOnboardingArtworkExportStatus,
});

http.route({
  path: "/onboarding/work-examples/expired",
  method: "POST",
  handler: httpListExpiredWorkExamples,
});

http.route({
  path: "/onboarding/work-examples/mark-expired",
  method: "POST",
  handler: httpMarkExpiredWorkExamples,
});

http.route({
  path: "/inventory/decrement-once",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const { instructorId, type, purchaseId } = await request.json();
    const result = await ctx.runMutation(
      internal.instructors.decrementInventoryForPayment,
      { id: instructorId, type, purchaseId }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

const httpConsumeInventoryHold = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { orderId, instructorId, type, purchaseId } = await request.json();
  const result = await ctx.runMutation(internal.instructors.consumeInventoryHold, {
    orderId,
    instructorId,
    type,
    purchaseId,
  });
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpRecordWebhookEvent = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.webhookEvents.record, args);
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/webhook-events/record",
  method: "POST",
  handler: httpRecordWebhookEvent,
});

const httpMarkWebhookEvent = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(
    internal.webhookEvents.markProcessed,
    args
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/webhook-events/mark",
  method: "POST",
  handler: httpMarkWebhookEvent,
});

const httpRecordNeetoCalWebhookEvent = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(
    internal.neetocal.recordWebhookEvent,
    args
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/neetocal/webhook-events/record",
  method: "POST",
  handler: httpRecordNeetoCalWebhookEvent,
});

const httpMarkNeetoCalWebhookEvent = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(
    internal.neetocal.markWebhookEvent,
    args
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/neetocal/webhook-events/mark",
  method: "POST",
  handler: httpMarkNeetoCalWebhookEvent,
});

const httpProcessNeetoCalWebhookEvent = httpAction(
  async (ctx, request): Promise<Response> => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const args = await request.json();
    const result = await ctx.runMutation(
      internal.neetocal.processWebhookEvent,
      args
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }
);

http.route({
  path: "/neetocal/webhook-events/process",
  method: "POST",
  handler: httpProcessNeetoCalWebhookEvent,
});

const httpFailNeetoCalWebhookEvent = httpAction(
  async (ctx, request): Promise<Response> => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const args = await request.json();
    const result = await ctx.runMutation(
      internal.neetocal.failWebhookEvent,
      args
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }
);

http.route({
  path: "/neetocal/webhook-events/fail",
  method: "POST",
  handler: httpFailNeetoCalWebhookEvent,
});

const httpGetNeetoCalWebhookHealth = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const result = await ctx.runQuery(internal.neetocal.getWebhookHealth, {});
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/neetocal/webhook-events/health",
  method: "POST",
  handler: httpGetNeetoCalWebhookHealth,
});

http.route({
  path: "/inventory/consume-hold",
  method: "POST",
  handler: httpConsumeInventoryHold,
});

http.route({
  path: "/inventory/decrement",
  method: "POST",
  handler: httpDecrementInventory,
});

http.route({
  path: "/inventory/increment",
  method: "POST",
  handler: httpIncrementInventory,
});

http.route({
  path: "/inventory/set",
  method: "POST",
  handler: httpSetInventory,
});

http.route({
  path: "/waitlist/notify",
  method: "POST",
  handler: httpNotifyWaitlist,
});

http.route({
  path: "/waitlist/unnotified",
  method: "POST",
  handler: httpGetUnnotifiedWaitlist,
});

http.route({
  path: "/waitlist/mark-notified",
  method: "POST",
  handler: httpMarkWaitlistNotified,
});

http.route({
  path: "/waitlist/import-bulk",
  method: "POST",
  handler: httpBulkImportWaitlist,
});

http.route({
  path: "/waitlist/normalize-emails",
  method: "POST",
  handler: httpNormalizeWaitlistEmails,
});

http.route({
  path: "/orders/get-public-status",
  method: "POST",
  handler: httpGetOrderPublicStatus,
});

http.route({
  path: "/orders/get-by-id-internal",
  method: "POST",
  handler: httpGetOrderByIdInternal,
});

const httpSetProviderOrderReference = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { id, providerOrderId } = await request.json();
  const result = await ctx.runMutation(internal.orders.setProviderOrderReference, {
    id,
    providerOrderId,
  });
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/orders/set-provider-order",
  method: "POST",
  handler: httpSetProviderOrderReference,
});

http.route({
  path: "/orders/claim-reconciliation",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const args = await request.json();
    const result = await ctx.runMutation(internal.orders.claimReconciliation, args);
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/orders/record-fulfilment-error",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const args = await request.json();
    const result = await ctx.runMutation(internal.orders.recordFulfilmentError, args);
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/orders/release-reconciliation",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const { id } = await request.json();
    const result = await ctx.runMutation(internal.orders.releaseReconciliation, {
      id,
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/orders/record-reconciliation",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const { id, providerStatus } = await request.json();
    const result = await ctx.runMutation(internal.orders.recordReconciliation, {
      id,
      providerStatus,
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/orders/checkout-status",
  method: "POST",
  handler: httpGetCheckoutStatus,
});

http.route({
  path: "/orders/complete",
  method: "POST",
  handler: httpCompleteOrder,
});

const httpSetFulfilmentState = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.orders.setFulfilmentState, args);
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/orders/set-fulfilment-state",
  method: "POST",
  handler: httpSetFulfilmentState,
});

const httpBumpCheckoutAttempt = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(
    internal.orders.bumpCheckoutAttempt,
    args
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/orders/bump-checkout-attempt",
  method: "POST",
  handler: httpBumpCheckoutAttempt,
});

const httpSetSignInLinkStatus = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(
    internal.orders.setSignInLinkStatus,
    args
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/orders/set-sign-in-link-status",
  method: "POST",
  handler: httpSetSignInLinkStatus,
});

http.route({
  path: "/orders/cancel",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const { id } = await request.json();
    const result = await ctx.runMutation(internal.orders.cancelOrderInternal, {
      id,
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/orders/refund",
  method: "POST",
  handler: httpRefundOrder,
});

http.route({
  path: "/orders/create",
  method: "POST",
  handler: httpCreateOrder,
});

const httpCreateNotification = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.notificationsCenter.create, args);
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/notifications/create",
  method: "POST",
  handler: httpCreateNotification,
});

http.route({
  path: "/payments/create",
  method: "POST",
  handler: httpCreatePayment,
});

http.route({
  path: "/payments/get-by-provider-id",
  method: "POST",
  handler: httpGetPaymentByProviderId,
});

http.route({
  path: "/payments/refund",
  method: "POST",
  handler: httpRefundPayment,
});

http.route({
  path: "/payments/apply-refund",
  method: "POST",
  handler: httpApplyProviderRefund,
});

http.route({
  path: "/stripe-failed-payments/upsert",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const args = await request.json();
    const result = await ctx.runMutation(
      internal.stripeFailedPayments.upsertFromStripe,
      args
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/payments/get-completed-by-order",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const { orderId, provider } = await request.json();
    const result = await ctx.runQuery(
      internal.payments.getCompletedPaymentByOrderAndProviderInternal,
      { orderId, provider }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/products/get-public-by-id",
  method: "POST",
  handler: httpGetPublicProductById,
});

http.route({
  path: "/products/get-by-instructor-id",
  method: "POST",
  handler: httpGetProductsByInstructorId,
});

http.route({
  path: "/users/create",
  method: "POST",
  handler: httpCreateUser,
});

http.route({
  path: "/users/deleted-email-status",
  method: "POST",
  handler: httpCheckDeletedUserEmail,
});

http.route({
  path: "/discord-action-queue/migrate",
  method: "POST",
  handler: httpMigrateDiscordAction,
});

http.route({
  path: "/session-packs/create",
  method: "POST",
  handler: httpCreateSessionPack,
});

http.route({
  path: "/session-packs/get-by-payment-id",
  method: "POST",
  handler: httpGetSessionPackByPaymentId,
});

http.route({
  path: "/session-packs/refund",
  method: "POST",
  handler: httpRefundSessionPack,
});

http.route({
  path: "/seat-reservations/create",
  method: "POST",
  handler: httpCreateSeatReservation,
});

http.route({
  path: "/user-identities/upsert",
  method: "POST",
  handler: httpUpsertUserIdentity,
});

const httpReleaseSeatBySessionPack = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { sessionPackId } = await request.json();
  const result = await ctx.runMutation(internal.seatReservations.releaseSeatBySessionPackId, {
    sessionPackId,
  });
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

http.route({
  path: "/seat-reservations/release-by-pack",
  method: "POST",
  handler: httpReleaseSeatBySessionPack,
});

const httpRolloverPriorPacks = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.sessionPacks.rolloverPriorPacks, args);
  return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
});

http.route({
  path: "/session-packs/rollover",
  method: "POST",
  handler: httpRolloverPriorPacks,
});

http.route({
  path: "/session-packs/refund-closeout",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const { sessionPackId } = await request.json();
    const result = await ctx.runMutation(internal.sessionPacks.closeOutRefund, {
      sessionPackId,
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/seat-reservations/get-by-session-pack",
  method: "POST",
  handler: httpGetSeatReservationBySessionPack,
});

http.route({
  path: "/instructors/get-name-by-id",
  method: "POST",
  handler: httpGetInstructorNameById,
});

http.route({
  path: "/instructors/get-by-id",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const { id } = await request.json();
    const result = await ctx.runQuery(internal.instructors.getInstructorByIdInternal, { instructorId: id });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/instructors/google-credentials",
  method: "POST",
  handler: httpGetInstructorGoogleCredentials,
});

/**
 * Ensure an admin-student workspace exists for a given student user.
 * Protected by CONVEX_HTTP_KEY. Returns { id, created }.
 */
http.route({
  path: "/workspaces/by-seat",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const { seatReservationId } = await request.json();
    const result = await ctx.runQuery(internal.workspaces.getWorkspaceBySeatReservationInternal, {
      seatReservationId,
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/workspaces/onboarding-kickoff",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    const args = await request.json();
    const result = await ctx.runMutation(internal.workspaces.postOnboardingKickoff, args);
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/workspaces/ensure-admin-student",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();

    const { studentUserId } = await request.json();
    if (!studentUserId || typeof studentUserId !== "string") {
      return new Response(JSON.stringify({ error: "studentUserId is required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    try {
      const result = await ctx.runMutation(internal.adminWorkspaces.ensureAdminStudentWorkspace, {
        studentUserId,
      });
      return new Response(JSON.stringify(result), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      const message = (error as Error).message;
      return new Response(JSON.stringify({ error: message }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  }),
});

http.route({
  path: "/inventory/admin-sync",
  method: "POST",
  handler: httpAdminSyncInventory,
});

const httpSeedInstructor = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { 
    name, 
    slug, 
    tagline, 
    bio, 
    specialties, 
    background, 
    profileImageUrl, 
    portfolioImages, 
    socials, 
    pricing,
    testimonials,
    studentBeforeAfterImages,
    isNew
  } = await request.json();

  // Check if instructor already exists using runQuery
  const existingInstructor = await ctx.runQuery(api.instructors.getInstructorBySlug, { slug });

  if (existingInstructor) {
    return new Response(JSON.stringify({ 
      success: true, 
      skipped: true, 
      message: "Instructor already exists",
      instructorId: existingInstructor._id
    }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  const oneOnOneInventory = 3;
  const groupInventory = pricing?.group ? 2 : 0;

  const instructorId = await ctx.runMutation(internal.instructors.createInstructorWithDetailsInternal, {
    userId: `seed-${slug}`,
    name,
    slug,
    tagline,
    bio,
    specialties,
    background,
    profileImageUrl,
    portfolioImages,
    socials,
    isActive: true,
    isNew: isNew || false,
    oneOnOneInventory,
    groupInventory,
    maxActiveStudents: 10,
  });

  if (pricing?.oneOnOne) {
    await ctx.runMutation(internal.products.createProductInternal, {
      instructorId,
      title: "1-on-1 Mentorship",
      description: `4-session mentorship with ${name}`,
      price: pricing.oneOnOne.toString(),
      sessionsPerPack: 4,
      validityDays: 60,
      mentorshipType: "one-on-one",
      active: true,
    });
  }

  if (pricing?.group) {
    await ctx.runMutation(internal.products.createProductInternal, {
      instructorId,
      title: "Group Mentorship",
      description: `4-session group mentorship with ${name}`,
      price: pricing.group.toString(),
      sessionsPerPack: 4,
      validityDays: 60,
      mentorshipType: "group",
      active: true,
    });
  }

  if (testimonials && testimonials.length > 0) {
    for (const testimonial of testimonials) {
      await ctx.runMutation(internal.instructors.upsertInstructorTestimonial, {
        instructorId,
        name: testimonial.author,
        text: testimonial.text,
      });
    }
  }

  if (studentBeforeAfterImages && studentBeforeAfterImages.length > 0) {
    for (const imageUrl of studentBeforeAfterImages) {
      await ctx.runMutation(internal.instructors.upsertStudentResult, {
        instructorId,
        imageUrl,
      });
    }
  }

  return new Response(JSON.stringify({ 
    success: true, 
    skipped: false,
    message: "Instructor seeded successfully",
    instructorId,
    oneOnOneInventory,
    groupInventory,
  }), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/seed/instructor",
  method: "POST",
  handler: httpSeedInstructor,
});

async function verifySvixSignature(
  secret: string,
  payload: string,
  timestamp: string,
  signature: string
): Promise<boolean> {
  const [signingString, expectedSig] = signature.split("v1=");
  if (!expectedSig) return false;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const data = encoder.encode(`${timestamp}.${payload}`);
  const sigBuffer = await crypto.subtle.sign("HMAC", key, data);
  const sigArray = new Uint8Array(sigBuffer);

  const expectedBytes = Uint8Array.from(atob(expectedSig), (c) => c.charCodeAt(0));
  if (sigArray.length !== expectedBytes.length) return false;

  let result = 0;
  for (let i = 0; i < sigArray.length; i++) {
    result |= sigArray[i] ^ expectedBytes[i];
  }
  return result === 0;
}

/**
 * Resend sends webhooks via Svix. The signing secret is base64-encoded with
 * one of the supported prefixes for symmetric HMAC verification:
 *   - `whsec_<base64>` — Resend's documented format
 *   - `whsecret_v1_<base64>` — variant used by some Svix-issued rotated
 *     secrets; identical HMAC-SHA256 algorithm
 *
 * Asymmetric prefixes (`whsk_`, `whpk_`) are intentionally NOT supported:
 * importing their base64-decoded bytes as an HMAC key would let an attacker
 * submit a forged public-key prefix and pass verification. If Resend ever
 * rotates to ed25519, add a separate verifier branch here that branches on
 * the prefix and imports the key as ed25519 instead of HMAC.
 *
 * The HMAC key is the base64-decoded portion after stripping the prefix.
 * Signed content is `${svix_id}.${svix_timestamp}.${rawBody}`. The
 * `svix-signature` header is space-delimited `v1,<base64>` entries.
 *
 * This differs from the existing `verifySvixSignature` (used by the Clerk
 * handler) because Resend follows the canonical Svix spec exactly; Clerk
 * uses a non-standard convention that the existing helper matches. Keep
 * both — do not refactor Clerk's handler here.
 */
const SUPPORTED_HMAC_SECRET_PREFIXES = ["whsec_", "whsecret_v1_"] as const;

async function verifyResendSvixSignature(
  secret: string,
  body: string,
  svixId: string,
  svixTimestamp: string,
  svixSignature: string
): Promise<boolean> {
  let keyBase64 = secret;
  for (const prefix of SUPPORTED_HMAC_SECRET_PREFIXES) {
    if (secret.startsWith(prefix)) {
      keyBase64 = secret.slice(prefix.length);
      break;
    }
  }
  let keyView: Uint8Array<ArrayBuffer>;
  try {
    const binary = atob(keyBase64);
    const buffer = new ArrayBuffer(binary.length);
    const view = new Uint8Array(buffer);
    for (let i = 0; i < binary.length; i++) {
      view[i] = binary.charCodeAt(i);
    }
    keyView = view;
  } catch {
    return false;
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    keyView,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signedContent = encoder.encode(`${svixId}.${svixTimestamp}.${body}`);
  const sigBuffer = await crypto.subtle.sign("HMAC", key, signedContent);
  const sigArray = new Uint8Array(sigBuffer);

  const expected = btoa(String.fromCharCode(...sigArray));
  const candidates = svixSignature.split(" ").filter((part) => part.startsWith("v1,"));
  for (const candidate of candidates) {
    const candidateBytes = candidate.slice("v1,".length);
    if (candidateBytes.length !== expected.length) continue;

    let mismatch = 0;
    for (let i = 0; i < expected.length; i++) {
      mismatch |= expected.charCodeAt(i) ^ candidateBytes.charCodeAt(i);
    }
    if (mismatch === 0) return true;
  }
  return false;
}

function domainFromEmail(email: string): string {
  const at = email.lastIndexOf("@");
  return at === -1 ? "" : email.slice(at + 1).toLowerCase();
}

function parseCreatedAtToEpoch(createdAt: string | undefined, fallback: number): number {
  if (!createdAt) return fallback;
  const ms = Date.parse(createdAt);
  return Number.isFinite(ms) ? ms : fallback;
}

type ResendWebhookEvent = {
  type: string;
  created_at?: string;
  data: Record<string, unknown>;
};

export const httpPostResendWebhook = httpAction(async (ctx, request) => {
  const RESEND_WEBHOOK_SECRET = env.RESEND_WEBHOOK_SECRET;

  if (!RESEND_WEBHOOK_SECRET) {
    console.error("RESEND_WEBHOOK_SECRET is not configured");
    return new Response(JSON.stringify({ error: "Webhook not configured" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  const body = await request.text();
  const svixId = request.headers.get("svix-id") ?? "";
  const svixTimestamp = request.headers.get("svix-timestamp") ?? "";
  const svixSignature = request.headers.get("svix-signature") ?? "";

  if (!svixId || !svixTimestamp || !svixSignature) {
    return new Response(JSON.stringify({ error: "Missing Svix headers" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const timestampMs = parseInt(svixTimestamp, 10) * 1000;
  if (!Number.isFinite(timestampMs) || Math.abs(Date.now() - timestampMs) > 300_000) {
    return new Response(JSON.stringify({ error: "Webhook timestamp too old" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const valid = await verifyResendSvixSignature(
    RESEND_WEBHOOK_SECRET,
    body,
    svixId,
    svixTimestamp,
    svixSignature
  );
  if (!valid) {
    return new Response(JSON.stringify({ error: "Invalid signature" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  let event: ResendWebhookEvent;
  try {
    event = JSON.parse(body) as ResendWebhookEvent;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON payload" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const receivedAt = Date.now();
  const occurredAt = parseCreatedAtToEpoch(event.created_at, receivedAt);
  const eventType = event.type;
  const data = event.data ?? {};

  switch (eventType) {
    case "suppression.added": {
      const origin = data.origin;
      const email = data.email;
      if (typeof email !== "string" || typeof origin !== "string") {
        console.warn("resend webhook: suppression.added missing email/origin", { eventType });
        return new Response(null, { status: 200 });
      }
      const kind =
        origin === "bounce" ? "bounce" : origin === "complaint" ? "complaint" : "unsubscribe";
      const suppressionId = typeof data.id === "string" ? data.id : "unknown";
      await ctx.runMutation(internal.mutations.suppressionEvents.upsertSuppressionEvent, {
        kind,
        email,
        domain: domainFromEmail(email),
        resendId: `suppress:${suppressionId}`,
        reason: origin,
        receivedAt,
        occurredAt,
        audienceId: typeof data.source_id === "string" ? data.source_id : undefined,
        raw: event,
      });
      break;
    }
    case "email.bounced": {
      const recipients = Array.isArray(data.to) ? (data.to as string[]) : [];
      const emailId = typeof data.email_id === "string" ? data.email_id : "unknown";
      const bounce = (data.bounce ?? {}) as { type?: string; message?: string };
      if (recipients.length === 0) {
        console.warn("resend webhook: email.bounced without recipients", { eventType });
        return new Response(null, { status: 200 });
      }
      for (const email of recipients) {
        await ctx.runMutation(internal.mutations.suppressionEvents.upsertSuppressionEvent, {
          kind: "bounce",
          email,
          domain: domainFromEmail(email),
          resendId: `event:${emailId}:${email}`,
          bounceType: bounce.type,
          reason: bounce.message,
          receivedAt,
          occurredAt,
          raw: event,
        });
      }
      break;
    }
    case "email.complained": {
      const recipients = Array.isArray(data.to) ? (data.to as string[]) : [];
      const emailId = typeof data.email_id === "string" ? data.email_id : "unknown";
      if (recipients.length === 0) {
        console.warn("resend webhook: email.complained without recipients", { eventType });
        return new Response(null, { status: 200 });
      }
      for (const email of recipients) {
        await ctx.runMutation(internal.mutations.suppressionEvents.upsertSuppressionEvent, {
          kind: "complaint",
          email,
          domain: domainFromEmail(email),
          resendId: `event:${emailId}:${email}`,
          reason: "Marked as spam",
          receivedAt,
          occurredAt,
          raw: event,
        });
      }
      break;
    }
    case "email.suppressed": {
      const recipients = Array.isArray(data.to) ? (data.to as string[]) : [];
      const emailId = typeof data.email_id === "string" ? data.email_id : "unknown";
      const suppressed = (data.suppressed ?? {}) as { type?: string; message?: string };
      if (recipients.length === 0) {
        console.warn("resend webhook: email.suppressed without recipients", { eventType });
        return new Response(null, { status: 200 });
      }
      for (const email of recipients) {
        await ctx.runMutation(internal.mutations.suppressionEvents.upsertSuppressionEvent, {
          kind: "bounce",
          email,
          domain: domainFromEmail(email),
          resendId: `event:${emailId}:${email}`,
          bounceType: suppressed.type,
          reason: suppressed.message,
          receivedAt,
          occurredAt,
          raw: event,
        });
      }
      break;
    }
    case "suppression.removed":
      console.log("resend webhook: suppression.removed acknowledged (reconcile cron handles removal)", {
        eventType,
      });
      break;
    default:
      console.log("resend webhook: ignored event", eventType);
  }

  return new Response(null, { status: 200 });
});

http.route({
  path: "/resend/webhook",
  method: "POST",
  handler: httpPostResendWebhook,
});

export const httpClerkWebhook = httpAction(async (ctx, request) => {
  const CLERK_WEBHOOK_SECRET = process.env.CLERK_WEBHOOK_SECRET;

  if (!CLERK_WEBHOOK_SECRET) {
    console.error("CLERK_WEBHOOK_SECRET is not configured");
    return new Response(JSON.stringify({ error: "Webhook not configured" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  const payloadString = await request.text();
  const svixId = request.headers.get("svix-id") ?? "";
  const svixTimestamp = request.headers.get("svix-timestamp") ?? "";
  const svixSignature = request.headers.get("svix-signature") ?? "";

  if (!svixId || !svixTimestamp || !svixSignature) {
    return new Response(JSON.stringify({ error: "Missing Svix headers" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const timestampAge = Math.abs(Date.now() - parseInt(svixTimestamp, 10) * 1000);
  if (timestampAge > 300000) {
    return new Response(JSON.stringify({ error: "Webhook timestamp too old" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const isValid = await verifySvixSignature(
    CLERK_WEBHOOK_SECRET,
    payloadString,
    svixTimestamp,
    svixSignature
  );

  if (!isValid) {
    return new Response(JSON.stringify({ error: "Invalid signature" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const body = JSON.parse(payloadString);
  const eventType = body.type;
  const eventData = body.data;

  if (!eventData || !eventData.id) {
    return new Response(JSON.stringify({ error: "Invalid webhook payload" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  switch (eventType) {
    case "user.created": {
      const emailAddress = eventData.email_addresses?.[0]?.email_address;
      if (emailAddress) {
        await ctx.runAction(internal.instructors.linkClerkUserToInstructor, {
          userId: eventData.id,
          email: emailAddress,
        });
        // PR 12 PR 3: also claim any matching `adminOnboardings` row by
        // email. We deliberately use a separate internal mutation (not
        // the `linkClerkUserToInstructor` action) so the claim logic is
        // owned by the onboarding module and the audit log entry
        // identifies itself as `student_claim_onboarding` instead of the
        // generic instructor link. Idempotent — a second `user.created`
        // for the same Clerk userId matches zero rows and exits cleanly.
        await ctx.runMutation(internal.adminOnboarding.claimOnboardingByEmail, {
          email: emailAddress,
          clerkUserId: eventData.id,
        });
      }
      break;
    }
    case "user.deleted": {
      await ctx.runAction(internal.instructors.unlinkClerkUserFromInstructor, {
        userId: eventData.id,
      });
      break;
    }
    default:
      console.log("Ignored Clerk webhook event", eventType);
  }

  return new Response(null, { status: 200 });
});

http.route({
  path: "/webhooks/clerk",
  method: "POST",
  handler: httpClerkWebhook,
});

export const httpGetGuestSessionPacks = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const guestPacks = await ctx.runQuery(internal.migrationQueries.getGuestSessionPacksForMigration);

  return new Response(JSON.stringify({ packs: guestPacks }), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/internal/guest-session-packs",
  method: "GET",
  handler: httpGetGuestSessionPacks,
});

export const httpLinkSessionPacksByEmail = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let clerkUserId: string, email: string;
  try {
    ({ clerkUserId, email } = await request.json());
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Presence validation
  if (!clerkUserId || typeof clerkUserId !== "string" || !clerkUserId.trim()) {
    return new Response(JSON.stringify({ error: "Missing or empty clerkUserId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!email || typeof email !== "string" || !email.trim()) {
    return new Response(JSON.stringify({ error: "Missing or empty email" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runMutation(internal.sessionPacks.linkSessionPacksByEmail, {
      clerkUserId: clerkUserId.trim(),
      email: email.trim().toLowerCase(),
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

export const httpLinkSeatReservationsByEmail = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let clerkUserId: string, email: string;
  try {
    ({ clerkUserId, email } = await request.json());
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Presence validation
  if (!clerkUserId || typeof clerkUserId !== "string" || !clerkUserId.trim()) {
    return new Response(JSON.stringify({ error: "Missing or empty clerkUserId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!email || typeof email !== "string" || !email.trim()) {
    return new Response(JSON.stringify({ error: "Missing or empty email" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runMutation(internal.seatReservations.linkSeatReservationsByEmail, {
      clerkUserId: clerkUserId.trim(),
      email: email.trim().toLowerCase(),
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

export const httpLinkWorkspacesByEmail = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let clerkUserId: string, email: string;
  try {
    ({ clerkUserId, email } = await request.json());
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Presence validation
  if (!clerkUserId || typeof clerkUserId !== "string" || !clerkUserId.trim()) {
    return new Response(JSON.stringify({ error: "Missing or empty clerkUserId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!email || typeof email !== "string" || !email.trim()) {
    return new Response(JSON.stringify({ error: "Missing or empty email" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runMutation(internal.workspaces.linkWorkspacesByEmail, {
      clerkUserId: clerkUserId.trim(),
      email: email.trim().toLowerCase(),
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

http.route({
  path: "/internal/link-session-packs",
  method: "POST",
  handler: httpLinkSessionPacksByEmail,
});

http.route({
  path: "/internal/link-seat-reservations",
  method: "POST",
  handler: httpLinkSeatReservationsByEmail,
});

http.route({
  path: "/internal/link-workspaces",
  method: "POST",
  handler: httpLinkWorkspacesByEmail,
});

/**
 * PR-B (Issue 3): bearer-auth endpoints that back
 * `apps/web/inngest/functions/clerk-user-linking.ts`. After
 * `convex/studentInvitations.ts` closed the user-facing gates on
 * `listStudentInvitations` / `updateStudentInvitationStatus`, the
 * `clerk/user.created` Inngest function (which authenticates with
 * `CONVEX_HTTP_KEY`, no Clerk user identity) can no longer call
 * the public mutations directly. These endpoints authenticate the
 * same way as the existing `/internal/link-*` family and dispatch
 * to internals `studentInvitations.findPendingStudentInvitationByEmailInternal`
 * and `studentInvitations.acceptStudentInvitationByIdInternal`.
 */
export const httpListPendingStudentInvitationsByEmail = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let email: string;
  try {
    ({ email } = (await request.json()) as { email: string });
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!email || typeof email !== "string") {
    return new Response(JSON.stringify({ error: "Missing or invalid email" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const invitation = await ctx.runQuery(
      internal.studentInvitations.findPendingStudentInvitationByEmailInternal,
      { email }
    );
    return new Response(JSON.stringify({ invitation }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

export const httpAcceptStudentInvitationById = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let invitationId: string;
  let clerkUserId: string | undefined;
  try {
    const body = (await request.json()) as {
      invitationId?: unknown;
      clerkUserId?: unknown;
    };
    invitationId = typeof body.invitationId === "string" ? body.invitationId : "";
    clerkUserId =
      typeof body.clerkUserId === "string" && body.clerkUserId.trim()
        ? body.clerkUserId.trim()
        : undefined;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!invitationId || typeof invitationId !== "string") {
    return new Response(JSON.stringify({ error: "Missing or invalid invitationId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runMutation(
      internal.studentInvitations.acceptStudentInvitationByIdInternal,
      {
        invitationId: invitationId as Id<"studentInvitations">,
        ...(clerkUserId ? { clerkUserId } : {}),
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

http.route({
  path: "/internal/student-invitations/list-pending-by-email",
  method: "POST",
  handler: httpListPendingStudentInvitationsByEmail,
});

http.route({
  path: "/internal/student-invitations/accept-by-id",
  method: "POST",
  handler: httpAcceptStudentInvitationById,
});

/**
 * R14: bearer-auth HTTP endpoints for the secret-removal migration.
 * Each replaces a public action that previously required a `secret` arg
 * authenticated against a shared secret in both environments. Callers now
 * authenticate with the `CONVEX_HTTP_KEY` bearer header. The legacy
 * public actions were deleted after the WIDEN phase confirmed zero
 * remaining callers (PRs #669–#675).
 */

export const httpCreateInstructorForClerkUser = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let userId: string,
    email: string | undefined,
    name: string | undefined,
    instructorId: string | undefined;
  /**
   * Greptile P1 (fifteenth pass, follow-up): callers decide whether
   * to preserve elevated roles. Webhook-driven callers (Inngest
   * clerk-user-instructor-lifecycle, Clerk webhook handler) leave
   * this unset (defaults to false -> honor an explicit Clerk
   * demotion). The /api/instructor/sync-role self-heal passes true
   * because the JWT-driven claim is a best-effort reconciliation,
   * not an instruction to demote someone. The endpoint contract
   * remains backward-compatible -- existing callers that omit this
   * body field get the previous (pre-thirteenth-pass) behavior.
   */
  let enforceElevatedPreservation: boolean | undefined;
  try {
    ({
      userId,
      email,
      name,
      instructorId,
      enforceElevatedPreservation,
    } = await request.json());
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!userId || typeof userId !== "string") {
    return new Response(JSON.stringify({ error: "Missing or invalid userId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (
    enforceElevatedPreservation !== undefined &&
    typeof enforceElevatedPreservation !== "boolean"
  ) {
    return new Response(
      JSON.stringify({
        error: `enforceElevatedPreservation, if provided, must be a boolean; got "${typeof enforceElevatedPreservation}"`,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  try {
    const result = await ctx.runAction(
      internal.instructors.createInstructorForClerkUserInternal,
      {
        userId,
        email,
        name,
        instructorId: instructorId ? (instructorId as Id<"instructors">) : undefined,
        actorId: "platform-server",
        actorRole: "system",
        enforceElevatedPreservation,
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

export const httpDeactivateInstructorByUserId = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let userId: string;
  try {
    ({ userId } = await request.json());
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!userId || typeof userId !== "string") {
    return new Response(JSON.stringify({ error: "Missing or invalid userId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runAction(
      internal.instructors.deactivateInstructorByUserIdInternal,
      {
        userId,
        actorId: "platform-server",
        actorRole: "system",
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

export const httpServerVerifiedSetUserRole = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let userId: string, role: "student" | "instructor" | "admin" | "video_editor";
  try {
    ({ userId, role } = await request.json());
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!userId || typeof userId !== "string") {
    return new Response(JSON.stringify({ error: "Missing or invalid userId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (role !== "student" && role !== "instructor" && role !== "admin" && role !== "video_editor") {
    return new Response(JSON.stringify({ error: "Invalid role" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  /**
   * Greptile P1 (eighth pass, follow-up): this endpoint is intentionally
   * UNCONDITIONAL. It backs:
   *   - Marketing's `AuthDrivenInvalidator` role-sync
   *     (`/api/auth/sync -> /users/set-role`) which propagates
   *     Clerk-side admin -> student demotions into Convex; if we
   *     refused demotions here, an admin demoted in Clerk would
   *     keep their Convex admin role silently.
   *   - Admin-self-elevation paths (`apps/platform/app/api/admin/instructors/upload`,
   *     `backfill-images`) that call `setUserRoleTrusted` with
   *     `role: "admin"` for a freshly-onboarded admin.
   *   - The legacy repair script (`apps/platform/scripts/claim-instructor-role.mts`)
   *     which uses `/users/ops-set-role` instead -- a SEPARATE
   *     endpoint below, so the elevated-preservation guard does not
   *     break the marketing demotion path.
   *
   * Do NOT add elevated-preservation here; do so in
   * `httpOpsRepairSetUserRole` instead.
   */
  try {
    const result = await ctx.runMutation(internal.users.setUserRoleTrusted, {
      userId,
      role,
      actorId: "platform-server",
      actorRole: "system",
      audit: {
        action: "set_user_role_http",
        targetType: "user",
        targetId: userId,
        details: `Role set to ${role} via HTTP bearer-auth endpoint`,
      },
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

/**
 * Greptile P1 (eighth pass, follow-up): a separate ops-only role write
 * surface used by `apps/platform/scripts/claim-instructor-role.mts` to
 * repair a previously-missed role stamping. Distinct from
 * `/users/set-role` so the elevated-preservation guard does not break
 * marketing's auth-sync demotion path (also at `/users/set-role`).
 *
 * Three refusals:
 *   1. `userId` must be Clerk-shaped (`user_...`) -- defense-in-depth
 *      against operator typos that would silently overwrite a
 *      placeholder row.
 *   2. `role` is restricted to `student | instructor | video_editor`
 *      (NOT `admin`). Admin elevation goes through
 *      `apps/platform/app/api/admin/convex/seed-role` instead.
 *   3. Refuses to overwrite an existing elevated role
 *      (`admin | video_editor | support`) with a lower one. An
 *      admin who is currently admin must not be silently demoted by
 *      a misrun script. Elevated -> elevated writes are accepted.
 *
 * Greptile's specific concern (P1 security, eighth pass): Marketing
 * uses `/users/set-role` for admin -> student demotions on
 * AuthDrivenInvalidator sync. Putting the elevated-preservation
 * guard on THAT endpoint created a path where removing admin
 * access in Clerk no longer removed that access in Convex. The
 * guard here is scoped to the legacy repair path only.
 */
/**
 * Greptile P1 (ninth pass, follow-up): parse the tagged error that
 * `setUserRoleTrusted` throws when `enforceElevatedPreservation` refuses
 * the write. The mutation boundary is the only thing visible; the check
 * + `db.patch` happen inside a single Convex transaction so an admin
 * grant committed concurrently cannot be silently overwritten.
 */
function isPreservedElevatedError(message: string): {
  currentRole: string;
  requestedRole: string;
} | null {
  const prefix = "ELEVATED_ROLE_PRESERVED:";
  if (!message.startsWith(prefix)) return null;
  try {
    return JSON.parse(message.slice(prefix.length)) as {
      currentRole: string;
      requestedRole: string;
    };
  } catch {
    return null;
  }
}

/**
 * Greptile P1 (tenth pass, follow-up): the insert path needs an email
 * because `users.email` is a required string in the schema. The
 * mutation throws this tagged error when neither caller-supplied
 * email nor auth-identity email is available. The httpAction
 * translates to a 400 with explicit guidance so the operator can
 * surface a clear UI message.
 */
function isMissingEmailRequired(message: string): boolean {
  return message.startsWith("MISSING_EMAIL_REQUIRED:");
}

/**
 * Greptile P1 (twenty-first pass): the insert path refuses to
 * create a competing users row when the supplied email is already
 * owned by a different (userId, clerkId) pair. Parse the tagged
 * error so the HTTP layer can return a structured 409 with both
 * the attempted and existing identity, instead of a generic 500.
 */
function isEmailBelongsToAnotherError(
  message: string,
):
  | {
      attemptedUserId: string;
      attemptedEmail: string;
      existingUserId: string | null;
      existingClerkId: string | null;
      existingRole: string | null;
    }
  | null {
  const prefix = "EMAIL_BELONGS_TO_ANOTHER_USER:";
  if (!message.startsWith(prefix)) return null;
  try {
    return JSON.parse(message.slice(prefix.length)) as {
      attemptedUserId: string;
      attemptedEmail: string;
      existingUserId: string | null;
      existingClerkId: string | null;
      existingRole: string | null;
    };
  } catch {
    return null;
  }
}

export const httpOpsRepairSetUserRole = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const OPS_ALLOWED_ROLES = new Set(["student", "instructor", "video_editor"]);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const { userId } = (body ?? {}) as { userId?: unknown };
  const { role } = (body ?? {}) as { role?: unknown };
  // Greptile P1 (tenth pass): accept `email` from the request body so
  // the repair script can synthesize the users row from a Clerk user
  // with no prior Convex presence. Schema requires `users.email`
  // (v.string()). Email is optional -- when missing the mutation's
  // identity-fallback handles it; when missing AND no identity, the
  // mutation throws MISSING_EMAIL_REQUIRED which we map below.
  const { email } = (body ?? {}) as { email?: unknown };
  if (typeof userId !== "string" || !userId.startsWith("user_")) {
    return new Response(
      JSON.stringify({
        error: `userId is required and must start with "user_"; got "${typeof userId === "string" ? userId.slice(0, 12) : "(non-string)"}..."`,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }
  if (typeof role !== "string" || !OPS_ALLOWED_ROLES.has(role)) {
    return new Response(
      JSON.stringify({
        error: `role is required and must be one of ${Array.from(OPS_ALLOWED_ROLES).join(", ")}; got "${typeof role === "string" ? role : "(non-string)"}"`,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }
  if (email !== undefined && typeof email !== "string") {
    return new Response(
      JSON.stringify({
        error: `email, if provided, must be a string; got "${typeof email}"`,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  try {
    // `enforceElevatedPreservation: true` makes setUserRoleTrusted do
    // the elevated check + write inside a single Convex transaction,
    // closing the TOCTOU window that Greptile's P1 (ninth pass) flagged
    // on the previous `runQuery` + `runMutation` shape. If an admin grant
    // commits between the httpAction dispatch and this mutation, it
    // either commits BEFORE the mutation (the mutation sees the new admin
    // role and refuses the write -- 409) or AFTER the mutation (the patch
    // has already landed, but the next admin grant will overwrite it
    // intentionally through `/users/set-role` which is unconditional --
    // the expected, documented behavior).
    const result = await ctx.runMutation(internal.users.setUserRoleTrusted, {
      userId,
      role: role as "student" | "instructor" | "video_editor",
      actorId: "ops-script",
      actorRole: "system",
      enforceElevatedPreservation: true,
      email: typeof email === "string" ? email : undefined,
      audit: {
        action: "ops_repair_set_role",
        targetType: "user",
        targetId: userId,
        details: `Ops script set role to ${role}`,
        metadata: { source: "claim-instructor-role.mts" },
      },
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isMissingEmailRequired(message)) {
      return new Response(
        JSON.stringify({
          error:
            "users.email is required to create a new users row. Either (a) supply email in the request body -- the ops script does this from the Clerk user lookup -- or (b) run /users/sync-clerk-profile first to attach an identity email, then retry.",
          code: "missing-email",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const preserved = isPreservedElevatedError(message);
    if (preserved) {
      return new Response(
        JSON.stringify({
          error: `Refusing to overwrite elevated role "${preserved.currentRole}" with "${preserved.requestedRole}"`,
          preserved: true,
          currentRole: preserved.currentRole,
          requestedRole: preserved.requestedRole,
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    }
    const conflictingEmail = isEmailBelongsToAnotherError(message);
    if (conflictingEmail) {
      // Greptile P1 (twenty-first pass): the insert path refuses to
      // create a competing users row when the supplied email is
      // already owned by a different (userId, clerkId) pair.
      // Surface a 409 with both identities so the operator can see
      // what they collided with and decide whether to merge, re-link,
      // or leave for manual reconciliation.
      return new Response(
        JSON.stringify({
          error: `Refusing to create a users row for "${conflictingEmail.attemptedUserId}" at email "${conflictingEmail.attemptedEmail}": that email is already linked to user "${conflictingEmail.existingUserId ?? "(none)"}" (clerk "${conflictingEmail.existingClerkId ?? "(none)"}", role "${conflictingEmail.existingRole ?? "(none)"}"). Reconcile before retrying.`,
          code: "email-belongs-to-another",
          attempted: {
            userId: conflictingEmail.attemptedUserId,
            email: conflictingEmail.attemptedEmail,
          },
          existing: {
            userId: conflictingEmail.existingUserId,
            clerkId: conflictingEmail.existingClerkId,
            role: conflictingEmail.existingRole,
          },
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

export const httpServerVerifiedSetUserClerkId = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let userId: string, clerkId: string;
  try {
    ({ userId, clerkId } = await request.json());
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!userId || typeof userId !== "string") {
    return new Response(JSON.stringify({ error: "Missing or invalid userId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!clerkId || typeof clerkId !== "string") {
    return new Response(JSON.stringify({ error: "Missing or invalid clerkId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runMutation(internal.users.setUserClerkId, {
      userId,
      clerkId,
      actorId: "platform-server",
      actorRole: "system",
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

export const httpServerVerifiedSyncClerkProfile = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!body || typeof body !== "object") {
    return new Response(JSON.stringify({ error: "Invalid request body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const { clerkUserId, email, firstName, lastName } = body as Record<string, unknown>;
  if (typeof clerkUserId !== "string" || clerkUserId.trim().length === 0) {
    return new Response(JSON.stringify({ error: "Missing or invalid clerkUserId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (typeof email !== "string" || !email.includes("@") || email.trim().length === 0) {
    return new Response(JSON.stringify({ error: "Missing or invalid email" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (firstName !== null && typeof firstName !== "string") {
    return new Response(JSON.stringify({ error: "Invalid firstName" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (lastName !== null && typeof lastName !== "string") {
    return new Response(JSON.stringify({ error: "Invalid lastName" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const result = await ctx.runMutation(internal.users.syncClerkProfile, {
    clerkUserId: clerkUserId.trim(),
    email: email.trim().toLowerCase(),
    firstName,
    lastName,
  });
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

/**
 * Greptile P1 #2 (PR #904): atomic first-time admin bootstrap.
 *
 * The seed-role HTTP route (`apps/platform/app/api/admin/convex/seed-role/route.ts`)
 * calls this single endpoint. The atomicity lives in
 * `internal.users.bootstrapAdminRoleOnce`; this endpoint is just a
 * bearer-auth shim that surfaces precondition violations as 409
 * Conflict (vs. 500) and shape errors as 400 Bad Request.
 *
 * Authentication: CONVEX_HTTP_KEY bearer header (same as the rest of
 * the server-verified HTTP surface).
 */
export const httpBootstrapAdminRole = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let userId: string, actorId: string | undefined, email: string | undefined;
  try {
    ({ userId, actorId, email } = await request.json());
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!userId || typeof userId !== "string") {
    return new Response(JSON.stringify({ error: "Missing or invalid userId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  // Greptile P1 #10 (PR #904): require a non-empty email so the
  // bootstrap row matches the `by_email` lookup the Clerk webhook
  // sync uses. The HTTP route resolves it from the Clerk Backend
  // API; if it can't, it never calls this endpoint.
  if (!email || typeof email !== "string" || email.trim() === "") {
    return new Response(
      JSON.stringify({ error: "Missing or invalid email; cannot bootstrap admin role without a resolvable Clerk email" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  try {
    const result = await ctx.runMutation(internal.users.bootstrapAdminRoleOnce, {
      userId,
      actorId: typeof actorId === "string" && actorId ? actorId : undefined,
      email: email.trim().toLowerCase(),
    });
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Precondition violations (existing row OR missing email) → 409.
    const status = message.startsWith("Refusing bootstrap") ? 409 : 500;
    return new Response(JSON.stringify({ error: message }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }
});

http.route({
  path: "/instructors/create-for-clerk-user",
  method: "POST",
  handler: httpCreateInstructorForClerkUser,
});

http.route({
  path: "/instructors/deactivate-by-user-id",
  method: "POST",
  handler: httpDeactivateInstructorByUserId,
});

http.route({
  path: "/users/set-role",
  method: "POST",
  handler: httpServerVerifiedSetUserRole,
});

http.route({
  path: "/users/ops-set-role",
  method: "POST",
  handler: httpOpsRepairSetUserRole,
});

http.route({
  path: "/users/bootstrap-admin-role",
  method: "POST",
  handler: httpBootstrapAdminRole,
});

http.route({
  path: "/users/set-clerk-id",
  method: "POST",
  handler: httpServerVerifiedSetUserClerkId,
});

http.route({
  path: "/users/sync-clerk-profile",
  method: "POST",
  handler: httpServerVerifiedSyncClerkProfile,
});

/**
 * PR B: bearer-auth HTTP endpoints for the admin-onboarding flow. Each
 * replaces a public action that previously required a `secret` arg
 * authenticated against a shared secret in both environments. Callers
 * (Inngest workers, the two admin-onboarding API routes that mark-failed
 * outside the Clerk session) now authenticate with the `CONVEX_HTTP_KEY`
 * bearer header. The legacy public actions were deleted after the WIDEN
 * phase confirmed zero remaining callers (PR #670 widened, PR #671
 * deleted the wrappers).
 *
 * Audit rows: the 4 write endpoints (`append-timeline`, `mark-email-sent`,
 * `release-placeholder`, `release-placeholder-batch`) all converge on
 * internal mutations that write their own `auditLogs` row at the end of
 * the handler — see the audit calls added in `convex/adminOnboarding.ts`
 * alongside the existing internals. The HTTP layer does not pass audit
 * metadata; the actor is always `platform-server`/`system` because the
 * caller is a server-side worker, not a logged-in admin (admin UI paths
 * still go through `convex.mutation(api.adminOnboarding.*)` with a Clerk
 * session).
 */

const httpGetAdminOnboarding = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let id: string;
  try {
    ({ id } = await request.json());
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!id || typeof id !== "string") {
    return new Response(JSON.stringify({ error: "Missing or invalid id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runQuery(
      internal.adminOnboarding.getAdminOnboardingInternal,
      { id: id as Id<"adminOnboardings"> }
    );
    return new Response(JSON.stringify(result ?? null), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

const httpListAdminOnboardings = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let status: "queued" | "processing" | "completed" | "failed" | "cancelled" | undefined;
  let emailSearch: string | undefined;
  let instructorSearch: string | undefined;
  let limit: number | undefined;
  try {
    const body = (await request.json()) ?? {};
    status = body.status;
    emailSearch = body.emailSearch;
    instructorSearch = body.instructorSearch;
    limit = body.limit;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (
    status !== undefined &&
    status !== "queued" &&
    status !== "processing" &&
    status !== "completed" &&
    status !== "failed" &&
    status !== "cancelled"
  ) {
    return new Response(JSON.stringify({ error: "status must be one of queued|processing|completed|failed|cancelled" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (limit !== undefined && (typeof limit !== "number" || limit < 0)) {
    return new Response(JSON.stringify({ error: "limit must be a non-negative number" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const rows = await ctx.runQuery(
      internal.adminOnboarding.listAdminOnboardingsInternal,
      { status, emailSearch, instructorSearch, limit }
    );
    return new Response(JSON.stringify({ rows }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

const httpGetInstructorContacts = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let instructorIds: string[];
  try {
    const body = (await request.json()) ?? {};
    instructorIds = body.instructorIds;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!Array.isArray(instructorIds) || instructorIds.length === 0) {
    return new Response(JSON.stringify({ error: "instructorIds must be a non-empty array" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const contacts = await ctx.runQuery(
      internal.adminOnboarding.getInstructorContactsInternal,
      { instructorIds: instructorIds as Id<"instructors">[] }
    );
    return new Response(JSON.stringify(contacts), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

const httpGetStaleOnboardings = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let cutoffMs: number;
  let paginationOpts: { numItems?: number; cursor?: string | null };
  try {
    const body = (await request.json()) ?? {};
    cutoffMs = body.cutoffMs;
    paginationOpts = body.paginationOpts;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (typeof cutoffMs !== "number") {
    return new Response(JSON.stringify({ error: "cutoffMs must be a number" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!paginationOpts || typeof paginationOpts !== "object") {
    return new Response(JSON.stringify({ error: "paginationOpts is required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const page = await ctx.runQuery(
      internal.adminOnboarding.getStaleOnboardingsInternal,
      { cutoffMs, paginationOpts }
    );
    return new Response(JSON.stringify(page), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

const httpAppendTimelineEntry = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) ?? {};
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (typeof body.onboardingId !== "string" || !body.onboardingId) {
    return new Response(JSON.stringify({ error: "Missing or invalid onboardingId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (typeof body.event !== "string" || !body.event) {
    return new Response(JSON.stringify({ error: "Missing or invalid event" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const entry = await ctx.runMutation(
      internal.adminOnboarding.appendTimelineEntry,
      {
        onboardingId: body.onboardingId as Id<"adminOnboardings">,
        event: body.event as any,
        actorUserId: typeof body.actorUserId === "string" ? body.actorUserId : undefined,
        details: typeof body.details === "string" ? body.details : undefined,
        emailsSentPatch: body.emailsSentPatch as any,
        expectedStatus: typeof body.expectedStatus === "string" ? body.expectedStatus : undefined,
        expectedAttemptCount: typeof body.expectedAttemptCount === "number" ? body.expectedAttemptCount : undefined,
      }
    );
    return new Response(JSON.stringify(entry), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

const httpMarkEmailSent = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) ?? {};
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (typeof body.onboardingId !== "string" || !body.onboardingId) {
    return new Response(JSON.stringify({ error: "Missing or invalid onboardingId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!body.recipient || typeof body.recipient !== "object") {
    return new Response(JSON.stringify({ error: "Missing or invalid recipient" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const entry = await ctx.runMutation(
      internal.adminOnboarding.markEmailSent,
      {
        onboardingId: body.onboardingId as Id<"adminOnboardings">,
        recipient: body.recipient as any,
        resendMessageId: typeof body.resendMessageId === "string" ? body.resendMessageId : undefined,
        skipped: typeof body.skipped === "boolean" ? body.skipped : undefined,
        reason: typeof body.reason === "string" ? body.reason : undefined,
        actorUserId: typeof body.actorUserId === "string" ? body.actorUserId : undefined,
        expectedStatus: body.expectedStatus as any,
        expectedAttemptCount: typeof body.expectedAttemptCount === "number" ? body.expectedAttemptCount : undefined,
      }
    );
    return new Response(JSON.stringify(entry), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

const httpReleasePlaceholderInventory = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) ?? {};
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (typeof body.onboardingId !== "string" || !body.onboardingId) {
    return new Response(JSON.stringify({ error: "Missing or invalid onboardingId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runMutation(
      internal.adminOnboarding.releasePlaceholderInventoryInternal,
      {
        onboardingId: body.onboardingId as Id<"adminOnboardings">,
        actorUserId: typeof body.actorUserId === "string" ? body.actorUserId : undefined,
        details: typeof body.details === "string" ? body.details : undefined,
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

const httpReleasePlaceholderInventoryBatch = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) ?? {};
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!Array.isArray(body.onboardingIds) || body.onboardingIds.length === 0) {
    return new Response(JSON.stringify({ error: "onboardingIds must be a non-empty array" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (body.onboardingIds.length > 50) {
    return new Response(JSON.stringify({ error: "onboardingIds capped at 50 per batch" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runMutation(
      internal.adminOnboarding.releasePlaceholderInventoryBatchInternal,
      {
        onboardingIds: body.onboardingIds as Id<"adminOnboardings">[],
        actorUserId: typeof body.actorUserId === "string" ? body.actorUserId : undefined,
        details: typeof body.details === "string" ? body.details : undefined,
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

const httpStartCheckoutOnboarding = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(internal.adminOnboarding.startCheckoutOnboarding, args);
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/admin-onboarding/start-checkout",
  method: "POST",
  handler: httpStartCheckoutOnboarding,
});

/**
 * Webhook-driven Kajabi onboarding. Authenticated with `CONVEX_HTTP_KEY`
 * (the marketing webhook calls this after a successful inventory apply).
 * Commits the onboarding, then emits the existing
 * `admin/onboarding.completed` Inngest event so the email + tracking
 * pipeline runs unchanged.
 */
const httpKajabiPurchaseOnboarding = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) ?? {};
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const email = typeof body.email === "string" ? body.email : "";
  const instructorSlug =
    typeof body.instructorSlug === "string" ? body.instructorSlug : "";
  const externalPurchaseId =
    typeof body.externalPurchaseId === "string" ? body.externalPurchaseId : "";
  if (!email || !instructorSlug || !externalPurchaseId) {
    return new Response(
      JSON.stringify({
        error: "email, instructorSlug, and externalPurchaseId are required",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  try {
    const result = await ctx.runMutation(
      internal.adminOnboarding.onboardKajabiPurchase,
      {
        email,
        studentName:
          typeof body.studentName === "string" ? body.studentName : undefined,
        instructorSlug,
        sessionsPerInstructor:
          typeof body.sessionsPerInstructor === "number"
            ? body.sessionsPerInstructor
            : undefined,
        expiresAt:
          typeof body.expiresAt === "number" ? body.expiresAt : undefined,
        externalPurchaseId,
        legacyExternalPurchaseIds: Array.isArray(body.legacyExternalPurchaseIds)
          ? body.legacyExternalPurchaseIds.filter(
              (value): value is string => typeof value === "string" && value.length > 0
            )
          : undefined,
      }
    );

    const eventKey = env.INNGEST_EVENT_KEY;
    if (!eventKey) {
      throw new Error(
        "INNGEST_EVENT_KEY is not configured on the Convex deployment"
      );
    }
    const eventResponse = await fetch(
      `https://inn.gs/e/${encodeURIComponent(eventKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "admin/onboarding.completed",
          data: {
            onboardingId: result.onboardingId,
            attemptCount: result.attemptCount,
          },
        }),
      }
    );
    if (!eventResponse.ok) {
      throw new Error(
        `Inngest event emit failed (${eventResponse.status}): ${(
          await eventResponse.text()
        ).slice(0, 200)}`
      );
    }

    return new Response(JSON.stringify({ success: true, ...result }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

/**
 * Upsert a parsed Kajabi purchase confirmation from the Resend inbox poll.
 * Bearer-auth (`CONVEX_HTTP_KEY`) because the poll runs in the platform
 * Inngest worker. The mutation dedupes on the Resend email id and the Kajabi
 * purchase id, so re-polling is safe.
 */
const httpUpsertKajabiPurchaseInbox = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) ?? {};
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const required = [
    "resendEmailId",
    "fromAddress",
    "subject",
    "offerTitle",
    "rawText",
  ] as const;
  for (const key of required) {
    if (typeof body[key] !== "string" || (body[key] as string).length === 0) {
      return new Response(
        JSON.stringify({ error: `${key} is required` }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  const purchaseType =
    body.purchaseType === "one-on-one" ||
    body.purchaseType === "group" ||
    body.purchaseType === "unknown"
      ? body.purchaseType
      : "unknown";

  try {
    const result = await ctx.runMutation(
      internal.kajabiPurchaseInbox.upsertFromEmail,
      {
        resendEmailId: body.resendEmailId as string,
        resendThreadId:
          typeof body.resendThreadId === "string"
            ? body.resendThreadId
            : undefined,
        fromAddress: body.fromAddress as string,
        subject: body.subject as string,
        receivedAt:
          typeof body.receivedAt === "number" ? body.receivedAt : Date.now(),
        offerTitle: body.offerTitle as string,
        purchaseType,
        instructorName:
          typeof body.instructorName === "string"
            ? body.instructorName
            : undefined,
        studentName:
          typeof body.studentName === "string" ? body.studentName : undefined,
        studentEmail:
          typeof body.studentEmail === "string"
            ? body.studentEmail
            : undefined,
        kajabiPurchaseId:
          typeof body.kajabiPurchaseId === "string"
            ? body.kajabiPurchaseId
            : undefined,
        kajabiContactId:
          typeof body.kajabiContactId === "string"
            ? body.kajabiContactId
            : undefined,
        rawText: body.rawText as string,
      }
    );
    return new Response(JSON.stringify({ success: true, ...result }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

/**
 * Onboarding follow-up reminders: scan for due nudges and record sends.
 * Bearer-auth (`CONVEX_HTTP_KEY`) because the hourly cron runs in the
 * platform Inngest worker.
 */
const httpScanOnboardingFollowUps = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  try {
    const result = await ctx.runQuery(
      internal.onboardingFollowUps.scan,
      {}
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

const httpMarkOnboardingFollowUpSent = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) ?? {};
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (
    typeof body.dedupeKey !== "string" ||
    typeof body.onboardingId !== "string" ||
    typeof body.kind !== "string" ||
    typeof body.recipient !== "string"
  ) {
    return new Response(
      JSON.stringify({
        error: "dedupeKey, onboardingId, kind, and recipient are required",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  try {
    const result = await ctx.runMutation(
      internal.onboardingReminderReview.markSent,
      {
        dedupeKey: body.dedupeKey,
        onboardingId: body.onboardingId as Id<"adminOnboardings">,
        kind: body.kind as
          | "student_invite_48h"
          | "student_invite_5d"
          | "admin_stale_7d"
          | "instructor_review_3d",
        recipient: body.recipient,
        resendId:
          typeof body.resendId === "string" ? body.resendId : undefined,
        recipientName:
          typeof body.recipientName === "string" ? body.recipientName : undefined,
        recipientKind:
          body.recipientKind === "student" ||
          body.recipientKind === "instructor" ||
          body.recipientKind === "admin"
            ? body.recipientKind
            : undefined,
        subject:
          typeof body.subject === "string" ? body.subject : undefined,
        previewText:
          typeof body.previewText === "string" ? body.previewText : undefined,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

/**
 * Stage the nudges the worker just built. Nothing is sent from here; the rows
 * land as `pending_review` until an admin approves them.
 */
const httpEnqueueOnboardingFollowUps = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) ?? {};
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!Array.isArray(body.items)) {
    return new Response(JSON.stringify({ error: "items must be an array" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runMutation(
      internal.onboardingReminderReview.enqueue,
      {
        items: body.items as Array<{
          dedupeKey: string;
          onboardingId: Id<"adminOnboardings">;
          kind:
            | "student_invite_48h"
            | "student_invite_5d"
            | "admin_stale_7d"
            | "instructor_review_3d";
          recipient: string;
          recipientName?: string;
          recipientKind: "student" | "instructor" | "admin";
          subject: string;
          previewText: string;
          context: string;
          reason: string;
        }>,
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

/** Claim the batch the worker may send. Marks the rows `sending` atomically. */
const httpClaimOnboardingFollowUps = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) ?? {};
  } catch {
    body = {};
  }

  try {
    const items = await ctx.runMutation(
      internal.onboardingReminderReview.claim,
      { limit: typeof body.limit === "number" ? body.limit : undefined }
    );
    return new Response(JSON.stringify({ items }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

http.route({
  path: "/admin-onboarding/get",
  method: "POST",
  handler: httpGetAdminOnboarding,
});

http.route({
  path: "/kajabi-purchase-inbox/upsert",
  method: "POST",
  handler: httpUpsertKajabiPurchaseInbox,
});

http.route({
  path: "/onboarding-follow-ups/scan",
  method: "POST",
  handler: httpScanOnboardingFollowUps,
});

http.route({
  path: "/onboarding-follow-ups/mark-sent",
  method: "POST",
  handler: httpMarkOnboardingFollowUpSent,
});

http.route({
  path: "/onboarding-follow-ups/enqueue",
  method: "POST",
  handler: httpEnqueueOnboardingFollowUps,
});

http.route({
  path: "/onboarding-follow-ups/claim",
  method: "POST",
  handler: httpClaimOnboardingFollowUps,
});

http.route({
  path: "/admin-onboarding/kajabi-purchase",
  method: "POST",
  handler: httpKajabiPurchaseOnboarding,
});

http.route({
  path: "/admin-onboarding/list",
  method: "POST",
  handler: httpListAdminOnboardings,
});

http.route({
  path: "/admin-onboarding/instructor-contacts",
  method: "POST",
  handler: httpGetInstructorContacts,
});

http.route({
  path: "/admin-onboarding/stale",
  method: "POST",
  handler: httpGetStaleOnboardings,
});

http.route({
  path: "/admin-onboarding/append-timeline",
  method: "POST",
  handler: httpAppendTimelineEntry,
});

http.route({
  path: "/admin-onboarding/mark-email-sent",
  method: "POST",
  handler: httpMarkEmailSent,
});

http.route({
  path: "/admin-onboarding/release-placeholder",
  method: "POST",
  handler: httpReleasePlaceholderInventory,
});

http.route({
  path: "/admin-onboarding/release-placeholder-batch",
  method: "POST",
  handler: httpReleasePlaceholderInventoryBatch,
});

/**
 * Recording-transfer callback endpoints invoked by the Trigger.dev
 * task `transfer-daily-recording-to-b2` (see
 * `src/trigger/recording-transfer.ts`). All three share the same
 * auth model: the standard `CONVEX_HTTP_KEY` (already enforced by
 * `verifyAuth` above) PLUS an additional `X-Trigger-Callback-Secret`
 * header so a leaked Convex deploy key alone cannot be used to
 * forge a callback. The shared secret is
 * `CONVEX_TRIGGER_CALLBACK_SECRET` and is set identically on
 * both sides; this is the standard "two-key" pattern for
 * service-to-service callbacks.
 *
 * Why we don't put these in an `internalMutation`-only chain:
 * Trigger.dev runs in a different deployment than Convex and
 * cannot reach `ctx.runMutation` directly, so we accept HTTP and
 * forward into the internal mutation layer. The b2Key passed in
 * `attach-from-b2` is constrained to start with `recordings/` by
 * the mutation itself (defence in depth) so a forged callback
 * could not, for example, point `recordingUrl` at someone else's
 * B2 key.
 */

function verifyCallbackSecret(request: Request): boolean {
  const expected = process.env.CONVEX_TRIGGER_CALLBACK_SECRET;
  if (!expected) return false;
  const provided = request.headers.get("X-Trigger-Callback-Secret");
  if (provided === null) return false;
  // Constant-time-ish compare on equal-length byte arrays.
  // TextEncoder is the V8-safe replacement for `Buffer.from(string)`
  // — `Buffer` is not defined in the Convex isolate runtime and using
  // it here produced `ReferenceError: Buffer is not defined` on prod
  // (caught 2026-09-04 by a Tier-1 smoke test).
  const enc = new TextEncoder();
  const a = enc.encode(provided);
  const b = enc.encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

const httpAttachRecordingFromB2Upload = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const { sessionId, b2Key, durationSeconds, recordingId } = await request.json();
  if (typeof sessionId !== "string" || typeof b2Key !== "string") {
    return new Response(JSON.stringify({ error: "sessionId and b2Key are required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const result = await ctx.runMutation(internal.sessions.attachRecordingFromB2Upload, {
    sessionId: sessionId as any,
    b2Key,
    durationSeconds: typeof durationSeconds === "number" ? durationSeconds : undefined,
    recordingId: typeof recordingId === "string" ? recordingId : undefined,
  });
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpMarkRecordingTransferRetrying = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const { sessionId, attemptNumber } = await request.json();
  if (typeof sessionId !== "string" || typeof attemptNumber !== "number") {
    return new Response(JSON.stringify({ error: "sessionId and attemptNumber are required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const result = await ctx.runMutation(internal.sessions.markRecordingTransferRetrying, {
    sessionId: sessionId as any,
    attemptNumber,
  });
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpMarkRecordingTransferFailed = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const { sessionId, errorMessage, attempts } = await request.json();
  if (
    typeof sessionId !== "string" ||
    typeof errorMessage !== "string" ||
    typeof attempts !== "number"
  ) {
    return new Response(JSON.stringify({ error: "sessionId, errorMessage, and attempts are required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const result = await ctx.runMutation(internal.sessions.markRecordingTransferFailed, {
    sessionId: sessionId as any,
    errorMessage,
    attempts,
  });
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpMarkRecordingTransferFailedIfPending = httpAction(
  async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    if (!verifyCallbackSecret(request)) return unauthorizedResponse();
    const { sessionId, errorMessage, attempts } = await request.json();
    if (
      typeof sessionId !== "string" ||
      typeof errorMessage !== "string" ||
      typeof attempts !== "number"
    ) {
      return new Response(
        JSON.stringify({
          error: "sessionId, errorMessage, and attempts are required",
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
    const result = await ctx.runMutation(
      internal.sessions.markRecordingTransferFailedIfPending,
      {
        sessionId: sessionId as any,
        errorMessage,
        attempts,
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }
);

http.route({
  path: "/recording-transfer/attach-from-b2",
  method: "POST",
  handler: httpAttachRecordingFromB2Upload,
});

http.route({
  path: "/recording-transfer/mark-retrying",
  method: "POST",
  handler: httpMarkRecordingTransferRetrying,
});

http.route({
  path: "/recording-transfer/mark-failed",
  method: "POST",
  handler: httpMarkRecordingTransferFailed,
});

http.route({
  path: "/recording-transfer/mark-failed-if-pending",
  method: "POST",
  handler: httpMarkRecordingTransferFailedIfPending,
});

const httpMarkRecordingDailyCleanupRetrying = httpAction(
  async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    if (!verifyCallbackSecret(request)) return unauthorizedResponse();
    const { sessionId } = await request.json();
    if (typeof sessionId !== "string") {
      return new Response(JSON.stringify({ error: "sessionId is required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const result = await ctx.runMutation(
      internal.sessions.markRecordingDailyCleanupRetrying,
      {
        sessionId: sessionId as any,
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }
);

const httpMarkRecordingDailyCleanupDone = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const { sessionId } = await request.json();
  if (typeof sessionId !== "string") {
    return new Response(JSON.stringify({ error: "sessionId is required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const result = await ctx.runMutation(
    internal.sessions.markRecordingDailyCleanupDone,
    {
      sessionId: sessionId as any,
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpMarkRecordingDailyCleanupFailed = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const { sessionId, errorMessage } = await request.json();
  if (typeof sessionId !== "string" || typeof errorMessage !== "string") {
    return new Response(
      JSON.stringify({
        error: "sessionId and errorMessage are required",
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
  const result = await ctx.runMutation(
    internal.sessions.markRecordingDailyCleanupFailed,
    {
      sessionId: sessionId as any,
      errorMessage,
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/recording-transfer/mark-daily-cleanup-retrying",
  method: "POST",
  handler: httpMarkRecordingDailyCleanupRetrying,
});

http.route({
  path: "/recording-transfer/mark-daily-cleanup-done",
  method: "POST",
  handler: httpMarkRecordingDailyCleanupDone,
});

http.route({
  path: "/recording-transfer/mark-daily-cleanup-failed",
  method: "POST",
  handler: httpMarkRecordingDailyCleanupFailed,
});

/**
 * PR recording-ready-notifications (PR #1): HTTP callbacks for the
 * `notify-recording-ready` Trigger task. Follow the same two-key
 * auth pattern as the `/recording-transfer/*` routes above
 * (`verifyAuth` + `verifyCallbackSecret` from
 * `convex/http.ts:2187`).
 *
 * `enqueue` is the canonical ingress — both `attachRecordingFromB2Upload`
 * (via `chainNotifyRecordingReady` action) and any future
 * re-trigger from the admin sweep POST here. PR #1 only needs
 * `mark-ready-to-send` and `mark-failed`; `mark-sent` is wired up
 * here too so PR #2 lands as a single-module change.
 */
const httpEnqueueRecordingReady = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const body = await request.json();
  const sessionId = (body as { sessionId?: unknown }).sessionId;
  const recipientUserId = (body as { recipientUserId?: unknown })
    .recipientUserId;
  if (typeof sessionId !== "string" || typeof recipientUserId !== "string") {
    return new Response(
      JSON.stringify({ error: "sessionId and recipientUserId are required" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
  const result = await ctx.runMutation(
    internal.recordingReadyNotifications.enqueuePendingVisibility,
    {
      sessionId: sessionId as Id<"sessions">,
      recipientUserId,
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpMarkRecordingReadyToSend = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const body = await request.json();
  const notificationId = (body as { notificationId?: unknown }).notificationId;
  const workspaceId = (body as { workspaceId?: unknown }).workspaceId;
  if (typeof notificationId !== "string" || typeof workspaceId !== "string") {
    return new Response(
      JSON.stringify({ error: "notificationId and workspaceId are required" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
  const result = await ctx.runMutation(
    internal.recordingReadyNotifications.markReadyToSend,
    {
      notificationId: notificationId as Id<"recordingReadyNotifications">,
      workspaceId: workspaceId as Id<"workspaces">,
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpMarkRecordingReadySent = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const body = await request.json();
  const notificationId = (body as { notificationId?: unknown }).notificationId;
  const providerEmailId = (body as { providerEmailId?: unknown })
    .providerEmailId;
  if (typeof notificationId !== "string") {
    return new Response(
      JSON.stringify({ error: "notificationId is required" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
  const result = await ctx.runMutation(
    internal.recordingReadyNotifications.markSent,
    {
      notificationId: notificationId as Id<"recordingReadyNotifications">,
      providerEmailId:
        typeof providerEmailId === "string" ? providerEmailId : undefined,
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpMarkRecordingReadyFailed = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const body = await request.json();
  const notificationId = (body as { notificationId?: unknown }).notificationId;
  const deliveryError = (body as { deliveryError?: unknown }).deliveryError;
  if (typeof notificationId !== "string" || typeof deliveryError !== "string") {
    return new Response(
      JSON.stringify({ error: "notificationId and deliveryError are required" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
  const result = await ctx.runMutation(
    internal.recordingReadyNotifications.markFailed,
    {
      notificationId: notificationId as Id<"recordingReadyNotifications">,
      deliveryError,
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/recording-ready/enqueue",
  method: "POST",
  handler: httpEnqueueRecordingReady,
});

/**
 * PR #1: visibility-check endpoint called by the
 * `notify-recording-ready` Trigger task on each retry.
 * Returns the same shape the Trigger task consumes:
 * `{ visible, workspaceId?, reason }`.
 *
 * Two-key auth (matches the mark-* callbacks). Internal only.
 */
const httpCheckRecordingReadyVisibility = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const body = await request.json();
  const sessionId = (body as { sessionId?: unknown }).sessionId;
  const recipientUserId = (body as { recipientUserId?: unknown })
    .recipientUserId;
  if (typeof sessionId !== "string" || typeof recipientUserId !== "string") {
    return new Response(
      JSON.stringify({ error: "sessionId and recipientUserId are required" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
  const result = await ctx.runQuery(
    internal.sessions.getSessionVisibilityForStudentOwner,
    {
      sessionId: sessionId as Id<"sessions">,
      recipientUserId,
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/recording-ready/visibility",
  method: "POST",
  handler: httpCheckRecordingReadyVisibility,
});

http.route({
  path: "/recording-ready/mark-ready-to-send",
  method: "POST",
  handler: httpMarkRecordingReadyToSend,
});

http.route({
  path: "/recording-ready/mark-sent",
  method: "POST",
  handler: httpMarkRecordingReadySent,
});

http.route({
  path: "/recording-ready/mark-failed",
  method: "POST",
  handler: httpMarkRecordingReadyFailed,
});

/**
 * PR recording-ready-notifications (PR #2): called by the
 * `notify-recording-ready` Trigger task after the visibility
 * gate flips the row to `ready_to_send`. Returns the recipient
 * user's email, first name, the per-student
 * `recordingReadyEmail` preference (default `true` = opt-out),
 * and the resolved instructor name.
 *
 * Two-key auth (matches the rest of the `/recording-ready/*`
 * callbacks). The Trigger task uses the result to decide whether
 * to send through Resend and what the email body looks like.
 */
const httpGetRecipientInfoForRecordingReady = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  if (!verifyCallbackSecret(request)) return unauthorizedResponse();
  const body = await request.json();
  const notificationId = (body as { notificationId?: unknown })
    .notificationId;
  if (typeof notificationId !== "string") {
    return new Response(
      JSON.stringify({ error: "notificationId is required" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
  const result = await ctx.runQuery(
    internal.recordingReadyNotifications.getRecipientInfoForNotification,
    {
      notificationId: notificationId as Id<"recordingReadyNotifications">,
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/recording-ready/get-recipient-info",
  method: "POST",
  handler: httpGetRecipientInfoForRecordingReady,
});

/**
 * R12: recording-retention HTTP endpoints invoked by the
 * Trigger.dev schedules `cleanup-expired-call-recordings` and
 * `send-recording-retention-warnings` (see
 * `src/trigger/recording-retention.ts` and
 * `src/trigger/recording-retention-warnings.ts`). They follow
 * the same auth model as the workspace-retention routes
 * (`/workspace/retention/*`): `CONVEX_HTTP_KEY` only, because
 * the Trigger SDK schedules we run are *our* schedules (not
 * caller-supplied), so the second-key defence-in-depth from
 * `verifyCallbackSecret` is unnecessary.
 *
 * Cleanup is orchestrated in Trigger (so it can call
 * `@mentorships/storage:deleteFromB2`) and calls back here to
 * patch the session to the `purged` terminal state and write
 * a `deleted` retention notification row per recipient. This
 * split keeps Convex free of workspace-package imports while
 * still letting us atomically flip state in a single
 * transaction.
 */

const httpGetSessionNotificationWindow = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const params = new URL(request.url).searchParams;
  const startMs = Number(params.get("start"));
  const endMs = Number(params.get("end"));
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return new Response(JSON.stringify({ error: "start and end (ms) are required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const result = await ctx.runQuery(
    internal.sessionNotifications.getReminderWindow,
    {
      startMs,
      endMs,
      paginationOpts: { cursor: params.get("cursor"), numItems: 100 },
    }
  );

  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpListSessionsForRecordingsReconciliation = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const cursor = new URL(request.url).searchParams.get("cursor");
  const result = await ctx.runQuery(
    internal.recordingsReconciliation.listSessionsForReconciliation,
    { paginationOpts: { cursor, numItems: 500 } }
  );

  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpGetRecordingsNeedingCleanup = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const recordings = await ctx.runQuery(
    internal.recordingRetention.getRecordingsNeedingCleanup,
    { now: Date.now() }
  );

  return new Response(JSON.stringify({ recordings }), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpGetRecordingsForRetentionNotification = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const searchParams = new URL(request.url).searchParams;
  const cursor = searchParams.get("cursor");
  const requestedNow = Number(searchParams.get("now"));
  const now = Number.isFinite(requestedNow) && requestedNow > 0
    ? requestedNow
    : Date.now();
  const page = await ctx.runQuery(
    internal.recordingRetention.getRecordingsForRetentionNotification,
    {
      now,
      paginationOpts: { cursor, numItems: 100 },
    }
  );

  return new Response(JSON.stringify(page), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpMarkRecordingDeleted = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let sessionId: string | undefined;
  try {
    const body = await request.json();
    sessionId = body.sessionId;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!sessionId || typeof sessionId !== "string") {
    return new Response(JSON.stringify({ error: "Missing sessionId" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const result = await ctx.runMutation(
    internal.recordingRetention.markRecordingDeleted,
    { sessionId: sessionId as any }
  );

  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpCreateRecordingRetentionNotification = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: {
    sessionId?: string;
    workspaceId?: string;
    recipientUserId?: string;
    recipientRole?: "instructor" | "student";
    notificationType?: "expiry_warning" | "deleted";
    recordingExpiresAt?: number;
    daysUntilDeletion?: number;
    forceRetry?: boolean;
  } = {};
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const required: Array<keyof typeof body> = [
    "sessionId",
    "workspaceId",
    "recipientUserId",
    "recipientRole",
    "notificationType",
    "recordingExpiresAt",
    "daysUntilDeletion",
  ];
  for (const field of required) {
    if (body[field] === undefined) {
      return new Response(
        JSON.stringify({ error: `Missing required field: ${field}` }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  const result = await ctx.runMutation(
    internal.recordingRetention.createRecordingRetentionNotification,
    {
      sessionId: body.sessionId as any,
      workspaceId: body.workspaceId as any,
      recipientUserId: body.recipientUserId!,
      recipientRole: body.recipientRole!,
      notificationType: body.notificationType!,
      recordingExpiresAt: body.recordingExpiresAt!,
      daysUntilDeletion: body.daysUntilDeletion!,
      forceRetry: body.forceRetry === true,
    }
  );

  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

const httpFinalizeRecordingRetentionNotification = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const body = await request.json();
  if (
    typeof body.id !== "string" ||
    (body.status !== "sent" && body.status !== "failed") ||
    (body.providerEmailId !== undefined && typeof body.providerEmailId !== "string") ||
    (body.errorMessage !== undefined && typeof body.errorMessage !== "string")
  ) {
    return new Response(JSON.stringify({ error: "Invalid notification delivery result" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const result = await ctx.runMutation(
    internal.recordingRetention.finalizeRecordingRetentionNotification,
    {
      id: body.id as any,
      status: body.status,
      providerEmailId: body.providerEmailId,
      errorMessage: body.errorMessage,
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/session-notifications/reminder-window",
  method: "GET",
  handler: httpGetSessionNotificationWindow,
});

http.route({
  path: "/recordings-reconciliation/sessions",
  method: "GET",
  handler: httpListSessionsForRecordingsReconciliation,
});

http.route({
  path: "/recording-retention/needing-cleanup",
  method: "GET",
  handler: httpGetRecordingsNeedingCleanup,
});

http.route({
  path: "/recording-retention/for-notification",
  method: "GET",
  handler: httpGetRecordingsForRetentionNotification,
});

http.route({
  path: "/recording-retention/mark-deleted",
  method: "POST",
  handler: httpMarkRecordingDeleted,
});

http.route({
  path: "/recording-retention/notify",
  method: "POST",
  handler: httpCreateRecordingRetentionNotification,
});

http.route({
  path: "/recording-retention/notify/finalize",
  method: "POST",
  handler: httpFinalizeRecordingRetentionNotification,
});

/**
 * Tech Queue #52 — internal recording-health scheduling/result endpoints used
 * by the new orchestration Trigger tasks. Auth is the same `CONVEX_HTTP_KEY`
 * bearer check as the recording-retention routes (internal callers only).
 *
 *   GET  /recording-health/candidates       read-only eligible metadata + hashes
 *   GET  /recording-health/day-context      daily cap/idempotency context
 *   POST /recording-health/session-metadata raw metadata to child check in memory
 *   POST /recording-health/results          sanitized result insert (180d retention)
 *   POST /recording-health/digest/run       ops-only digest + gated Discord path
 */
function isRecordingHealthHttpRecord(
  value: unknown
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const httpGetRecordingHealthCandidates = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const searchParams = new URL(request.url).searchParams;
  const rawNow = searchParams.get("now");
  let now: number | undefined;
  if (rawNow !== null) {
    now = Number(rawNow);
    if (!Number.isFinite(now) || now <= 0) {
      return new Response(
        JSON.stringify({ error: "now must be a positive finite timestamp" }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
  }
  const cursor = searchParams.get("cursor");
  const result = await ctx.runQuery(
    internal.recordingHealth.listEligibleRecordingHealthCandidates,
    {
      ...(now === undefined ? {} : { now }),
      ...(cursor === null || cursor.length === 0 ? {} : { cursor }),
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/recording-health/candidates",
  method: "GET",
  handler: httpGetRecordingHealthCandidates,
});

const httpGetRecordingHealthDayContext = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const searchParams = new URL(request.url).searchParams;
  const rawNow = searchParams.get("now");
  let now: number | undefined;
  if (rawNow !== null) {
    now = Number(rawNow);
    if (!Number.isFinite(now) || now <= 0) {
      return new Response(
        JSON.stringify({ error: "now must be a positive finite timestamp" }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
  }
  const cursor = searchParams.get("cursor");
  const result = await ctx.runQuery(
    internal.recordingHealth.getRecordingHealthDayContext,
    {
      ...(now === undefined ? {} : { now }),
      ...(cursor === null || cursor.length === 0 ? {} : { cursor }),
    }
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/recording-health/day-context",
  method: "GET",
  handler: httpGetRecordingHealthDayContext,
});

const httpGetRecordingHealthSessionMetadata = httpAction(
  async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (
      !isRecordingHealthHttpRecord(body) ||
      typeof body.sessionId !== "string" ||
      body.sessionId.trim().length === 0
    ) {
      return new Response(
        JSON.stringify({ error: "Missing required field: sessionId" }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    try {
      const result = await ctx.runQuery(
        internal.recordingHealth.getRecordingHealthSessionMetadata,
        { sessionId: body.sessionId as Id<"sessions"> }
      );
      if (!result) {
        return new Response(JSON.stringify({ error: "Session not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(result), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const validationError =
        /ArgumentValidationError|Validator error|Expected ID|not a valid ID|Invalid.*sessionId/i.test(
          message
        );
      return new Response(
        JSON.stringify({
          error: validationError
            ? "Invalid sessionId"
            : "Session metadata lookup failed",
        }),
        {
          status: validationError ? 400 : 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }
);

http.route({
  path: "/recording-health/session-metadata",
  method: "POST",
  handler: httpGetRecordingHealthSessionMetadata,
});

const httpInsertRecordingHealthResult = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (
    !isRecordingHealthHttpRecord(body) ||
    typeof body.sessionIdRef !== "string" ||
    typeof body.recordingKeyHash !== "string" ||
    (body.sweepPath !== "new" && body.sweepPath !== "catchup") ||
    typeof body.idempotencyKey !== "string" ||
    (body.status !== "pass" &&
      body.status !== "warn" &&
      body.status !== "fail") ||
    !Array.isArray(body.checks) ||
    body.checks.length === 0 ||
    body.checks.length > 50 ||
    typeof body.checkedAt !== "number" ||
    typeof body.infrastructureFailure !== "boolean" ||
    (body.deploymentVersion !== undefined &&
      typeof body.deploymentVersion !== "string")
  ) {
    return new Response(
      JSON.stringify({ error: "Invalid recording health result payload" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }
  const checks: Array<{
    id: string;
    outcome: "pass" | "warn" | "fail";
    reason: string;
  }> = [];
  for (const check of body.checks) {
    if (
      !isRecordingHealthHttpRecord(check) ||
      typeof check.id !== "string" ||
      (check.outcome !== "pass" &&
        check.outcome !== "warn" &&
        check.outcome !== "fail") ||
      typeof check.reason !== "string"
    ) {
      return new Response(
        JSON.stringify({ error: "Invalid recording health check payload" }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
    checks.push({
      id: check.id,
      outcome: check.outcome,
      reason: check.reason,
    });
  }

  try {
    const result = await ctx.runMutation(
      internal.recordingHealth.insertRecordingHealthResult,
      {
        sessionIdRef: body.sessionIdRef,
        recordingKeyHash: body.recordingKeyHash,
        sweepPath: body.sweepPath,
        idempotencyKey: body.idempotencyKey,
        status: body.status,
        checks,
        checkedAt: body.checkedAt,
        infrastructureFailure: body.infrastructureFailure,
        ...(body.deploymentVersion !== undefined
          ? { deploymentVersion: body.deploymentVersion }
          : {}),
      }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const validationError =
      /^(Invalid sanitized|Result status does not match|collision|Idempotency key collision|Too many sanitized checks|At least one sanitized check|checkedAt must)/.test(
        message
      );
    return new Response(
      JSON.stringify({
        error: validationError
          ? "Invalid recording health result payload"
          : "Recording health result persistence failed",
      }),
      {
        status: validationError ? 400 : 500,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
});

http.route({
  path: "/recording-health/results",
  method: "POST",
  handler: httpInsertRecordingHealthResult,
});

const httpRunRecordingHealthDigest = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  // Deliberately ignores any request body/now override so the 7-day shadow
  // age gate always uses the deployment's real clock + persisted server state.
  const result = await ctx.runAction(
    internal.recordingHealthDigest.runRecordingHealthDigest,
    {}
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/recording-health/digest/run",
  method: "POST",
  handler: httpRunRecordingHealthDigest,
});

// ----------------------------------------------------------------------------
// PR 7: digest send + inventory-change-log import.
//
// These two HTTP endpoints exist so the Inngest cron and the
// migration script (server-side, no admin identity) can drive
// Convex writes. CONVEX_HTTP_KEY bearer is the trust boundary — no
// admin gating inside. Pair with the corresponding internalAction /
// internalMutation in `convex/digestActions.ts` and `convex/digest.ts`.
// ----------------------------------------------------------------------------

/** Bulk-imports inventoryChangeLog rows. Server-only. Called by the
 * one-time migration script `scripts/migrate-inventory-change-log.ts`.
 * Idempotent: skips entries that already exist (matched by `legacyId`).
 * Also backfills `source` on rows imported before the field existed
 * (PR 7 dropped the Supabase `changed_by` column; the script now
 * reads it on re-runs).
 */
export const httpBulkImportInventoryChangeLog = httpAction(
  async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();

    const body = await request.json();
    const entries = body?.entries;
    if (!Array.isArray(entries) || entries.length === 0) {
      return new Response(
        JSON.stringify({
          success: true,
          inserted: 0,
          skipped: 0,
          backfilledSource: 0,
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    const result = await ctx.runMutation(
      internal.digest.internalBulkImportInventoryChangeLog as any,
      { entries }
    );

    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }
);

/** Bulk-imports kajabiOfferMappings rows. Server-only. Called by
 * the one-time migration script
 * `scripts/migrate-kajabi-offer-mappings.ts`. Idempotent: skips
 * entries that already exist (matched by `legacyId`).
 */
export const httpBulkImportKajabiOfferMappings = httpAction(
  async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();

    const body = await request.json();
    const entries = body?.entries;
    if (!Array.isArray(entries) || entries.length === 0) {
      return new Response(
        JSON.stringify({ success: true, inserted: 0, updated: 0, skipped: 0 }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    const result = await ctx.runMutation(
      internal.digest.internalBulkImportKajabiOfferMappings as any,
      { entries }
    );

    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  }
);

/** Look up a single Kajabi offer mapping by offer id. Server-only.
 * Called from `apps/marketing/app/api/webhooks/kajabi/route.ts`
 * (no admin identity — the webhook uses a server credential).
 * Returns `null` if no mapping exists for the offer id.
 */
export const httpGetKajabiOfferMapping = httpAction(
  async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();

    const body = await request.json();
    const offerId = body?.offerId;
    if (typeof offerId !== "string" || offerId.length === 0) {
      return new Response(
        JSON.stringify({ success: false, error: "offerId is required" }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    const mapping = await ctx.runQuery(
      internal.digest.internalGetKajabiOfferMapping as any,
      { offerId }
    );

    return new Response(JSON.stringify({ success: true, mapping }), {
      headers: { "Content-Type": "application/json" },
    });
  }
);

/** Authoritative inventory write for the Kajabi webhook.
 * Replaces the Supabase `decrement_inventory` RPC + `inventory_change_log`
 * insert pair with a single Convex transaction that does the
 * decrement + change-log append atomically and is idempotent on
 * `purchaseId`. Called from
 * `apps/marketing/app/api/webhooks/kajabi/route.ts` as the primary
 * write. Supabase writes from the same webhook are downgraded to a
 * best-effort mirror behind a runtime env flag. See HUC-41 and
 * `docs/plans/marketing-convex-admin-mirror.md` §4f.
 */
export const httpApplyInventoryChange = httpAction(
  async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();

    const body = await request.json();
    try {
      const result = await ctx.runMutation(
        internal.instructors.applyInventoryChange as any,
        {
          instructorSlug: body?.instructorSlug,
          type: body?.type,
          quantity: body?.quantity,
          changeType: body?.changeType,
          source: body?.source,
          purchaseId: body?.purchaseId,
          legacyPurchaseIds: Array.isArray(body?.legacyPurchaseIds)
            ? body.legacyPurchaseIds.filter(
                (value: unknown): value is string =>
                  typeof value === "string" && value.length > 0,
              )
            : undefined,
          purchaseAliases: Array.isArray(body?.purchaseAliases)
            ? body.purchaseAliases.filter(
                (value: unknown): value is string =>
                  typeof value === "string" && value.length > 0,
              )
            : undefined,
        }
      );
      return new Response(JSON.stringify({ success: true, ...result }), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      const message = (error as Error).message;
      return new Response(
        JSON.stringify({ success: false, error: message }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }
);

/** Triggers the scheduled digest send. Called by the Inngest cron
 * (`apps/marketing/inngest/functions/weekly-digest.ts`). The internal
 * action reads settings, decides whether today is a send day for the
 * configured frequency, then sends via Resend.
 */
export const httpSendDigest = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  // The Inngest cron function generates a stable per-tick
  // idempotency key (`digest-${cronTimestamp}`) and passes it as
  // the request body so retries of the same cron tick dedup at
  // Resend, but distinct cron ticks and overlapping manual sends
  // get distinct keys.
  let idempotencyKey: string;
  try {
    const body = await request.json();
    idempotencyKey =
      typeof body?.idempotencyKey === "string" && body.idempotencyKey.length > 0
        ? body.idempotencyKey
        : crypto.randomUUID();
  } catch {
    idempotencyKey = crypto.randomUUID();
  }

  try {
    const result = await ctx.runAction(
      internal.digestActions.internalSendScheduledDigest,
      { idempotencyKey }
    );
    return new Response(JSON.stringify({ success: true, result }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = (error as Error).message;
    return new Response(
      JSON.stringify({ success: false, error: message }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
});

http.route({
  path: "/inventory-change-log/import-bulk",
  method: "POST",
  handler: httpBulkImportInventoryChangeLog,
});

http.route({
  path: "/kajabi-offer-mappings/import-bulk",
  method: "POST",
  handler: httpBulkImportKajabiOfferMappings,
});

http.route({
  path: "/kajabi-offer-mappings/lookup",
  method: "POST",
  handler: httpGetKajabiOfferMapping,
});

http.route({
  path: "/inventory/apply",
  method: "POST",
  handler: httpApplyInventoryChange,
});

http.route({
  path: "/inventory/get-public-by-slug",
  method: "POST",
  handler: httpGetPublicInventoryBySlug,
});

http.route({
  path: "/inventory/list-public-instructor-slugs-for-backfill",
  method: "POST",
  handler: httpListPublicInstructorSlugsForBackfill,
});

http.route({
  path: "/digest/send",
  method: "POST",
  handler: httpSendDigest,
});

/** HUC-46: one-shot backfill of `instructor_inventory` from Supabase to Convex.
 *
 * Reads `oneOnOneInventory` + `groupInventory` from the Supabase
 * `instructor_inventory` table and writes them onto the matching
 * `instructors` row in Convex. The script that drives this is
 * `scripts/migrate-to-convex/backfill-instructor-inventory.ts`.
 *
 * The HTTP action runs as the system identity inside Convex
 * (bypassing the admin-only auth check that `updateInstructor`
 * enforces for client callers), so the script does not need a
 * Clerk admin session. Bearer auth via `verifyAuth` keeps the
 * endpoint private to server-to-server callers.
 *
 * This endpoint deliberately uses an absolute patch instead of
 * `applyInventoryChange` (which is a decrement) because the
 * script's job is to copy the existing Supabase value, not to
 * record a delta against a zero baseline. The actual `db.patch`
 * is delegated to `internalBackfillInventory` because HTTP
 * actions do not expose a database writer on their context —
 * they only have one via `ctx.runMutation`.
 *
 * Not-found is downgraded to a 200 with `{ success: false, error }`
 * (instead of HTTP 404) so the script and the marketing route can
 * both inspect a uniform `{ success: false }` shape without having
 * to differentiate between transport-level and application-level
 * "not found" responses.
 */
export const httpBackfillInventoryBySlug = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  let body: {
    slug?: unknown;
    oneOnOneInventory?: unknown;
    groupInventory?: unknown;
    force?: unknown;
    /**
     * Per-field force flags (Greptile P1 round 17). See
     * `internalBackfillInventory` for the rationale. When
     * `force: true` is also set, the global override wins.
     */
    forceOneOnOne?: unknown;
    forceGroup?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return new Response(
      JSON.stringify({ success: false, error: "Invalid JSON body" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  const slug = body.slug;
  if (typeof slug !== "string" || slug.length === 0) {
    return new Response(
      JSON.stringify({ success: false, error: "Missing or empty slug" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (
    body.oneOnOneInventory !== undefined &&
    (typeof body.oneOnOneInventory !== "number" ||
      !Number.isInteger(body.oneOnOneInventory) ||
      body.oneOnOneInventory < 0)
  ) {
    return new Response(
      JSON.stringify({
        success: false,
        error: "oneOnOneInventory must be a non-negative integer",
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  if (
    body.groupInventory !== undefined &&
    (typeof body.groupInventory !== "number" ||
      !Number.isInteger(body.groupInventory) ||
      body.groupInventory < 0)
  ) {
    return new Response(
      JSON.stringify({
        success: false,
        error: "groupInventory must be a non-negative integer",
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  const force = body.force === true;
  const forceOneOnOne = body.forceOneOnOne === true;
  const forceGroup = body.forceGroup === true;

  try {
    const instructor = await ctx.runQuery(
      internal.instructors.internalGetInstructorBySlugForBackfill,
      { slug }
    );
    if (!instructor) {
      return new Response(
        JSON.stringify({
          success: false,
          error: `Instructor not found: ${slug}`,
          skipped: ["instructor"],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    const result = await ctx.runMutation(
      internal.instructors.internalBackfillInventory,
      {
        instructorId: instructor._id,
        oneOnOneInventory:
          typeof body.oneOnOneInventory === "number"
            ? body.oneOnOneInventory
            : undefined,
        groupInventory:
          typeof body.groupInventory === "number"
            ? body.groupInventory
            : undefined,
        force,
        forceOneOnOne,
        forceGroup,
      }
    );

    return new Response(
      JSON.stringify({
        success: true,
        slug,
        oneOnOneInventory:
          typeof body.oneOnOneInventory === "number"
            ? body.oneOnOneInventory
            : undefined,
        groupInventory:
          typeof body.groupInventory === "number"
            ? body.groupInventory
            : undefined,
        patched: result.patched,
        skipped: result.skipped,
        force,
        forceOneOnOne,
        forceGroup,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    const message = (error as Error).message;
    return new Response(JSON.stringify({ success: false, error: message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

http.route({
  path: "/inventory/backfill-by-slug",
  method: "POST",
  handler: httpBackfillInventoryBySlug,
});

/**
 * PR 12 PR 4b — onboarding questionnaire reminder scan + status +
 * mark-sent HTTP endpoints. Called by the Inngest cron
 * `onboarding-questionnaire-reminders` (hourly). Bearer-auth via
 * `CONVEX_HTTP_KEY`, same shape as the existing workspace-retention
 * endpoints above.
 */
export const httpOnboardingStaleQuestionnaire = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  // Greptile P1 follow-up: each call reads ONE page. The cron
  // loops with the returned `nextCursor`. Convex queries can only
  // `.paginate()` once per handler, so multi-page scans must be
  // orchestrated by the caller.
  const body = (await request.json().catch(() => ({}))) as {
    cursor?: string | null;
    onboardingCursor?: string | null;
    draftsDone?: boolean;
  };
  const cursor = typeof body.cursor === "string" ? body.cursor : null;
  const requestedOnboardingCursor =
    typeof body.onboardingCursor === "string" ? body.onboardingCursor : null;
  const draftsDone = body.draftsDone === true;

  const page = draftsDone
    ? {
        candidates: [] as Array<never>,
        nextCursor: null,
        isDone: true,
        pageHadEligible: false,
      }
    : await ctx.runQuery(
        (internal as any).onboardingQuestionnaire.listStaleDraftsForReminder,
        { cursor }
      );

  // HUC-107: once the submission scan is exhausted, append assigned
  // onboardings that have no submission row at all. They use the same
  // reminder cadence but are tracked on adminOnboardings.
  //
  // Greptile P2: the onboarding scan is paginated, so keep pulling
  // pages (each `runQuery` may paginate once) until the batch is
  // full or the partition ends. Bounded so one request can never
  // walk the whole enrollment history.
  let onboardingCandidates: Array<{
    onboardingId: string;
    studentEmail: string;
    studentName: string | null;
    reminderCount: number;
    lastReminderSentAt: number | null;
  }> = [];
  let onboardingNextCursor: string | null = null;
  let onboardingDone = false;
  if (page.isDone) {
    let onboardingCursor: string | null = requestedOnboardingCursor;
    for (let i = 0; i < 10; i++) {
      const onboardingPage: {
        candidates: Array<{
          onboardingId: string;
          studentEmail: string;
          studentName: string | null;
          reminderCount: number;
          lastReminderSentAt: number | null;
        }>;
        nextCursor: string | null;
        isDone: boolean;
      } = await ctx.runQuery(
        (internal as any).onboardingQuestionnaire
          .listStaleOnboardingsWithoutSubmission,
        { cursor: onboardingCursor }
      );
      onboardingCandidates = onboardingCandidates.concat(
        onboardingPage.candidates
      );
      if (onboardingPage.isDone) {
        onboardingDone = true;
        onboardingNextCursor = null;
        break;
      }
      // Greptile P1: an empty page is not the end. Eligible rows can
      // sit behind pages of cancelled / already-reminded rows.
      onboardingNextCursor = onboardingPage.nextCursor;
      if (!onboardingNextCursor) {
        onboardingDone = true;
        break;
      }
      onboardingCursor = onboardingNextCursor;
      if (onboardingCandidates.length >= 50) break;
    }
  }

  return new Response(
    JSON.stringify({
      ...page,
      onboardingCandidates,
      onboardingNextCursor,
      onboardingDone,
    }),
    {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

export const httpOnboardingReminderEligibility = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const { onboardingId } = (await request.json().catch(() => ({}))) as {
    onboardingId?: string;
  };
  if (!onboardingId) {
    return new Response(JSON.stringify({ error: "onboardingId required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const result = await ctx.runQuery(
    (internal as any).onboardingQuestionnaire.getOnboardingReminderEligibility,
    { onboardingId }
  );
  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

export const httpMarkOnboardingReminderSent = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const body = (await request.json().catch(() => ({}))) as {
    onboardingId?: string;
    next?: number;
  };
  if (!body.onboardingId || typeof body.next !== "number") {
    return new Response(
      JSON.stringify({ error: "onboardingId + next required" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }
  await ctx.runMutation(
    (internal as any).onboardingQuestionnaire.markOnboardingReminderSent,
    { onboardingId: body.onboardingId, next: body.next }
  );
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

export const httpOnboardingQuestionnaireStatus = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const { onboardingId } = (await request.json().catch(() => ({}))) as {
    onboardingId?: string;
  };
  if (!onboardingId) {
    return new Response(JSON.stringify({ error: "onboardingId required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Greptile round-15 P1 #1: return the query result directly
  // (not wrapped in another { status } envelope). The cron
  // expects { status: "draft", latestActivityAt } or
  // { status: "submitted" } at the TOP level so it can branch
  // on json.status === "draft" / json.status === "submitted"
  // without unwrapping.
  const result = await ctx.runQuery(
    (internal as any).onboardingQuestionnaire.getDraftStatusForReminder,
    { onboardingId }
  );

  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

export const httpOnboardingMarkReminderSent = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();

  const body = (await request.json().catch(() => ({}))) as {
    submissionId?: string;
    next?: number;
  };
  if (!body.submissionId || typeof body.next !== "number") {
    return new Response(JSON.stringify({ error: "submissionId + next required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  await ctx.runMutation(
    (internal as any).onboardingQuestionnaire.markReminderSent,
    { submissionId: body.submissionId, next: body.next }
  );

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

/**
 * HUC-95 — Single-shot read endpoint that the Inngest
 * `onboarding-questionnaire-submitted-notification` consumer
 * hits once per submission event to resolve the recipient
 * instructor list. Returns the widest object that needs to
 * leave Convex (submission meta + parent onboarding id + the
 * resolved `instructors[]` per-recipient) so the consumer
 * doesn't have to make N follow-up calls in its own step
 * runs.
 *
 * Auth: bearer `CONVEX_HTTP_KEY`, matching the existing
 * `/onboarding/*` HTTP surface. The Inngest consumer holds
 * the key in `apps/platform/.env*` and forwards it on every
 * call (mirroring the cron at
 * `onboarding-questionnaire-reminders.ts:scan`).
 *
 * Note: `httpAction` does NOT expose `ctx.db` (see
 * `_generated/ai/guidelines.md` — `httpAction`s receive an
 * `ActionCtx` which is query/mutation/storage/vector only).
 * All DB reads here go through `ctx.runQuery(internal.X, ...)`
 * and the per-recipient hydration goes through the dedicated
 * `getInstructorRecipientsForSubmissionNotification` query
 * so the same logic is type-safe and reusable.
 */
export const httpOnboardingSubmissionForInstructorNotification = httpAction(
  async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();

    const body = (await request.json().catch(() => ({}))) as {
      submissionId?: string;
    };
    if (
      !body.submissionId ||
      typeof body.submissionId !== "string"
    ) {
      return new Response(
        JSON.stringify({ error: "submissionId required" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    // Read via the same internal query the action uses — keeps
    // the field shape symmetric.
    const submission:
      | {
          _id: string;
          onboardingId: string;
          studentClerkId: string;
          status: "draft" | "submitted";
          submittedAt: number | null;
          notifiedInstructorAt: number | null;
        }
      | null = await ctx.runQuery(
      (internal as any).onboardingQuestionnaire
        .getSubmissionForInstructorNotification,
      {
        submissionId: body.submissionId as any,
      }
    );

    if (!submission) {
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Per-recipient hydration via the dedicated internal
    // query. The query dedups + filters null instructors
    // internally and returns `[]` for the missing-parent
    // case (which we surface as `instructors: []` on the
    // consumer side; it then no-ops).
    const instructors = await ctx.runQuery(
      (internal as any).onboardingQuestionnaire
        .getInstructorRecipientsForSubmissionNotification,
      {
        submissionId: body.submissionId as any,
      }
    );

    // Greptile round-1 P1 #5: the email must name the
    // student, not the instructor. Resolve the student's
    // `users` row by `studentClerkId` (server-side, no
    // Clerk identity required — the bearer-auth HTTP
    // endpoint is the explicit bypass). A `null` result
    // becomes the empty-fields placeholder in the
    // consumer's email template.
    const student = await ctx.runQuery(
      (internal as any).onboardingQuestionnaire
        .getStudentForInstructorNotification,
      {
        studentClerkId: submission.studentClerkId,
      }
    );

    return new Response(
      JSON.stringify({
        submission,
        parentOnboardingId: submission.onboardingId,
        student: student ?? { name: null, email: null },
        instructors,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
);

http.route({
  path: "/onboarding/stale-questionnaire",
  method: "POST",
  handler: httpOnboardingStaleQuestionnaire,
});

http.route({
  path: "/onboarding/reminder-eligibility",
  method: "POST",
  handler: httpOnboardingReminderEligibility,
});

http.route({
  path: "/onboarding/mark-onboarding-reminder-sent",
  method: "POST",
  handler: httpMarkOnboardingReminderSent,
});

http.route({
  path: "/onboarding/questionnaire-status",
  method: "POST",
  handler: httpOnboardingQuestionnaireStatus,
});

http.route({
  path: "/onboarding/mark-reminder-sent",
  method: "POST",
  handler: httpOnboardingMarkReminderSent,
});

http.route({
  path: "/onboarding/submission-for-instructor-notification",
  method: "POST",
  handler: httpOnboardingSubmissionForInstructorNotification,
});

const httpRecordOpsAlert = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(
    internal.opsAlerts.recordOpsAlert,
    args
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/ops-alerts/record",
  method: "POST",
  handler: httpRecordOpsAlert,
});

const httpMarkOpsAlertDelivered = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(
    internal.opsAlerts.markOpsAlertDelivered,
    args
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/ops-alerts/mark-delivered",
  method: "POST",
  handler: httpMarkOpsAlertDelivered,
});

const httpResolveOpsAlert = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json();
  const result = await ctx.runMutation(
    internal.opsAlerts.resolveOpsAlertByKey,
    args
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/ops-alerts/resolve",
  method: "POST",
  handler: httpResolveOpsAlert,
});

const httpStuckOrdersForAlert = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const args = await request.json().catch(() => ({}));
  const result = await ctx.runQuery(
    internal.orders.getStuckOrdersForAlert,
    args ?? {}
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/orders/stuck-for-alert",
  method: "POST",
  handler: httpStuckOrdersForAlert,
});

/**
 * Read-only inventory for the Convex Storage → B2 backup and orphan
 * report tasks. Returns storage metadata, a temporary download URL, and
 * the table/document/field references for each blob. Gated by
 * `CONVEX_HTTP_KEY` like every other internal caller; the response
 * contains no document bodies or credentials.
 */
const httpGetConvexStorageInventory = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const inventory = await ctx.runAction(
    internal.storageInventory.buildStorageInventory,
    {}
  );
  return new Response(JSON.stringify(inventory), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/storage-backup/inventory",
  method: "POST",
  handler: httpGetConvexStorageInventory,
});

/**
 * Sender config for the Convex-side scheduled jobs (access-review notices,
 * digests). The web app's Resend vars are separate: a Convex deployment can be
 * fully missing them while the app is configured, which made the access-review
 * cron skip silently for an hour. Booleans only — never the values.
 */
const httpEmailConfigHealth = httpAction(async (_ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  return new Response(
    JSON.stringify({
      resendConfigured: Boolean(env.RESEND_API_KEY),
      senderConfigured: Boolean(
        env.EMAIL_FROM_TRANSACTIONAL || process.env.EMAIL_FROM
      ),
    }),
    { headers: { "Content-Type": "application/json" } }
  );
});

http.route({
  path: "/health/email-config",
  method: "POST",
  handler: httpEmailConfigHealth,
});

/**
 * Tech Queue #55 — support-inbox alerting shadow internal endpoints.
 *
 * Bearer-auth (`CONVEX_HTTP_KEY`) because the poll and daily digest run in
 * server-side Inngest workers. `ensure` and `digest/run` deliberately ignore
 * any request body/clock override so `shadowStartedAt` and the 7-day gate can
 * never be backdated or bypassed. `ingest` accepts only sanitized metadata;
 * raw bodies, HTML, attachments, links, and credentials are not part of the
 * payload and are rejected/ignored.
 */
const httpSupportInboxShadowEnsure = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  const result = await ctx.runMutation(
    internal.supportInboxShadow.ensureSupportInboxShadowState,
    {}
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/support-inbox/shadow/ensure",
  method: "POST",
  handler: httpSupportInboxShadowEnsure,
});

const httpSupportInboxShadowIngest = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return new Response(JSON.stringify({ error: "Invalid body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const rawMessages = (body as Record<string, unknown>).messages;
  if (
    !Array.isArray(rawMessages) ||
    rawMessages.length > SUPPORT_INBOX_MAX_INGEST_MESSAGES_PER_REQUEST
  ) {
    return new Response(
      JSON.stringify({ error: "messages must be a bounded array" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }
  const messages: Array<{
    emailIdHash: string;
    groupKey: string;
    sender: string;
    subject: string;
    receivedAt: number;
    priority: "P1" | "P2" | "P3" | "P4";
    urgent: boolean;
    quarantined: boolean;
    signalCode: string;
  }> = [];
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return new Response(JSON.stringify({ error: "Invalid message entry" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const entry = raw as Record<string, unknown>;
    if (
      typeof entry.emailIdHash !== "string" ||
      !isSupportInboxSha256Hex(entry.emailIdHash) ||
      typeof entry.groupKey !== "string" ||
      !isSupportInboxSha256Hex(entry.groupKey) ||
      typeof entry.sender !== "string" ||
      typeof entry.subject !== "string" ||
      typeof entry.receivedAt !== "number" ||
      !Number.isFinite(entry.receivedAt) ||
      entry.receivedAt <= 0 ||
      !isSupportInboxPriority(entry.priority) ||
      typeof entry.urgent !== "boolean" ||
      typeof entry.quarantined !== "boolean" ||
      typeof entry.signalCode !== "string" ||
      !isSupportInboxSignalCode(entry.signalCode)
    ) {
      return new Response(
        JSON.stringify({ error: "Invalid support inbox message metadata" }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }
    messages.push({
      emailIdHash: entry.emailIdHash,
      groupKey: entry.groupKey,
      sender: entry.sender,
      subject: entry.subject,
      receivedAt: entry.receivedAt,
      priority: entry.priority,
      urgent: entry.urgent,
      quarantined: entry.quarantined,
      signalCode: entry.signalCode,
    });
  }
  try {
    const result = await ctx.runMutation(
      internal.supportInboxShadow.ingestSupportInboxMessages,
      { messages }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch {
    return new Response(
      JSON.stringify({ error: "Support inbox ingest failed" }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

http.route({
  path: "/support-inbox/shadow/ingest",
  method: "POST",
  handler: httpSupportInboxShadowIngest,
});

const httpSupportInboxShadowFilterUnseen = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return new Response(JSON.stringify({ error: "Invalid body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const rawHashes = (body as Record<string, unknown>).emailIdHashes;
  if (
    !Array.isArray(rawHashes) ||
    rawHashes.length > SUPPORT_INBOX_MAX_FILTER_HASHES ||
    rawHashes.some(
      (hash) => typeof hash !== "string" || !isSupportInboxSha256Hex(hash)
    )
  ) {
    return new Response(
      JSON.stringify({ error: "emailIdHashes must be a bounded hash array" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }
  try {
    const result = await ctx.runQuery(
      internal.supportInboxShadow.filterUnseenSupportInboxEmailIdHashes,
      { emailIdHashes: rawHashes as string[] }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch {
    return new Response(
      JSON.stringify({ error: "Support inbox filter failed" }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

http.route({
  path: "/support-inbox/shadow/filter-unseen",
  method: "POST",
  handler: httpSupportInboxShadowFilterUnseen,
});

const httpSupportInboxShadowMarkIgnored = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return new Response(JSON.stringify({ error: "Invalid body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const rawHashes = (body as Record<string, unknown>).emailIdHashes;
  if (
    !Array.isArray(rawHashes) ||
    rawHashes.length > SUPPORT_INBOX_MAX_FILTER_HASHES ||
    rawHashes.some(
      (hash) => typeof hash !== "string" || !isSupportInboxSha256Hex(hash)
    )
  ) {
    return new Response(
      JSON.stringify({ error: "emailIdHashes must be a bounded hash array" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }
  try {
    const result = await ctx.runMutation(
      internal.supportInboxShadow.recordSupportInboxIgnoredEmails,
      { emailIdHashes: rawHashes as string[] }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch {
    return new Response(
      JSON.stringify({ error: "Support inbox ignored-record failed" }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

http.route({
  path: "/support-inbox/shadow/mark-ignored",
  method: "POST",
  handler: httpSupportInboxShadowMarkIgnored,
});

const isSupportInboxPollStateBody = (
  value: unknown
): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const httpSupportInboxShadowPollState = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!isSupportInboxPollStateBody(body)) {
    return new Response(JSON.stringify({ error: "Invalid body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const parseCursor = (value: unknown): string | null | undefined => {
    if (value === null) return null;
    if (
      typeof value !== "string" ||
      !/^[A-Za-z0-9._~:-]{1,200}$/.test(value)
    ) {
      return undefined;
    }
    return value;
  };
  const newestSeenId = parseCursor(body.newestSeenId);
  const pollCursor = parseCursor(body.pollCursor);
  if (newestSeenId === undefined || pollCursor === undefined) {
    return new Response(
      JSON.stringify({ error: "Invalid support inbox poll cursor" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }
  try {
    const result = await ctx.runMutation(
      internal.supportInboxShadow.setSupportInboxPollState,
      { newestSeenId, pollCursor }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch {
    return new Response(
      JSON.stringify({ error: "Support inbox poll state update failed" }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

http.route({
  path: "/support-inbox/shadow/poll-state",
  method: "POST",
  handler: httpSupportInboxShadowPollState,
});

const httpRunSupportInboxUrgentAlerts = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  // Deliberately ignores any request body/now override so the 7-day shadow
  // age gate always uses the deployment's real clock + persisted server state.
  const result = await ctx.runAction(
    internal.supportInboxShadow.runSupportInboxUrgentAlerts,
    {}
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/support-inbox/urgent/run",
  method: "POST",
  handler: httpRunSupportInboxUrgentAlerts,
});

const httpRunSupportInboxDigest = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  // Deliberately ignores any request body/now override so the 7-day shadow
  // age gate always uses the deployment's real clock + persisted server state.
  const result = await ctx.runAction(
    internal.supportInboxShadow.runSupportInboxDigest,
    {}
  );
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});

http.route({
  path: "/support-inbox/digest/run",
  method: "POST",
  handler: httpRunSupportInboxDigest,
});

const httpApplyClerkUserDeleted = httpAction(async (ctx, request) => {
  if (!verifyAuth(request)) return unauthorizedResponse();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return new Response(JSON.stringify({ error: "Invalid body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const record = body as Record<string, unknown>;
  const clerkUserId =
    typeof record.clerkUserId === "string" ? record.clerkUserId.trim() : "";
  if (!clerkUserId) {
    return new Response(JSON.stringify({ error: "clerkUserId is required" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const eventId =
    typeof record.eventId === "string" && record.eventId.trim()
      ? record.eventId.trim().slice(0, 200)
      : undefined;
  const occurredAt =
    typeof record.occurredAt === "number" &&
    Number.isFinite(record.occurredAt)
      ? record.occurredAt
      : undefined;
  const source =
    typeof record.source === "string" && record.source.trim()
      ? record.source.trim().slice(0, 64)
      : undefined;

  try {
    const result = await ctx.runMutation(
      internal.clerkDeletion.applyClerkUserDeleted,
      { clerkUserId, eventId, occurredAt, source }
    );
    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("[httpApplyClerkUserDeleted] failed:", err);
    return new Response(
      JSON.stringify({ error: "Clerk deletion processing failed" }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
});

http.route({
  path: "/internal/clerk-user-deleted",
  method: "POST",
  handler: httpApplyClerkUserDeleted,
});

const httpRecordClerkUserDeletedRevocation = httpAction(
  async (ctx, request) => {
    if (!verifyAuth(request)) return unauthorizedResponse();
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return new Response(JSON.stringify({ error: "Invalid body" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const record = body as Record<string, unknown>;
    const clerkUserId =
      typeof record.clerkUserId === "string" ? record.clerkUserId.trim() : "";
    if (!clerkUserId || typeof record.success !== "boolean") {
      return new Response(
        JSON.stringify({ error: "clerkUserId and success are required" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
    const toCount = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) && value >= 0
        ? Math.floor(value)
        : undefined;
    const error =
      typeof record.error === "string" && record.error
        ? record.error.slice(0, 500)
        : undefined;
    try {
      const receipt = await ctx.runMutation(
        internal.clerkDeletion.recordClerkUserDeletedRevocation,
        {
          clerkUserId,
          success: record.success,
          sessionsRevoked: toCount(record.sessionsRevoked),
          invitationsRevoked: toCount(record.invitationsRevoked),
          error,
        }
      );
      return new Response(
        JSON.stringify({
          ok: true,
          clerkRevocationStatus: receipt?.clerkRevocationStatus ?? null,
          revokedSessionCount: receipt?.revokedSessionCount ?? 0,
          revokedInvitationCount: receipt?.revokedInvitationCount ?? 0,
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    } catch (err) {
      console.error("[httpRecordClerkUserDeletedRevocation] failed:", err);
      return new Response(
        JSON.stringify({ error: "Clerk deletion revocation update failed" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }
);

http.route({
  path: "/internal/clerk-user-deleted/revocation-result",
  method: "POST",
  handler: httpRecordClerkUserDeletedRevocation,
});

export default http;
