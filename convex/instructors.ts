import { query, mutation, internalMutation, internalAction, internalQuery, action } from "./_generated/server";
import { internal, api } from "./_generated/api";
import type { QueryCtx, MutationCtx } from "./_generated/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { resolveActiveWorkspaceForPair } from "./workspaces";
import { writeAuditLog } from "./auditLog";
import { scheduleCronHeartbeat } from "./heartbeats";
import {
  consumeHoldForOrder,
  inventoryField,
  releaseHoldForOrder,
  type InventoryType,
} from "./lib/inventory";

/**
 * True if `id` matches the Clerk user ID format. Clerk user IDs always
 * start with `user_` followed by base62 characters
 * (e.g. `user_2abcDEF...`). Any other value (e.g. `seed-${slug}` or
 * `admin-${slug}` placeholders written by seed/admin-sync scripts)
 * is treated as a placeholder, safe to overwrite with a real Clerk
 * user ID when the user signs in.
 *
 * Discriminating by format instead of by prefix list is the most
 * correct fix: any future placeholder convention is also covered
 * without maintenance.
 */
const CLERK_USER_ID_PATTERN = /^user_[a-zA-Z0-9]+$/;
function isClerkUserId(id: string | undefined): boolean {
  return typeof id === "string" && CLERK_USER_ID_PATTERN.test(id);
}

/**
 * Every instructor row that belongs to `email`, matching case-insensitively
 * and ignoring surrounding whitespace.
 *
 * `instructors.by_email` is an exact-match index. Legacy rows written before
 * email normalization (or by `migrateInstructor`) may store `Teacher@X.com`
 * or ` teacher@x.com `, so an exact index hit is not enough to prove the
 * address is unused. The fallback scan only runs when the index has NO live
 * row — in steady state (after `runNormalizeAllInstructorEmails`) the index
 * finds everything and this costs one indexed read.
 *
 * Soft-deleted rows are included (callers filter); this preserves the
 * previous `getInstructorByEmailInternal` contract.
 */
async function collectInstructorsByEmail(
  ctx: QueryCtx | MutationCtx,
  email: string,
): Promise<Doc<"instructors">[]> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return [];
  const indexed = await ctx.db
    .query("instructors")
    .withIndex("by_email", (q) => q.eq("email", normalized))
    .collect();
  if (indexed.some((inst) => inst.deletedAt === undefined)) {
    return indexed;
  }
  const scanned = await ctx.db
    .query("instructors")
    .take(FALLBACK_EMAIL_SCAN_BOUND);
  const merged = new Map<Id<"instructors">, Doc<"instructors">>(
    indexed.map((inst) => [inst._id, inst] as const),
  );
  for (const inst of scanned) {
    if (
      inst.deletedAt === undefined &&
      inst.email?.trim().toLowerCase() === normalized
    ) {
      merged.set(inst._id, inst);
    }
  }
  return [...merged.values()];
}

/**
 * Upper bound for the case-insensitive fallback scan in
 * `getInstructorLinkingStatusForCurrentUser`. Set well under
 * Convex's per-transaction document limit (8192) so the read
 * cannot blow the transaction limit on a user-facing failure
 * path. In steady state the `by_email` index finds everything
 * and the fallback finds zero mixed-case rows because
 * `runNormalizeAllInstructorEmails` (convex/migrations.ts) has
 * already migrated legacy data — this bound is purely defensive.
 */
const FALLBACK_EMAIL_SCAN_BOUND = 5000;

export const getStorageUrl = query({
  args: { storageId: v.string() },
  handler: async (ctx, args) => {
    return await ctx.storage.getUrl(args.storageId as Id<"_storage">);
  },
});

async function getFreshProfileUrl(
  ctx: QueryCtx,
  storageId: string | undefined,
  fallbackUrl: string | undefined
): Promise<string | undefined> {
  if (!storageId) return fallbackUrl;
  const url = await ctx.storage.getUrl(storageId as Id<"_storage">);
  return url ?? fallbackUrl;
}

async function getFreshPortfolioUrls(
  ctx: QueryCtx,
  storageIds: string[] | undefined,
  fallbackUrls: string[] | undefined
): Promise<string[] | undefined> {
  // `portfolioImages` is the canonical display list. `portfolioImageStorageIds`
  // should be the same length and index-aligned, but legacy data and the
  // admin edit form's "remove image" path historically only patched
  // `portfolioImages`, leaving orphaned storage IDs behind. We must NOT
  // trust positional pairing when the lengths diverge — those orphan IDs
  // resolve to fresh Convex storage URLs and would surface deleted images.
  //
  // - Lengths match: pair by index, prefer the fresh storage URL.
  // - Lengths diverge: ignore storage IDs entirely, return the canonical URLs.
  if (!fallbackUrls || fallbackUrls.length === 0) return fallbackUrls;
  if (!storageIds || storageIds.length !== fallbackUrls.length) return fallbackUrls;
  const urls = await Promise.all(
    fallbackUrls.map(async (url, i) => {
      const sid = storageIds[i];
      if (!sid) return url;
      const fresh = await ctx.storage.getUrl(sid as Id<"_storage">);
      return fresh ?? url;
    })
  );
  return urls.filter((u): u is string => u !== undefined);
}

export const getMigrationStatus = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");

    // PR 4: `instructors` is the only source of truth — the legacy
    // `instructorProfiles` table has been dropped from the schema.
    const instructors = await ctx.db.query("instructors").collect();

    const instructorsNeedingProfileMigration = instructors.filter(
      (i) => i.profileImageUrl && !i.profileImageStorageId
    ).length;

    const instructorsNeedingPortfolioMigration = instructors.filter(
      (i) => i.portfolioImages &&
      i.portfolioImages.length > 0 &&
      (!i.portfolioImageStorageIds || i.portfolioImageStorageIds.length < i.portfolioImages.length)
    ).length;

    const instructorsWithStorageId = instructors.filter((i) => i.profileImageStorageId).length;

    return {
      instructorsNeedingProfileMigration,
      instructorsNeedingPortfolioMigration,
      instructorsWithStorageId,
      totalInstructors: instructors.length,
    };
  },
});

type BackfillSummary = {
  processedInstructors: number;
  processedPortfolioImages: number;
  processedStudentResults: number;
  skipped: number;
  errors: Array<{ kind: string; id: string; message: string }>;
};

function absoluteUrl(baseUrl: string, url?: string): string | undefined {
  if (!url) return undefined;
  if (/^https?:\/\//i.test(url)) return url;
  const base = baseUrl.replace(/\/$/, "");
  const path = url.startsWith("/") ? url : `/${url}`;
  return `${base}${path}`;
}

function contentTypeForPath(path: string): string {
  const p = path.toLowerCase();
  if (p.endsWith(".png")) return "image/png";
  if (p.endsWith(".webp")) return "image/webp";
  if (p.endsWith(".gif")) return "image/gif";
  if (p.endsWith(".svg") || p.endsWith(".svgz")) return "image/svg+xml";
  return "image/jpeg"; // default
}

export const backfillImages = action({
  args: {
    baseUrl: v.string(),
    dryRun: v.optional(v.boolean()),
    includeStudentResults: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<BackfillSummary> => {
    const summary: BackfillSummary = {
      processedInstructors: 0,
      processedPortfolioImages: 0,
      processedStudentResults: 0,
      skipped: 0,
      errors: [],
    };

    // Ensure caller is admin (direct check, no side-effects)
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    // We can't use QueryCtx helpers directly in actions; verify admin by calling a query that enforces admin.
    try {
      await ctx.runQuery(api.instructors.getMigrationStatus, {} as any);
    } catch {
      throw new Error("Forbidden");
    }

    // Normalize to origin (accepts full URLs or paths; route also normalizes)
    let baseUrl = args.baseUrl;
    try {
      baseUrl = new URL(baseUrl).origin;
    } catch {
      baseUrl = baseUrl;
    }
    const includeStudentResults = args.includeStudentResults !== false;

    // PR 3: `instructors` is the canonical source. Iterate directly — there is
    // no separate profile table to consult.
    const instructors = await ctx.runQuery(
      api.instructors.listInstructorsInternal,
      {} as any
    );

    const maxItems = args.limit ?? Number.POSITIVE_INFINITY;
    let processedCount = 0;

    // Helper to upload one URL and return {storageId, url}
    const uploadFromUrl = async (srcUrl: string): Promise<{ storageId: string; url: string } | { error: string }> => {
      try {
        const res = await fetch(srcUrl);
        if (!res.ok) return { error: `GET ${res.status}` };
        const buf = await res.arrayBuffer();
        const postUrl = await ctx.runMutation(api.instructors.generateInstructorUploadUrl, {} as any);
        const ct = contentTypeForPath(srcUrl);
        const up = await fetch(postUrl, { method: "POST", headers: { "Content-Type": ct }, body: buf });
        if (!up.ok) return { error: `POST ${up.status}` };
        const { storageId } = await up.json() as { storageId: string };
        const url = (await ctx.runQuery(api.instructors.getStorageUrl, { storageId } as any)) ?? `convex://storage/${storageId}`;
        return { storageId, url };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    };

    // Backfill profile images and portfolio images for every instructor
    for (const inst of instructors as any[]) {
      if (processedCount >= maxItems) break;
      if (!inst?._id) continue;
      try {
        // Profile image
        if (!inst.profileImageStorageId && inst.profileImageUrl) {
          const src = absoluteUrl(baseUrl, inst.profileImageUrl);
          if (src && !args.dryRun) {
            const uploaded = await uploadFromUrl(src);
            if (!("error" in uploaded)) {
              await ctx.runMutation(
                api.instructors.updateInstructorProfileStorageId,
                {
                  instructorId: inst._id,
                  storageId: uploaded.storageId,
                  url: uploaded.url,
                } as any
              );
              summary.processedInstructors += 1;
            } else {
              summary.errors.push({ kind: "profile", id: inst.slug || inst._id, message: `upload failed for ${src}: ${uploaded.error}` });
            }
          }
          processedCount++;
        }

        // Portfolio images
        const urls: string[] = (inst.portfolioImages ?? []) as string[];
        const sids: string[] = (inst.portfolioImageStorageIds ?? []) as string[];
        const toProcess: number[] = urls.map((_, i) => i).filter((i) => !sids[i] && urls[i]);
        if (toProcess.length > 0) {
          const newUrls = [...urls];
          const newSids = [...sids];
          for (const i of toProcess) {
            if (processedCount >= maxItems) break;
            const src = absoluteUrl(baseUrl, urls[i]);
            if (src && !args.dryRun) {
              const uploaded = await uploadFromUrl(src);
              if (!("error" in uploaded)) {
                newUrls[i] = uploaded.url;
                newSids[i] = uploaded.storageId;
                summary.processedPortfolioImages += 1;
              } else {
                summary.errors.push({ kind: "portfolio", id: `${inst.slug || inst._id}[${i}]`, message: `upload failed for ${src}: ${uploaded.error}` });
              }
            }
            processedCount++;
          }
          if (!args.dryRun && toProcess.length > 0) {
            await ctx.runMutation(
              api.instructors.updateInstructorPortfolioStorageIds,
              {
                instructorId: inst._id,
                storageIds: newSids,
                urls: newUrls,
              } as any
            );
          }
        }
      } catch (e) {
        summary.errors.push({ kind: "instructor", id: inst.slug || inst._id, message: e instanceof Error ? e.message : String(e) });
        summary.skipped += 1;
      }
    }

    if (includeStudentResults) {
      const studentResults = await ctx.runQuery(api.instructors.listStudentResultsInternal, {} as any);
      for (const r of studentResults as any[]) {
        if (processedCount >= maxItems) break;
        try {
          if (!r.imageStorageId && r.imageUrl) {
            const src = absoluteUrl(baseUrl, r.imageUrl);
            if (src && !args.dryRun) {
              const uploaded = await uploadFromUrl(src);
              if (!('error' in uploaded)) {
                await ctx.runMutation(api.instructors.updateStudentResultStorageId, {
                  studentResultId: r._id,
                  storageId: uploaded.storageId,
                  url: uploaded.url,
                } as any);
                summary.processedStudentResults += 1;
              } else {
                summary.errors.push({ kind: "studentResult", id: r._id, message: `upload failed for ${src}: ${uploaded.error}` });
              }
            }
            processedCount++;
          }
        } catch (e) {
          summary.errors.push({ kind: "studentResult", id: r._id, message: e instanceof Error ? e.message : String(e) });
          summary.skipped += 1;
        }
      }
    }

    return summary;
  },
});

/**
 * Internal-only helpers to read and write without auth for maintenance/backfills.
 * Keep scope tight and reuse existing logic. These are intentionally not exported via api.*
 */

export const listInstructorsAll = internalQuery({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("instructors")
      .withIndex("by_deletedAt", (q) => q.eq("deletedAt", undefined))
      .collect();
  },
});

export const listStudentResultsAll = internalQuery({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("studentResults").collect();
  },
});

export const internalPatchInstructorProfileImageById = internalMutation({
  args: { instructorId: v.id("instructors"), storageId: v.string(), url: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.instructorId, {
      profileImageStorageId: args.storageId,
      profileImageUrl: args.url,
    });
    return { storageId: args.storageId, url: args.url };
  },
});

export const internalPatchInstructorPortfolioById = internalMutation({
  args: { instructorId: v.id("instructors"), storageIds: v.array(v.string()), urls: v.array(v.string()) },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.instructorId, {
      portfolioImageStorageIds: args.storageIds,
      portfolioImages: args.urls,
    });
    return { storageIds: args.storageIds, urls: args.urls };
  },
});

export const internalPatchStudentResultImage = internalMutation({
  args: { studentResultId: v.id("studentResults"), storageId: v.string(), url: v.string() },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.studentResultId, {
      imageStorageId: args.storageId,
      imageUrl: args.url,
    });
    return { storageId: args.storageId, url: args.url };
  },
});

/**
 * Internal writers for instructor image/profile fields. The legacy
 * `instructorProfiles` table has been dropped (PR 4), so these helpers now
 * patch `instructors` only. They remain as internal mutations because callers
 * (e.g. `backfillImagesForSlugs`) are actions that can't write to the DB
 * directly.
 */

/**
 * Appends a portfolio image (URL + storageId) to the `instructors` row.
 * Throws when the instructor row is missing.
 */
export const internalAtomicAddPortfolioImage = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    url: v.string(),
    storageId: v.string(),
  },
  // Explicit return type avoids the module self-reference cycle that arises
  // when callers in the same file do `return await ctx.runMutation(internal.X)`.
  returns: v.object({
    storageId: v.string(),
    url: v.string(),
    index: v.number(),
  }),
  handler: async (ctx, args): Promise<{ storageId: string; url: string; index: number }> => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) throw new Error("Instructor not found");

    const currentUrls = instructor.portfolioImages ?? [];
    const newUrls = [...currentUrls, args.url];
    const newStorageIds = [...(instructor.portfolioImageStorageIds ?? []), args.storageId];

    await ctx.db.patch(args.instructorId, {
      portfolioImages: newUrls,
      portfolioImageStorageIds: newStorageIds,
    });

    return {
      storageId: args.storageId,
      url: args.url,
      index: currentUrls.length,
    };
  },
});

/**
 * Replaces the full portfolio image list (URLs + storageIds) on `instructors`.
 * Used by the admin upload route which reads the current list client-side and
 * writes back the appended version.
 */
export const internalAtomicSetPortfolioImages = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    urls: v.array(v.string()),
    storageIds: v.array(v.string()),
  },
  returns: v.object({
    urls: v.array(v.string()),
    storageIds: v.array(v.string()),
  }),
  handler: async (ctx, args): Promise<{ urls: string[]; storageIds: string[] }> => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) throw new Error("Instructor not found");

    await ctx.db.patch(args.instructorId, {
      portfolioImages: args.urls,
      portfolioImageStorageIds: args.storageIds,
    });

    return { urls: args.urls, storageIds: args.storageIds };
  },
});

/**
 * Sets the profile picture (URL + storageId) on `instructors`.
 * Replaces the bodies of addInstructorProfileImage and updateInstructorProfileStorageId.
 */
export const internalAtomicSetProfileImage = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    url: v.string(),
    storageId: v.string(),
  },
  returns: v.object({
    url: v.string(),
    storageId: v.string(),
  }),
  handler: async (ctx, args): Promise<{ url: string; storageId: string }> => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) throw new Error("Instructor not found");

    await ctx.db.patch(args.instructorId, {
      profileImageUrl: args.url,
      profileImageStorageId: args.storageId,
    });

    return { storageId: args.storageId, url: args.url };
  },
});

/**
 * Patches profile fields on `instructors` and stamps `updatedAt`. All writes
 * happen inside a single transaction; callers don't need any outer
 * `ctx.db.patch` calls.
 */
export const internalAtomicUpdateProfileFields = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    fields: v.any(),
  },
  returns: v.object({
    updatedFields: v.array(v.string()),
  }),
  handler: async (
    ctx,
    args
  ): Promise<{ updatedFields: string[] }> => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) throw new Error("Instructor not found");

    const fields = (args.fields ?? {}) as Record<string, unknown>;
    const instructorsPatch: Record<string, unknown> = { updatedAt: Date.now(), ...fields };

    if (Object.keys(fields).length === 0) {
      await ctx.db.patch(args.instructorId, { updatedAt: Date.now() } as Partial<Doc<"instructors">>);
      return { updatedFields: [] };
    }

    await ctx.db.patch(args.instructorId, instructorsPatch as Partial<Doc<"instructors">>);

    return { updatedFields: Object.keys(fields) };
  },
});

/**
 * Full-update internal helper used by the admin `updateInstructor` mutation.
 * Writes all provided fields plus `updatedAt` to `instructors` in a single
 * transaction. Callers do not need any outer `ctx.db.patch` calls.
 */
export const internalAtomicFullUpdateInstructor = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    fields: v.any(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) throw new Error("Instructor not found");

    const allFields = (args.fields ?? {}) as Record<string, unknown>;
    // Greptile P2 (round 2): normalize the email field on write so the
    // `by_email` index lookup in `getInstructorByEmailInternal` and
    // `getInstructorLinkingStatusForCurrentUser` stays reliable. Any
    // non-string value is left untouched; the admin form already coerces
    // `null` → undefined before reaching this helper.
    if (typeof allFields.email === "string") {
      allFields.email = allFields.email.toLowerCase().trim();
    }
    const instructorsPatch: Record<string, unknown> = {
      updatedAt: Date.now(),
      ...allFields,
    };
    await ctx.db.patch(args.instructorId, instructorsPatch as Partial<Doc<"instructors">>);

    return null;
  },
});

/**
 * HUC-46: raw instructor lookup used by the one-shot Supabase → Convex
 * inventory backfill HTTP action.
 *
 * Unlike `getInstructorBySlug` (the public query), this helper does NOT
 * apply visibility rules — `isListed === false` and soft-deleted rows
 * still resolve, because the backfill is a server-to-server bootstrap
 * that should NOT be silently dropping inventory rows whose Supabase
 * counterpart was the source of truth.
 *
 * Internal: only callable from server-side code via
 * `ctx.runQuery(internal.instructors.internalGetInstructorBySlugForBackfill, ...)`.
 */
export const internalGetInstructorBySlugForBackfill = internalQuery({
  args: { slug: v.string() },
  returns: v.union(v.null(), v.any()),
  handler: async (ctx, args) => {
    // Greptile P1 (round 9): this lookup must use the SAME
    // visibility policy as `getPublicInventoryBySlug`. The
    // previous "active first" policy filtered only `!deletedAt`,
    // so a slug with both a soft-deleted row and an UNLISTED
    // active replacement would patch the unlisted row while the
    // public read served the replacement — a silent split where
    // the backfill reports success but the live instructor's
    // inventory is untouched.
    //
    // Mirror the public-read visibility rules exactly:
    //   1. Prefer rows that are not soft-deleted AND listed.
    //   2. Fall back to non-deleted (covers transient unlisted
    //      states where the operator is mid-edit).
    //   3. Otherwise null (every row is hidden).
    const candidates = await ctx.db
      .query("instructors")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .collect();
    if (candidates.length === 0) return null;
    const visibleAndActive = candidates.filter(
      (c) => !c.deletedAt && c.isListed !== false
    );
    if (visibleAndActive.length > 0) return visibleAndActive[0];
    const active = candidates.filter((c) => !c.deletedAt);
    if (active.length > 0) return active[0];
    return null;
  },
});

/**
 * HUC-46: conditional inventory patch used by the one-shot Supabase →
 * Convex backfill HTTP action.
 *
 * Skips any field whose Convex value is already set (non-null AND
 * non-undefined AND non-zero). This is the safeguard against
 * overwriting live inventory that Kajabi decrements have already
 * touched: a Convex row that PR #873 has driven from `null` → `0`
 * is treated as "untouched" and patched; a row that already has
 * a real value (e.g. `3` from a 1-of-3 admin hand-off, or `2`
 * after two Kajabi purchases) is left alone.
 *
 * Pass `force: true` to bypass the conditional check and overwrite
 * unconditionally. The default never overwrites a non-null,
 * non-zero value.
 *
 * Internal: only callable from server-side code via
 * `ctx.runMutation(internal.instructors.internalBackfillInventory, ...)`.
 */
export const internalBackfillInventory = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    oneOnOneInventory: v.optional(v.number()),
    groupInventory: v.optional(v.number()),
    /**
     * Force-overwrite every provided field. Used by the destructive
     * `FORCE_ALL=1` backfill mode where the operator explicitly
     * accepts the blast radius.
     */
    force: v.optional(v.boolean()),
    /**
     * Per-field force flags. Greptile P1 (round 17): the previous
     * FORCE=1 retry resend overwrote BOTH inventory fields for an
     * instructor even when only one was reported as skipped. If a
     * Kajabi purchase decremented the other field between phase 1
     * and phase 2, the retry replaced the live count with the
     * stale Supabase value — potentially reopening a sold-out
     * offer. `forceOneOnOne` / `forceGroup` let the caller force
     * ONLY the field that was skipped, preserving the live state
     * of the untouched field. Implies no effect when `force: true`
     * is set (global override still wins).
     */
    forceOneOnOne: v.optional(v.boolean()),
    forceGroup: v.optional(v.boolean()),
  },
  returns: v.object({
    patched: v.array(v.string()),
    skipped: v.array(v.string()),
  }),
  handler: async (ctx, args) => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) throw new Error("Instructor not found");

    const patched: string[] = [];
    const skipped: string[] = [];
    const updates: Record<string, number> = {};

    if (args.oneOnOneInventory !== undefined) {
      const existing = instructor.oneOnOneInventory;
      const alreadyMatches =
        typeof existing === "number" && existing === args.oneOnOneInventory;
      const alreadyTouched =
        typeof existing === "number" && existing !== 0 && !alreadyMatches;
      const fieldForce = args.force === true || args.forceOneOnOne === true;
      if (alreadyMatches) {
        // Idempotent no-op: Convex already equals the legacy
        // value. Not a real skip — the backfill script counts
        // such rows as "already reconciled" rather than
        // "incomplete migration".
      } else if (alreadyTouched && !fieldForce) {
        // Greptile P1 (round 12): a Convex field of `0` is a
        // REAL value (Kajabi decremented the row to zero). The
        // previous condition `existing !== 0` allowed the
        // backfill to overwrite a sold-out zero with the stale
        // Supabase legacy, advertising a sold-out offer as
        // available on the public page. Skip zero the same way
        // we skip any non-zero — only patch fields that have
        // never been written (undefined).
        skipped.push("oneOnOneInventory");
      } else if (typeof existing === "number" && existing === 0 && !fieldForce) {
        // Real sold-out — never restore from Supabase without
        // explicit FORCE=1 / forceOneOnOne=1.
        skipped.push("oneOnOneInventory");
      } else {
        updates.oneOnOneInventory = args.oneOnOneInventory;
        patched.push("oneOnOneInventory");
      }
    }

    if (args.groupInventory !== undefined) {
      const existing = instructor.groupInventory;
      const alreadyMatches =
        typeof existing === "number" && existing === args.groupInventory;
      const alreadyTouched =
        typeof existing === "number" && existing !== 0 && !alreadyMatches;
      const fieldForce = args.force === true || args.forceGroup === true;
      if (alreadyMatches) {
        // Idempotent no-op: see oneOnOneInventory comment above.
      } else if (alreadyTouched && !fieldForce) {
        // See oneOnOneInventory comment above.
        skipped.push("groupInventory");
      } else if (typeof existing === "number" && existing === 0 && !fieldForce) {
        // Real sold-out — never restore from Supabase without
        // explicit FORCE=1 / forceGroup=1.
        skipped.push("groupInventory");
      } else {
        updates.groupInventory = args.groupInventory;
        patched.push("groupInventory");
      }
    }

    if (patched.length > 0) {
      await ctx.db.patch(args.instructorId, {
        ...updates,
        updatedAt: Date.now(),
      });
    }

    return { patched, skipped };
  },
});

/**
 * Internal backfill scoped to specific slugs.
 * Fetches images from a source site, uploads to Convex Storage, and updates the `instructors` table.
 */
export const backfillImagesForSlugs = internalAction({
  args: {
    baseUrl: v.string(),
    slugs: v.array(v.string()),
    includeStudentResults: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<BackfillSummary> => {
    const summary: BackfillSummary = {
      processedInstructors: 0,
      processedPortfolioImages: 0,
      processedStudentResults: 0,
      skipped: 0,
      errors: [],
    };

    // Normalize origin
    let sourceOrigin = args.baseUrl;
    try {
      sourceOrigin = new URL(sourceOrigin).origin;
    } catch {
      sourceOrigin = sourceOrigin;
    }

    const maxItems = args.limit ?? Number.POSITIVE_INFINITY;
    let processedCount = 0;

    const abs = (url?: string): string | undefined => {
      if (!url) return undefined;
      if (/^https?:\/\//i.test(url)) return url;
      const base = sourceOrigin.replace(/\/$/, "");
      const path = url.startsWith("/") ? url : `/${url}`;
      return `${base}${path}`;
    };

    const contentTypeForPath = (p: string): string => {
      const s = p.toLowerCase();
      if (s.endsWith(".png")) return "image/png";
      if (s.endsWith(".webp")) return "image/webp";
      if (s.endsWith(".gif")) return "image/gif";
      if (s.endsWith(".svg") || s.endsWith(".svgz")) return "image/svg+xml";
      return "image/jpeg";
    };

    const uploadFromUrl = async (src: string): Promise<{ storageId: string; url: string } | { error: string }> => {
      try {
        const r = await fetch(src);
        if (!r.ok) return { error: `GET ${r.status}` };
        const buf = await r.arrayBuffer();
        const postUrl = await ctx.runMutation(api.instructors.generateInstructorUploadUrl, {} as any);
        const ct = contentTypeForPath(src);
        const up = await fetch(postUrl, { method: "POST", headers: { "Content-Type": ct }, body: buf });
        if (!up.ok) return { error: `POST ${up.status}` };
        const { storageId } = (await up.json()) as { storageId: string };
        const url = (await ctx.runQuery(api.instructors.getStorageUrl, { storageId } as any)) ?? `convex://storage/${storageId}`;
        return { storageId, url };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    };

    // PR 3: `instructors` is the canonical source; iterate directly.
    const instructors = await ctx.runQuery(
      internal.instructors.listInstructorsAll,
      {}
    );

    const allowed = new Set(args.slugs.map((s) => s.trim()).filter(Boolean));

    // Process selected slugs
    for (const inst of (instructors as any[])) {
      if (processedCount >= maxItems) break;
      const slug: string | undefined = inst.slug;
      if (!slug || !allowed.has(slug)) continue;
      if (!inst?._id) continue;
      try {
        // Profile image
        if (!inst.profileImageStorageId && inst.profileImageUrl) {
          const src = abs(inst.profileImageUrl);
          if (src) {
            const uploaded = await uploadFromUrl(src);
            if (!("error" in uploaded)) {
              await ctx.runMutation(
                internal.instructors.internalAtomicSetProfileImage,
                {
                  instructorId: inst._id,
                  storageId: uploaded.storageId,
                  url: uploaded.url,
                } as any
              );
              summary.processedInstructors += 1;
            } else {
              summary.errors.push({ kind: "profile", id: slug, message: `upload failed for ${src}: ${uploaded.error}` });
            }
          }
          processedCount++;
        }

        // Portfolio images
        const urls: string[] = (inst.portfolioImages ?? []) as string[];
        const sids: string[] = (inst.portfolioImageStorageIds ?? []) as string[];
        const toProcess: number[] = urls.map((_, i) => i).filter((i) => !sids[i] && urls[i]);
        if (toProcess.length > 0) {
          const newUrls = [...urls];
          const newSids = [...sids];
          for (const i of toProcess) {
            if (processedCount >= maxItems) break;
            const src = abs(urls[i]);
            if (src) {
              const uploaded = await uploadFromUrl(src);
              if (!("error" in uploaded)) {
                newUrls[i] = uploaded.url;
                newSids[i] = uploaded.storageId;
                summary.processedPortfolioImages += 1;
              } else {
                summary.errors.push({ kind: "portfolio", id: `${slug}[${i}]`, message: `upload failed for ${src}: ${uploaded.error}` });
              }
            }
            processedCount++;
          }
          if (toProcess.length > 0) {
            await ctx.runMutation(
              internal.instructors.internalAtomicSetPortfolioImages,
              {
                instructorId: inst._id,
                storageIds: newSids,
                urls: newUrls,
              } as any
            );
          }
        }
      } catch (e) {
        summary.errors.push({ kind: "instructor", id: slug, message: e instanceof Error ? e.message : String(e) });
        summary.skipped += 1;
      }
    }

    if (args.includeStudentResults !== false) {
      const studentResults = await ctx.runQuery(internal.instructors.listStudentResultsAll, {});
      // PR 3: only include student results whose instructor slug is in the
      // allowed set. `instructors._id` is the canonical reference; iterate
      // the already-loaded instructor list to collect their ids.
      const allowedInstructorIds = new Set(
        (instructors as any[])
          .filter((i) => i?.slug && allowed.has(i.slug))
          .map((i) => i._id)
          .filter(Boolean)
      );
      for (const r of studentResults as any[]) {
        if (processedCount >= maxItems) break;
        try {
          if (!allowedInstructorIds.has(r.instructorId)) continue;
          if (!r.imageStorageId && r.imageUrl) {
            const src = abs(r.imageUrl);
            if (src) {
              const uploaded = await uploadFromUrl(src);
              if (!("error" in uploaded)) {
                await ctx.runMutation(internal.instructors.internalPatchStudentResultImage, {
                  studentResultId: r._id,
                  storageId: uploaded.storageId,
                  url: uploaded.url,
                } as any);
                summary.processedStudentResults += 1;
              } else {
                summary.errors.push({ kind: "studentResult", id: r._id, message: `upload failed for ${src}: ${uploaded.error}` });
              }
            }
            processedCount++;
          }
        } catch (e) {
          summary.errors.push({ kind: "studentResult", id: r._id, message: e instanceof Error ? e.message : String(e) });
          summary.skipped += 1;
        }
      }
    }

    return summary;
  },
});

export const getInstructorByUserIdExternal = query({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const instructor = await ctx.db
      .query("instructors")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (!instructor) return null;
    const profileImageUrl = await getFreshProfileUrl(ctx, instructor.profileImageStorageId, instructor.profileImageUrl);
    return withoutInstructorSecrets({ ...instructor, profileImageUrl });
  },
});

async function isAdminUser(ctx: QueryCtx, userId: string): Promise<boolean> {
  const userByUserId = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (userByUserId?.role === "admin") return true;
  const userByClerkId = await ctx.db
    .query("users")
    .withIndex("by_clerkId", (q) => q.eq("clerkId", userId))
    .first();
  return userByClerkId?.role === "admin";
}

/**
 * Returns a copy of an instructor document with server-only secrets
 * removed.
 *
 * `googleRefreshToken` is a long-lived Google OAuth credential. Public
 * queries must never return it — a Convex query is callable directly by
 * any signed-in browser. Server routes that talk to Google Calendar get
 * it from `getInstructorGoogleCredentialsInternal` through the
 * `CONVEX_HTTP_KEY`-gated `/instructors/google-credentials` endpoint.
 */
function withoutInstructorSecrets<
  T extends { googleRefreshToken?: string | undefined },
>(instructor: T): Omit<T, "googleRefreshToken"> {
  const { googleRefreshToken: _googleRefreshToken, ...rest } = instructor;
  return rest;
}

export const listInstructorsInternal = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");
    const instructors = await ctx.db
      .query("instructors")
      .withIndex("by_deletedAt", (q) => q.eq("deletedAt", undefined))
      .collect();
    return Promise.all(
      instructors.map(async (inst) => {
        const profileImageUrl = await getFreshProfileUrl(ctx, inst.profileImageStorageId, inst.profileImageUrl);
        return { ...inst, profileImageUrl };
      })
    );
  },
});

export const listStudentResultsInternal = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");
    return await ctx.db.query("studentResults").collect();
  },
});

/**
 * Returns the instructor matching the given userId, or null if not
 * authenticated. The Google refresh token is never included — see
 * `getInstructorGoogleCredentialsInternal` for the server-only path.
 */
export const getInstructorByUserId = query({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    const instructor = await ctx.db
      .query("instructors")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (!instructor) return null;
    const profileImageUrl = await getFreshProfileUrl(ctx, instructor.profileImageStorageId, instructor.profileImageUrl);
    return withoutInstructorSecrets({ ...instructor, profileImageUrl });
  },
});

/**
 * Linking status of the calling user, derived from
 * `ctx.auth.getUserIdentity()` server-side (no client-supplied userId).
 *
 * Returned discriminator lets the caller distinguish three failure modes
 * that `getInstructorByUserId` collapses into "no instructor":
 *
 *   - `linked`               — happy path; `instructorId` is usable
 *   - `no_instructor`        — caller has no Clerk identity, or no
 *                              instructor record matches by userId or
 *                              by email
 *   - `needs_reconciliation` — caller has an instructor record whose
 *                              `userId` is a Clerk ID that does NOT
 *                              match the caller's current Clerk
 *                              `subject`, but their email matches
 *                              the instructor record's email. This
 *                              is the silent-drop case from
 *                              `linkClerkUserToInstructor`:
 *                              the instructor signed in with a new
 *                              Clerk account (or lost the old one),
 *                              and the webhook refused to overwrite
 *                              the existing `userId`. Without this
 *                              signal, the caller sees an unhelpful
 *                              404 and has no path forward.
 *
 * Why a separate query instead of a richer return shape on
 * `getInstructorByUserId`:
 *   - `getInstructorByUserId` is called from ~30 places across
 *     apps/platform and apps/web. Changing its return type to a
 *     discriminator object would force every caller to update.
 *   - `getInstructorLinkingStatusForCurrentUser` is the
 *     narrow-surface fix: callers that only want the linked
 *     instructor keep using `getInstructorByUserId`; callers
 *     that want to surface reconciliation state call this query
 *     in addition.
 *
 * Security:
 *   - Uses `identity.subject` and `identity.email` server-side;
 *     no client-supplied user identifiers.
 *   - `by_email` is a top-level index, so the email lookup is
 *     bounded to instructors with that exact email. No need to
 *     gate by Clerk user.
 */
export const getInstructorLinkingStatusForCurrentUser = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { status: "no_instructor" as const };
    }
    const userId = identity.subject;

    // 1. Normal path: instructor exists for this Clerk user.
    const byUserId = await ctx.db
      .query("instructors")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first();
    if (byUserId) {
      return {
        status: "linked" as const,
        instructorId: byUserId._id,
      };
    }

// 2. Reconciliation path: caller has an instructor record
    //    bound to a DIFFERENT Clerk userId, but with the same
    //    email. Return the existing Clerk userId so the UI can
    //    tell the instructor "sign in with the email at X" or
    //    file an admin request to relink.
    //
    //    Skipped when the caller has no email on their Clerk
    //    identity — emails are optional on Clerk sessions, and
    //    we don't want to do an unfiltered scan.
    //
    //    Greptile P1 round 2 ("First Email Match Wins" /
    //    "Duplicate Emails Misidentify Instructors"):
    //    `by_email` is NOT unique — admin tooling can produce
    //    multiple rows for the same address (e.g. a placeholder
    //    `admin-${slug}` row + a real Clerk-linked row, or two
    //    Clerk-linked rows for two legitimately different
    //    instructors who happen to share an email). The previous
    //    `.first()` returned whichever row sorted first by `_id`,
    //    and if THAT row carried a placeholder userId (so the
    //    `isClerkUserId` guard rejected it) we returned
    //    `no_instructor` even when a valid reconciliation row
    //    existed.
    //
    //    Now we collect ALL matches from BOTH the `by_email` index
    //    AND the case-insensitive fallback scan — even when the
    //    index has hits, because a mixed-case row outside the
    //    index may still surface a more recent Clerk-linked row
    //    that the caller actually wants to relink with. The
    //    deduped set is sorted by `_creationTime` descending so
    //    the most recently-created row wins, which is the right
    //    answer in the common case (a stale placeholder shadowed
    //    by a fresh Clerk link, or two Clerk-linked rows where
    //    the second was the deliberate re-link). Then we walk the
    //    sorted list looking for the first row whose userId is a
    //    real Clerk ID and differs from the caller's subject.
    //
//    Greptile P2 round 2 ("Fallback Scan Can Miss"):
    //    Write paths now lowercase on insert/update
    //    (`createInstructorInternal`,
    //    `internalAtomicFullUpdateInstructor`), and the one-off
    //    `runNormalizeAllInstructorEmails` migration (see
    //    `convex/migrations.ts`) migrates legacy rows. The
    //    fallback scan stays as a safety net for any rows the
    //    migration hasn't reached yet, and is bounded by
    //    `FALLBACK_EMAIL_SCAN_BOUND` (=5000) to stay well under
    //    Convex's per-transaction document limit (8192). In steady
    //    state (after the migration runs) the index path finds
    //    everything and the fallback scans zero mixed-case rows
    //    because none remain — the bound is purely a defense in
    //    depth.
    const email = identity.email?.toLowerCase().trim();
    if (email) {
      const byEmail = await ctx.db
        .query("instructors")
        .withIndex("by_email", (q) => q.eq("email", email))
        .collect();
      const caseInsensitiveMatches = (
        await ctx.db.query("instructors").take(FALLBACK_EMAIL_SCAN_BOUND)
      ).filter((row) => row.email?.toLowerCase().trim() === email);
      const deduped = new Map<string, Doc<"instructors">>();
      for (const row of byEmail) deduped.set(row._id, row);
      for (const row of caseInsensitiveMatches) deduped.set(row._id, row);
      const sortedByRecency = [...deduped.values()].sort(
        (a, b) => (b._creationTime ?? 0) - (a._creationTime ?? 0),
      );
      for (const row of sortedByRecency) {
        if (row.userId && isClerkUserId(row.userId) && row.userId !== userId) {
          return {
            status: "needs_reconciliation" as const,
            instructorId: row._id,
            email,
            existingClerkUserId: row.userId,
          };
        }
      }
    }

    return { status: "no_instructor" as const };
  },
});

export const getCurrentInstructor = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return null;
    }
    const instructor = await ctx.db
      .query("instructors")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (!instructor) return null;
    const profileImageUrl = await getFreshProfileUrl(ctx, instructor.profileImageStorageId, instructor.profileImageUrl);
    return withoutInstructorSecrets({ ...instructor, profileImageUrl });
  },
});

/**
 * Returns the instructor matching the given email, or null if not
 * authenticated. Used by the Google OAuth callback to find the record
 * that needs linking to the signed-in user, so it stays callable for
 * rows owned by someone else — but never returns the refresh token.
 */
export const getInstructorByEmail = query({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    const instructor = await ctx.db
      .query("instructors")
      .withIndex("by_email", (q) => q.eq("email", args.email.toLowerCase()))
      .first();
    if (!instructor) return null;
    const profileImageUrl = await getFreshProfileUrl(ctx, instructor.profileImageStorageId, instructor.profileImageUrl);
    return withoutInstructorSecrets({ ...instructor, profileImageUrl });
  },
});

/**
 * Returns the instructor document by id, or null if not authenticated.
 *
 * Any signed-in user can read an instructor's scheduling profile (the
 * booking and availability routes rely on this), but the Google
 * refresh token is never included — no client needs it.
 */
export const getInstructorById = query({
  args: { id: v.id("instructors") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    const instructor = await ctx.db.get(args.id);
    if (!instructor) return null;
    const profileImageUrl = await getFreshProfileUrl(ctx, instructor.profileImageStorageId, instructor.profileImageUrl);
    return withoutInstructorSecrets({ ...instructor, profileImageUrl });
  },
});

/**
 * Server-only accessor for the Google OAuth credential.
 *
 * Public instructor queries deliberately omit `googleRefreshToken`: a
 * Convex query can be called directly by any signed-in browser, so
 * returning it there let any authenticated user read any instructor's
 * Google credential. The Next.js routes that talk to Google Calendar
 * fetch it through the `CONVEX_HTTP_KEY`-gated
 * `/instructors/google-credentials` endpoint, which wraps this query.
 */
export const getInstructorGoogleCredentialsInternal = internalQuery({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) return null;
    return {
      googleRefreshToken: instructor.googleRefreshToken ?? null,
      googleCalendarId: instructor.googleCalendarId ?? null,
      googleAvailabilityCalendarIds: instructor.googleAvailabilityCalendarIds ?? [],
    };
  },
});

export const getInstructorNameById = query({
  args: { id: v.id("instructors") },
  handler: async (ctx, args) => {
    const instructor = await ctx.db.get(args.id);
    if (!instructor) return null;
    return instructor.name ?? null;
  },
});

/** Returns non-deleted instructors matching the given ids. */
export const getInstructorsByIds = query({
  args: { ids: v.array(v.id("instructors")) },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    
    const instructors = await Promise.all(
      args.ids.map((id) => ctx.db.get(id))
    );
    
    const filtered = instructors.filter((inst): inst is Doc<"instructors"> => inst !== null && !inst.deletedAt);
    return Promise.all(
      filtered.map(async (inst) => {
        const profileImageUrl = await getFreshProfileUrl(ctx, inst.profileImageStorageId, inst.profileImageUrl);
        return withoutInstructorSecrets({ ...inst, profileImageUrl });
      })
    );
  },
});

/** Returns the instructor document matching the given slug. */
export const getInstructorBySlug = query({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    // A slug can have more than one row: a soft-deleted historical
    // instructor plus a live replacement. `.first()` could return the
    // deleted row and make the public profile 404 even though a visible
    // instructor exists at that slug (the same trap
    // `getPublicInventoryBySlug` documents). Prefer a non-deleted row.
    const candidates = await ctx.db
      .query("instructors")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .collect();
    if (candidates.length === 0) return null;
    // Deleted instructors have no public profile. Do not fall back to a
    // deleted row: the allow-listed response below intentionally omits
    // `deletedAt`, so callers cannot distinguish it from a live row.
    const instructor = candidates.find((c) => c.deletedAt === undefined);
    if (!instructor) return null;
    if (instructor.isListed === false) return null;

    const profileImageUrl = await getFreshProfileUrl(
      ctx,
      instructor.profileImageStorageId,
      instructor.profileImageUrl
    );
    const portfolioImages = await getFreshPortfolioUrls(
      ctx,
      instructor.portfolioImageStorageIds,
      instructor.portfolioImages
    );

    // PR 3: explicitly allow-list the public-facing fields. The query is
    // unauthenticated (public instructor profile pages), so we must NOT spread
    // the full `instructors` document — that would leak calendar, Discord,
    // scheduling metadata, and other operational fields to the public.
    return {
      _id: instructor._id,
      _creationTime: instructor._creationTime,
      slug: instructor.slug,
      userId: instructor.userId,
      name: instructor.name,
      email: instructor.email,
      tagline: instructor.tagline,
      bio: instructor.bio,
      specialties: instructor.specialties,
      background: instructor.background,
      socials: instructor.socials,
      profileImageUrl,
      portfolioImages,
      profileImageStorageId: instructor.profileImageStorageId,
      profileImageUploadPath: instructor.profileImageUploadPath,
      isActive: instructor.isActive,
      isNew: instructor.isNew,
      legacyInstructorRef: instructor.legacyInstructorRef,
      instructorId: instructor._id,
      oneOnOneInventory: (instructor as any).oneOnOneInventory ?? 0,
      groupInventory: (instructor as any).groupInventory ?? 0,
      useKajabiCheckout: (instructor as any).useKajabiCheckout ?? false,
      kajabiCheckoutUrlOneOnOne: (instructor as any).kajabiCheckoutUrlOneOnOne,
      kajabiCheckoutUrlGroup: (instructor as any).kajabiCheckoutUrlGroup,
    };
  },
});

/**
 * Resolves an instructor for CHECKOUT, without the public-listing filter.
 *
 * `getInstructorBySlug` returns null for `isListed === false`, which is right
 * for the public profile but wrong for checkout: per D-6, an unlisted
 * instructor is "not publicly displayed", not "not sellable". An instructor
 * who mentors privately (listed=false, active=true) must still be purchasable
 * by direct link and renewal.
 *
 * Returns the row plus an `available` flag instead of hiding it, so the
 * checkout page can say "not accepting students" rather than failing to load
 * products. A soft-deleted instructor is not returned at all.
 */
export const getCheckoutInstructorBySlug = query({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const candidates = await ctx.db
      .query("instructors")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .collect();
    const live = candidates.filter((c) => !c.deletedAt);
    if (live.length === 0) return null;

    // A slug can be shared by a hidden historical row and its live
    // replacement; prefer the row that is accepting students.
    const instructor = live.find((c) => c.isActive !== false) ?? live[0];

    return {
      _id: instructor._id,
      instructorId: instructor._id,
      slug: instructor.slug,
      name: instructor.name,
      isActive: instructor.isActive !== false,
      isListed: instructor.isListed !== false,
      available: instructor.isActive !== false,
      oneOnOneInventory: instructor.oneOnOneInventory ?? 0,
      groupInventory: instructor.groupInventory ?? 0,
      kajabiCheckoutUrlOneOnOne: instructor.kajabiCheckoutUrlOneOnOne,
      kajabiCheckoutUrlGroup: instructor.kajabiCheckoutUrlGroup,
    };
  },
});

/** HUC-46: narrow public read for the marketing public offer page.
 *
 * Returns ONLY the inventory fields the public offer page needs to
 * decide between "Sold Out / Join Waitlist" vs "Buy (Kajabi checkout)".
 * Intentionally does NOT return the full `instructors` document —
 * `getInstructorBySlug` already serves the full public shape for
 * marketing pages that need the profile. This query exists so the
 * public inventory read path can be cheaply subscribed to from a
 * client component (the marketing `OffersSection`) without paying
 * the egress cost of the full document on every inventory update.
 *
 * Returns `null` if the slug does not exist or the instructor is
 * unlisted / soft-deleted, matching `getInstructorBySlug`'s
 * visibility rules. The HTTP wrapper at `/inventory/get-public-by-slug`
 * (in `convex/http.ts`) serialises `null` as a 404 so callers can
 * distinguish "no such instructor" from "instructor exists with
 * zero inventory".
 */
export const getPublicInventoryBySlug = query({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    // Greptile P1: `.first()` could return a soft-deleted row
    // when a slug has both a deleted historical instructor and
    // an active replacement. The route would map the resulting
    // `null` to "not publicly visible" → zeros, hiding the live
    // instructor's available inventory from the public page.
    // Mirror the backfill's "active first" policy: collect all
    // rows at the slug, prefer a non-deleted + listed row, and
    // only return null if every row is hidden.
    const candidates = await ctx.db
      .query("instructors")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .collect();
    if (candidates.length === 0) return null;
    const visible = candidates.filter(
      (c) => !c.deletedAt && c.isListed !== false
    );
    if (visible.length === 0) return null;
    const instructor = visible[0];

    // Return `null` vs `number` per field so callers can
    // distinguish "Convex has been touched (a real zero from a
    // Kajabi purchase is meaningful)" from "Convex has not been
    // touched yet (a zero here just means 'unset, fall back to
    // Supabase during the rollout window')". Defaulting to 0
    // here would let the public route advertise a sold-out offer
    // as available whenever the Supabase baseline is non-zero.
    const oneRaw = (instructor as any).oneOnOneInventory;
    const groupRaw = (instructor as any).groupInventory;
    return {
      slug: instructor.slug,
      oneOnOneInventory: typeof oneRaw === "number" ? oneRaw : null,
      groupInventory: typeof groupRaw === "number" ? groupRaw : null,
    };
  },
});

// PR #convex-egress-5: cap public/admin instructor listings and return a
// narrow shape so we don't stream full portfolios to listing pages.
const DEFAULT_INSTRUCTOR_LIST_LIMIT = 100;

// Hard upper bound on the limit arg accepted by public instructor-listing
// queries. Even though the Next.js /api/admin/instructors route clamps
// pageSize to 500, this query is also callable directly from authenticated
// admin clients, so the trust boundary must enforce the cap itself.
const MAX_PUBLIC_INSTRUCTOR_LIST_LIMIT = 500;

type InstructorListItem = {
  _id: Id<"instructors">;
  _creationTime: number;
  userId?: string;
  name?: string;
  slug?: string;
  email?: string;
  tagline?: string;
  bio?: string;
  profileImageUrl?: string;
  specialties?: string[];
  isActive?: boolean;
  isNew?: boolean;
  isListed?: boolean;
  oneOnOneInventory?: number;
  groupInventory?: number;
  maxActiveStudents?: number;
  activeStudentCount?: number;
  createdAt?: number;
  deletedAt?: number;
  isCompletelySoldOut?: boolean;
  /** False when the instructor exists but is not accepting new students. */
  available?: boolean;
  useKajabiCheckout?: boolean;
};

async function toInstructorListItem(
  ctx: QueryCtx,
  inst: Doc<"instructors">,
  extra?: {
    isCompletelySoldOut?: boolean;
    activeStudentCount?: number;
    available?: boolean;
  }
): Promise<InstructorListItem> {
  const profileImageUrl = await getFreshProfileUrl(
    ctx,
    inst.profileImageStorageId,
    inst.profileImageUrl
  );
  return {
    _id: inst._id,
    _creationTime: inst._creationTime,
    userId: inst.userId,
    name: inst.name,
    slug: inst.slug,
    email: inst.email,
    tagline: inst.tagline,
    bio: inst.bio,
    profileImageUrl,
    specialties: inst.specialties,
    isActive: inst.isActive,
    isNew: inst.isNew,
    isListed: inst.isListed,
    oneOnOneInventory: (inst as any).oneOnOneInventory ?? 0,
    groupInventory: (inst as any).groupInventory ?? 0,
    maxActiveStudents: (inst as any).maxActiveStudents,
    activeStudentCount: extra?.activeStudentCount,
    createdAt: inst._creationTime,
    deletedAt: inst.deletedAt,
    isCompletelySoldOut: extra?.isCompletelySoldOut,
    available: extra?.available ?? inst.isActive !== false,
    useKajabiCheckout: inst.useKajabiCheckout ?? false,
  };
}

/** Returns all non-deleted instructors. Requires authentication. */
export const listInstructors = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    const limit = args.limit ?? DEFAULT_INSTRUCTOR_LIST_LIMIT;
    const instructors = await ctx.db
      .query("instructors")
      .withIndex("by_deletedAt", (q) => q.eq("deletedAt", undefined))
      .take(limit);
    return Promise.all(
      instructors.map(async (inst) => toInstructorListItem(ctx, inst))
    );
  },
});

/** Returns active instructors with inventory, excluding sensitive fields. Requires authentication. */
export const getActiveInstructors = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    const limit = args.limit ?? DEFAULT_INSTRUCTOR_LIST_LIMIT;
    const instructors = await ctx.db
      .query("instructors")
      .withIndex("by_deletedAt", (q) => q.eq("deletedAt", undefined))
      .filter((q) => q.gt(q.field("oneOnOneInventory"), 0))
      .take(limit);
    return Promise.all(
      instructors.map(async (inst) => toInstructorListItem(ctx, inst))
    );
  },
});

/** Returns publicly available instructors (non-deleted), with a computed sold-out flag per their active offerings. */
export const getPublicInstructors = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = args.limit ?? DEFAULT_INSTRUCTOR_LIST_LIMIT;
    // Fetch non-deleted, publicly listed instructors. `isActive === false`
    // is intentionally INCLUDED: a listed instructor who is paused should be
    // visible as "currently unavailable" (D-6), not silently disappear.
    // `isListed === false` stays hidden (private/secret instructors and rows
    // being retired before deletion).
    const publicVisible = await ctx.db
      .query("instructors")
      .withIndex("by_deletedAt", (q) => q.eq("deletedAt", undefined))
      .filter((q) => q.neq(q.field("isListed"), false))
      .take(limit);

    return Promise.all(
      publicVisible.map(async (inst) => {
        // Determine offered mentorship types from active products
        const products = await ctx.db
          .query("products")
          .withIndex("by_instructorId", (q) => q.eq("instructorId", inst._id))
          .collect();

        const activeProducts = products.filter((p) => p.active && !p.deletedAt);
        const offeredTypes = Array.from(
          new Set(
            activeProducts
              .map((p) => p.mentorshipType)
              .filter((t): t is string => typeof t === "string")
          )
        );

        let isCompletelySoldOut = false;
        if (offeredTypes.length > 0) {
          const oneOnOneInv = (inst as any).oneOnOneInventory ?? 0;
          const groupInv = (inst as any).groupInventory ?? 0;
          isCompletelySoldOut = offeredTypes.every((t) => {
            if (t === "one-on-one") return oneOnOneInv === 0;
            if (t === "group") return groupInv === 0;
            // Unknown type: treat as not sold out
            return false;
          });
        }

        const item = await toInstructorListItem(ctx, inst, {
          isCompletelySoldOut,
          available: inst.isActive !== false,
        });
        // Public projection: never stream `email` or the Clerk `userId`
        // to an unauthenticated client.
        const { email: _email, userId: _userId, ...publicItem } = item;
        return publicItem;
      })
    );
  },
});

/**
 * HUC-46 Phase 3 prerequisite check (Greptile P1, PR #883 round 22):
 * Returns the slug + raw inventory fields for every public-listed
 * (non-deleted, active, listed) instructor. Unlike
 * `getPublicInstructors`, this query returns the RAW `oneOnOneInventory`
 * and `groupInventory` values (`null` for never-written, `number` for
 * touched) so the caller can detect "Convex has never been touched
 * for this instructor" — the exact signal the Phase 3 narrow SQL
 * migration's preflight check needs. The backfill script uses this
 * via the auth-gated HTTP wrapper at
 * `/inventory/list-public-instructor-slugs-for-backfill` in
 * `convex/http.ts`.
 *
 * The query is INTERNAL — not callable from the public client. The
 * HTTP wrapper requires `Authorization: Bearer ${CONVEX_HTTP_KEY}`.
 *
 * Greptile P2 round 25: declared as `internalQuery` so a client
 * cannot call it directly to dump every public-listed
 * instructor's raw inventory + unset-field state. Only the
 * auth-gated HTTP action invokes it via `internal`.
 */
export const listPublicInstructorSlugsForBackfill = internalQuery({
  args: {},
  handler: async (ctx) => {
    // Paginate the by_deletedAt index. Same pageSize + iteration cap
    // pattern as `getConnectedInstructorsForAdmin`: 8000 reads / 200
    // = 40 pages max, so a sparse active set yields the most
    // instructors possible before Convex's 8192-doc budget refuses.
    const pageSize = 200;
    const maxIterations = 40;
    const out: Array<{
      slug: string;
      oneOnOneInventory: number | null;
      groupInventory: number | null;
    }> = [];
    let cursor: string | null = null;
    let iterations = 0;
    while (iterations < maxIterations) {
      iterations++;
      const result = await ctx.db
        .query("instructors")
        .withIndex("by_deletedAt", (q) => q.eq("deletedAt", undefined))
        .paginate({ numItems: pageSize, cursor });
      for (const inst of result.page) {
        if (inst.deletedAt !== undefined) continue;
        // Greptile P1 round 26: mirror getPublicInventoryBySlug
        // exactly. The previous isActive === false → continue filter
        // skipped inactive-but-listed instructors whose slug still
        // resolves through the public route. The per-slug lookup
        // (which the marketing route uses) only filters
        // !deletedAt && isListed !== false, so this scan must match
        // that intersection or it can miss reachable instructors.
        if (inst.isListed === false) continue;
        if (typeof inst.slug !== "string" || inst.slug.length === 0) continue;
        const oneRaw = (inst as any).oneOnOneInventory;
        const groupRaw = (inst as any).groupInventory;
        out.push({
          slug: inst.slug,
          oneOnOneInventory: typeof oneRaw === "number" ? oneRaw : null,
          groupInventory: typeof groupRaw === "number" ? groupRaw : null,
        });
      }
      if (result.isDone) break;
      cursor = result.continueCursor;
      // Greptile P1 round 24: if we exhaust the iteration cap on a
      // page that is still full, we cannot guarantee we read every
      // public instructor — fail loudly rather than silently return
      // a partial result. The HUC-46 team has < 100 instructors
      // today so the cap should never fire; if it ever does, it
      // signals an organic-growth scenario that needs a redesigned
      // cursor (e.g. chunk-by-slug) before Phase 3 can be applied.
      if (iterations === maxIterations && result.page.length === pageSize) {
        throw new Error(
          `listPublicInstructorSlugsForBackfill: iteration cap (${maxIterations} pages) reached with a full page still remaining. ` +
            `This means the public-instructor scan is INCOMPLETE — applying the Phase 3 SQL migration in this state would risk ` +
            `masking unset Convex inventory as sold-out zeros for any instructor beyond this cap. ` +
            `Increase the pageSize or iteration cap, or split the scan by slug, before re-running VERIFY_PUBLIC_COVERAGE.`
        );
      }
    }
    return out;
  },
});

/** Returns all non-deleted instructors for admin with inventory data, excluding sensitive fields. */
const instructorListStatusValidator = v.union(
  v.literal("active"),
  v.literal("inactive"),
  v.literal("deleted"),
  v.literal("all")
);

type InstructorListStatus = "active" | "inactive" | "deleted" | "all";

/**
 * Shared selection for the admin instructor roster, used by both the list and
 * its count so the two can never disagree about what a page contains.
 *
 * With no `status`, deleted instructors are excluded — the historical behaviour
 * of this query, which other callers (the edit form's dropdown) rely on.
 *
 * The roster is small by nature (one document per instructor), so this filters
 * in memory. The previous implementation silently truncated at 100 rows, which
 * made the tail unreachable; paging now happens here, over the whole set.
 */
function selectAdminInstructors(
  instructors: Doc<"instructors">[],
  args: { status?: InstructorListStatus; search?: string }
): Doc<"instructors">[] {
  const status = args.status;
  const filtered = instructors.filter((inst) => {
    switch (status) {
      case "active":
        return inst.deletedAt == null && inst.isActive !== false;
      case "inactive":
        return inst.deletedAt == null && inst.isActive === false;
      case "deleted":
        return inst.deletedAt != null;
      case "all":
        return true;
      default:
        return inst.deletedAt == null;
    }
  });

  const search = args.search?.trim().toLowerCase();
  if (!search) return filtered.sort((a, b) => a._creationTime - b._creationTime);

  return filtered
    .filter(
      (inst) =>
        (inst.name?.toLowerCase().includes(search) ?? false) ||
        (inst.email?.toLowerCase().includes(search) ?? false) ||
        (inst.slug?.toLowerCase().includes(search) ?? false) ||
        (inst.specialties?.some((s) => s.toLowerCase().includes(search)) ?? false)
    )
    .sort((a, b) => a._creationTime - b._creationTime);
}

export const getInstructorsForAdmin = query({
  args: {
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
    status: v.optional(instructorListStatusValidator),
    search: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new Error("Unauthorized");
    }
    const isAdmin = await isAdminUser(ctx, user.subject);
    if (!isAdmin) {
      throw new Error("Forbidden");
    }
    const limit = args.limit ?? DEFAULT_INSTRUCTOR_LIST_LIMIT;
    const offset = Math.max(0, Math.floor(args.offset ?? 0));

    const all = await ctx.db.query("instructors").collect();
    const page = selectAdminInstructors(all, args).slice(offset, offset + limit);

    const seatReservations = await ctx.db.query("seatReservations").collect();

    return Promise.all(
      page.map(async (inst) => {
        // Canonical count: distinct students with an active seat. A student
        // holding two packs is one student, not two.
        const activeStudentCount = new Set(
          seatReservations
            .filter((sr) => sr.instructorId === inst._id && sr.status === "active")
            .map((sr) => sr.userId)
        ).size;
        return toInstructorListItem(ctx, inst, { activeStudentCount });
      })
    );
  },
});

/** Total rows matching the same filters as `getInstructorsForAdmin`. */
export const countInstructorsForAdmin = query({
  args: {
    status: v.optional(instructorListStatusValidator),
    search: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ total: number }> => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new Error("Unauthorized");
    }
    const isAdmin = await isAdminUser(ctx, user.subject);
    if (!isAdmin) {
      throw new Error("Forbidden");
    }
    const all = await ctx.db.query("instructors").collect();
    return { total: selectAdminInstructors(all, args).length };
  },
});

/**
 * Ranks two live instructor rows that share an email so the admin picker
 * shows the profile an admin actually means. Auto-created stubs (the
 * duplicate-email bug class) have no `slug`/`name`/inventory; the real
 * profile almost always does, and predates the stub. Higher score wins;
 * ties fall back to the older `_creationTime`.
 */
function instructorProfileScore(inst: Doc<"instructors">): number {
  let score = 0;
  if (typeof inst.slug === "string" && inst.slug.trim().length > 0) score += 8;
  if (typeof inst.name === "string" && inst.name.trim().length > 0) score += 4;
  if ((inst.oneOnOneInventory ?? 0) > 0 || (inst.groupInventory ?? 0) > 0) score += 2;
  if (inst.profileImageStorageId || inst.profileImageUrl) score += 1;
  return score;
}

/**
 * Defense-in-depth for the "Instructor ID" picker: `instructors.by_email` is
 * not unique, so a legacy duplicate pair renders the same email twice with no
 * way for an admin to tell the rows apart (and picking the wrong one splits
 * the instructor's data). Keep the highest-scoring row per normalized email.
 * Rows without an email are always kept — they cannot be conflated.
 *
 * This does not replace the write-side duplicate guards: the duplicate row
 * still exists in the table and must be reconciled with
 * `internal.adminMigration.relinkDuplicateInstructorEmail`.
 */
function dedupeInstructorsByEmail(
  instructors: Doc<"instructors">[],
): Doc<"instructors">[] {
  const preferredByEmail = new Map<string, Doc<"instructors">>();
  for (const inst of instructors) {
    const email = inst.email?.trim().toLowerCase();
    if (!email) continue;
    const current = preferredByEmail.get(email);
    if (!current) {
      preferredByEmail.set(email, inst);
      continue;
    }
    const instScore = instructorProfileScore(inst);
    const currentScore = instructorProfileScore(current);
    if (
      instScore > currentScore ||
      (instScore === currentScore && inst._creationTime < current._creationTime)
    ) {
      preferredByEmail.set(email, inst);
    }
  }
  return instructors.filter((inst) => {
    const email = inst.email?.trim().toLowerCase();
    if (!email) return true;
    return preferredByEmail.get(email) === inst;
  });
}

/**
 * Returns non-deleted instructors who have completed Clerk user creation.
 * A row qualifies when its `userId` is a real Clerk user ID (matches the
 * `user_…` pattern), so placeholder values like `admin-${slug}` are excluded.
 *
 * Used by the edit-instructor form's "Instructor ID" dropdown so admins can
 * only reference instructors who are actually live in Clerk. The admin
 * instructors list page still uses `getInstructorsForAdmin` (every row,
 * regardless of Clerk state). The connected-only query intentionally does
 * not compute active-student counts — those would require an extra read
 * per matched instructor and the dropdown doesn't display them anyway;
 * the list page gets its counts from the unfiltered query.
 *
 * Results are deduped by normalized email (see `dedupeInstructorsByEmail`)
 * so a legacy duplicate-email pair cannot show the same address twice in
 * the picker.
 *
 * The scan is bounded: it paginates the `by_deletedAt` index (rows where
 * `deletedAt === undefined`) in fixed-size pages, applies the connected
 * filter per row, and stops once `limit` DISTINCT addresses have been
 * collected (duplicate rows do not consume limit slots). The loop is capped
 * at `maxIterations` pages (8000 reads under Convex's 8192-doc per-query
 * budget) so a sparse active set can't blow the budget.
 * The `limit` arg is validated to be a finite positive integer and capped
 * at `MAX_PUBLIC_INSTRUCTOR_LIST_LIMIT` since the query is publicly callable.
 */
export const getConnectedInstructorsForAdmin = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new Error("Unauthorized");
    }
    const isAdmin = await isAdminUser(ctx, user.subject);
    if (!isAdmin) {
      throw new Error("Forbidden");
    }
    const requestedLimit = args.limit;
    const limit =
      typeof requestedLimit === "number" && Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), MAX_PUBLIC_INSTRUCTOR_LIST_LIMIT)
        : DEFAULT_INSTRUCTOR_LIST_LIMIT;
    // Smaller fixed page size + iteration cap that respects Convex's
    // 8192-doc query-read budget. With pageSize=200 we can walk at most 40
    // pages (8000 reads) before Convex would refuse the query, so a sparse
    // active set has the best possible chance of yielding `limit` connected
    // rows while still being bounded.
    const pageSize = 200;
    const maxIterations = Math.floor(8000 / pageSize);
    const connected: Doc<"instructors">[] = [];
    // `limit` bounds the number of distinct addresses the picker shows, not
    // raw rows: duplicate-email rows are deduped below, so counting them
    // against the limit would return a short list even when more distinct
    // instructors exist further down the index. Rows without an email count
    // individually (they cannot be conflated).
    const distinctEmails = new Set<string>();
    let cursor: string | null = null;
    let iterations = 0;
    while (distinctEmails.size < limit && iterations < maxIterations) {
      iterations++;
      const result = await ctx.db
        .query("instructors")
        .withIndex("by_deletedAt", (q) => q.eq("deletedAt", undefined))
        .paginate({ numItems: pageSize, cursor });
      for (const inst of result.page) {
        if (isClerkUserId(inst.userId)) {
          connected.push(inst);
          distinctEmails.add(
            inst.email?.trim().toLowerCase() ?? `__no_email__:${inst._id}`,
          );
          if (distinctEmails.size >= limit) break;
        }
      }
      if (result.isDone) break;
      cursor = result.continueCursor;
    }

    // The dropdown doesn't display active-student counts, so skip the
    // per-instructor seatReservation lookup here. The admin list page
    // gets its counts via the unchanged getInstructorsForAdmin. Reporting
    // 0 keeps the wire shape compatible with callers that parse
    // activeStudentCount as a required number.
    return Promise.all(
      dedupeInstructorsByEmail(connected).map(async (inst) =>
        toInstructorListItem(ctx, inst, { activeStudentCount: 0 }),
      )
    );
  },
});

/** Returns an instructor by slug from the instructors table. */
/**
 * Identity-free slug lookup for the `CONVEX_HTTP_KEY`-gated
 * `/inventory/admin-sync` endpoint.
 */
export const getInstructorBySlugInternal = internalQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    // Mirror `getPublicInventoryBySlug`'s row selection: a slug can be
    // shared by a soft-deleted/hidden historical row and the live one.
    // `.first()` would let admin-sync update the hidden row while the
    // public page reads the listed row, leaving its inventory stale.
    const candidates = await ctx.db
      .query("instructors")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .collect();
    const active = candidates.filter((c) => !c.deletedAt);
    if (active.length === 0) return null;
    // Prefer the publicly listed row (a hidden historical row must not
    // shadow it), but fall back to an unlisted row so admin-sync updates
    // it instead of hitting createInstructor's existing-slug no-op.
    const visible = active.filter((c) => c.isListed !== false);
    return visible.length > 0 ? visible[0] : active[0];
  },
});

export const getInstructorBySlugForAdmin = query({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    const isAdmin = await isAdminUser(ctx, user.subject);
    if (!isAdmin) {
      return null;
    }
    const instructor = await ctx.db
      .query("instructors")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .first();
    if (!instructor) {
      return null;
    }
    const profileImageUrl = await getFreshProfileUrl(ctx, instructor.profileImageStorageId, instructor.profileImageUrl);
    return withoutInstructorSecrets({ ...instructor, profileImageUrl });
  },
});

/** Creates a new instructor or returns the existing instructor id if one already exists. */
const createInstructorArgs = {
  userId: v.optional(v.string()),
  name: v.optional(v.string()),
  slug: v.optional(v.string()),
  email: v.optional(v.string()),
  discordVoiceChannelUrl: v.optional(v.string()),
  googleCalendarId: v.optional(v.string()),
  googleRefreshToken: v.optional(v.string()),
  timeZone: v.optional(v.string()),
  workingHours: v.optional(v.any()),
  maxActiveStudents: v.optional(v.number()),
  bio: v.optional(v.string()),
  pricing: v.optional(v.string()),
  oneOnOneInventory: v.optional(v.number()),
  groupInventory: v.optional(v.number()),
  tagline: v.optional(v.string()),
  background: v.optional(v.array(v.string())),
  specialties: v.optional(v.array(v.string())),
  portfolioImages: v.optional(v.array(v.string())),
  socials: v.optional(v.any()),
  isActive: v.optional(v.boolean()),
  isNew: v.optional(v.boolean()),
  isListed: v.optional(v.boolean()),
  profileImageUrl: v.optional(v.string()),
  profileImageUploadPath: v.optional(v.string()),
  profileImageStorageId: v.optional(v.string()),
  useKajabiCheckout: v.optional(v.boolean()),
  kajabiCheckoutUrlOneOnOne: v.optional(v.string()),
  kajabiCheckoutUrlGroup: v.optional(v.string()),
};

/**
 * Full-payload instructor create for server-side callers (bearer HTTP
 * endpoints and `npx convex run` seed scripts). The public `createInstructor`
 * below enforces admin-or-self authz before delegating here.
 */
export const createInstructorWithDetailsInternal = internalMutation({
  args: createInstructorArgs,
  returns: v.id("instructors"),
  handler: async (ctx, args): Promise<Id<"instructors">> => {
    // Skip the userId dedup check when no userId is supplied — the
    // index lookup can't match `undefined`. Seed/admin-sync callers
    // intentionally omit userId so the Clerk webhook can claim the
    // row with the real Clerk user ID later.
    let existing = null;
    if (args.userId !== undefined) {
      existing = await ctx.db
        .query("instructors")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .first();
    }

    if (existing) {
      return existing._id;
    }

    if (!args.name && !args.email && !args.slug) {
      throw new Error("At least one of name, email, or slug is required");
    }

    if (args.slug) {
      const existingBySlug = await ctx.db
        .query("instructors")
        .withIndex("by_slug", (q) => q.eq("slug", args.slug!))
        .first();

      if (existingBySlug) {
        return existingBySlug._id;
      }
    }

    // Same invariant as `createInstructorInternal`: one live instructor per
    // email. The admin create form and seed scripts both reach this mutation,
    // and two live rows for one address is exactly what makes the admin
    // "Instructor ID" picker show duplicate entries. Returning the existing
    // profile id mirrors the userId/slug dedup behavior above (and the
    // function's documented contract).
    const normalizedEmail = args.email?.toLowerCase().trim();
    if (normalizedEmail) {
      const existingByEmail = await collectInstructorsByEmail(
        ctx,
        normalizedEmail,
      );
      const liveByEmail = existingByEmail.find(
        (inst) => inst.deletedAt === undefined,
      );
      if (liveByEmail) {
        return liveByEmail._id;
      }
    }

    return await ctx.db.insert("instructors", {
      userId: args.userId,
      name: args.name ?? undefined,
      slug: args.slug ?? undefined,
      email: normalizedEmail,
      discordVoiceChannelUrl: args.discordVoiceChannelUrl ?? undefined,
      tagline: args.tagline ?? undefined,
      background: args.background ?? undefined,
      portfolioImages: args.portfolioImages ?? undefined,
      socials: args.socials ?? undefined,
      isActive: args.isActive ?? true,
      isNew: args.isNew ?? true,
      isListed: args.isListed,
      profileImageUrl: args.profileImageUrl ?? undefined,
      profileImageUploadPath: args.profileImageUploadPath ?? undefined,
      profileImageStorageId: args.profileImageStorageId ?? undefined,
      maxActiveStudents: args.maxActiveStudents ?? 10,
      oneOnOneInventory: args.oneOnOneInventory ?? 0,
      groupInventory: args.groupInventory ?? 0,
      useKajabiCheckout: args.useKajabiCheckout,
      kajabiCheckoutUrlOneOnOne: args.kajabiCheckoutUrlOneOnOne,
      kajabiCheckoutUrlGroup: args.kajabiCheckoutUrlGroup,
    });
  },
});

/**
 * Creates a new instructor or returns the existing instructor id.
 *
 * Authz: an admin may create any row; a signed-in instructor may self-provision
 * the row linked to their own Clerk id (used by Google Calendar onboarding).
 * Every other caller is rejected.
 */
export const createInstructor = mutation({
  args: createInstructorArgs,
  returns: v.id("instructors"),
  handler: async (ctx, args): Promise<Id<"instructors">> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const isSelf = args.userId !== undefined && args.userId === identity.subject;
    const isAdmin = await isAdminUser(ctx, identity.subject);
    if (!isSelf && !isAdmin) {
      throw new Error("Forbidden");
    }

    // Self-provisioning is onboarding, not admin setup. Ignore inventory,
    // pricing, visibility, and checkout settings supplied by a non-admin so a
    // newly signed-in instructor cannot grant themselves extra capacity or
    // change their listing state.
    if (!isAdmin) {
      // Email-squatting guard: an unverified caller must not be able to
      // pre-claim someone else's address. The duplicate-email guards make a
      // claimed address block the real owner's Clerk onboarding (the "verified
      // email" link is refused as already-linked), so a self-provisioning
      // caller may only use the email on their own Clerk identity.
      const identityEmail = identity.email?.trim().toLowerCase();
      const requestedEmail = args.email?.trim().toLowerCase();
      if (requestedEmail && requestedEmail !== identityEmail) {
        throw new Error(
          "Forbidden: self-provisioned instructors may only use their verified email",
        );
      }
      return await ctx.runMutation(
        internal.instructors.createInstructorWithDetailsInternal,
        {
          userId: args.userId,
          name: args.name,
          email: identityEmail,
          isActive: true,
          isNew: true,
        }
      );
    }

    return await ctx.runMutation(
      internal.instructors.createInstructorWithDetailsInternal,
      args
    );
  },
});

export const migrateInstructor = internalMutation({
  args: {
    userId: v.string(),
    name: v.optional(v.string()),
    slug: v.optional(v.string()),
    email: v.optional(v.string()),
    bio: v.optional(v.string()),
    tagline: v.optional(v.string()),
    background: v.optional(v.array(v.string())),
    specialties: v.optional(v.array(v.string())),
    portfolioImages: v.optional(v.array(v.string())),
    socials: v.optional(v.any()),
    isActive: v.optional(v.boolean()),
    isNew: v.optional(v.boolean()),
    profileImageUrl: v.optional(v.string()),
    profileImageUploadPath: v.optional(v.string()),
    profileImageStorageId: v.optional(v.string()),
    legacyInstructorRef: v.optional(v.string()),
    googleCalendarId: v.optional(v.string()),
    googleRefreshToken: v.optional(v.string()),
    timeZone: v.optional(v.string()),
    workingHours: v.optional(v.any()),
    maxActiveStudents: v.optional(v.number()),
    pricing: v.optional(v.string()),
    oneOnOneInventory: v.optional(v.number()),
    groupInventory: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const existingByUserId = await ctx.db
      .query("instructors")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();

    if (existingByUserId) {
      const updates: Record<string, unknown> = {};
      if (args.name !== undefined) updates.name = args.name;
      if (args.slug !== undefined) updates.slug = args.slug;
      if (args.email !== undefined) updates.email = args.email;
      if (args.bio !== undefined) updates.bio = args.bio;
      if (args.tagline !== undefined) updates.tagline = args.tagline;
      if (args.background !== undefined) updates.background = args.background;
      if (args.specialties !== undefined) updates.specialties = args.specialties;
      if (args.portfolioImages !== undefined) updates.portfolioImages = args.portfolioImages;
      if (args.socials !== undefined) updates.socials = args.socials;
      if (args.isActive !== undefined) updates.isActive = args.isActive;
      if (args.isNew !== undefined) updates.isNew = args.isNew;
      if (args.profileImageUrl !== undefined) updates.profileImageUrl = args.profileImageUrl;
      if (args.profileImageUploadPath !== undefined) updates.profileImageUploadPath = args.profileImageUploadPath;
      if (args.profileImageStorageId !== undefined) updates.profileImageStorageId = args.profileImageStorageId;
      if (args.legacyInstructorRef !== undefined) updates.legacyId = args.legacyInstructorRef;
      if (args.googleCalendarId !== undefined) updates.googleCalendarId = args.googleCalendarId;
      if (args.googleRefreshToken !== undefined) updates.googleRefreshToken = args.googleRefreshToken;
      if (args.timeZone !== undefined) updates.timeZone = args.timeZone;
      if (args.workingHours !== undefined) updates.workingHours = args.workingHours;
      if (args.maxActiveStudents !== undefined) updates.maxActiveStudents = args.maxActiveStudents;
      if (args.pricing !== undefined) updates.pricing = args.pricing;
      if (args.oneOnOneInventory !== undefined) updates.oneOnOneInventory = args.oneOnOneInventory;
      if (args.groupInventory !== undefined) updates.groupInventory = args.groupInventory;

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(existingByUserId._id, updates);
      }
      return { action: "updated", id: existingByUserId._id };
    }

    if (!args.name && !args.email && !args.slug) {
      throw new Error("At least one of name, email, or slug is required");
    }

    const id = await ctx.db.insert("instructors", {
      userId: args.userId,
      name: args.name ?? undefined,
      slug: args.slug ?? undefined,
      email: args.email ?? undefined,
      bio: args.bio ?? undefined,
      tagline: args.tagline ?? undefined,
      background: args.background ?? undefined,
      specialties: args.specialties ?? undefined,
      portfolioImages: args.portfolioImages ?? undefined,
      socials: args.socials ?? undefined,
      isActive: args.isActive ?? true,
      isNew: args.isNew ?? true,
      profileImageUrl: args.profileImageUrl ?? undefined,
      profileImageUploadPath: args.profileImageUploadPath ?? undefined,
      profileImageStorageId: args.profileImageStorageId ?? undefined,
      googleCalendarId: args.googleCalendarId ?? undefined,
      googleRefreshToken: args.googleRefreshToken ?? undefined,
      timeZone: args.timeZone ?? undefined,
      workingHours: args.workingHours ?? undefined,
      maxActiveStudents: args.maxActiveStudents ?? 10,
      pricing: args.pricing ?? undefined,
      oneOnOneInventory: args.oneOnOneInventory ?? 0,
      groupInventory: args.groupInventory ?? 0,
    });

    // If legacy reference provided, patch after insert to avoid type mismatches across environments.
    if (args.legacyInstructorRef !== undefined) {
      // Patch both possible legacy fields to be compatible with deployments
      await ctx.db.patch(id as any, { legacyInstructorRef: args.legacyInstructorRef, legacyId: args.legacyInstructorRef } as any);
    }

    return { action: "inserted", id };
  },
});

/** Updates the specified instructor fields and returns the updated document. */
const instructorUpdateArgs = {
  id: v.id("instructors"),
  userId: v.optional(v.string()),
    name: v.optional(v.string()),
    slug: v.optional(v.string()),
    // Allow clearing via null from API layer
    email: v.optional(v.union(v.string(), v.null())),
    googleCalendarId: v.optional(v.union(v.string(), v.null())),
    googleRefreshToken: v.optional(v.union(v.string(), v.null())),
    googleAvailabilityCalendarIds: v.optional(v.array(v.string())),
    discordVoiceChannelUrl: v.optional(v.union(v.string(), v.null())),
    timeZone: v.optional(v.string()),
    workingHours: v.optional(v.any()),
    maxActiveStudents: v.optional(v.number()),
    bio: v.optional(v.union(v.string(), v.null())),
    pricing: v.optional(v.string()),
    oneOnOneInventory: v.optional(v.number()),
    groupInventory: v.optional(v.number()),
    tagline: v.optional(v.union(v.string(), v.null())),
    background: v.optional(v.array(v.string())),
    portfolioImages: v.optional(v.array(v.string())),
    socials: v.optional(v.union(v.any(), v.null())),
    isActive: v.optional(v.boolean()),
    isNew: v.optional(v.boolean()),
    isListed: v.optional(v.boolean()),
    profileImageUrl: v.optional(v.union(v.string(), v.null())),
    profileImageUploadPath: v.optional(v.union(v.string(), v.null())),
    profileImageStorageId: v.optional(v.string()),
    specialties: v.optional(v.array(v.string())),
    legacyInstructorRef: v.optional(v.union(v.string(), v.null())),
    useKajabiCheckout: v.optional(v.boolean()),
    kajabiCheckoutUrlOneOnOne: v.optional(v.union(v.string(), v.null())),
    kajabiCheckoutUrlGroup: v.optional(v.union(v.string(), v.null())),
};

export const updateInstructor = mutation({
  args: instructorUpdateArgs,
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();

    if (user?.role !== "admin") {
      const instructor = await ctx.db.get(args.id);
      if (!instructor || instructor.userId !== identity.subject) {
        throw new Error("Forbidden");
      }
      const { id, ...updates } = args;
      const allowedFields: (keyof typeof updates)[] = [
        "googleRefreshToken",
        "googleCalendarId",
        "googleAvailabilityCalendarIds",
        "timeZone",
      ];
      const filteredUpdates: Record<string, any> = {};
      for (const key of allowedFields) {
        if (key in updates) {
          filteredUpdates[key] = (updates as any)[key];
        }
      }
      const nullableCalendarKeys: (keyof typeof updates)[] = ["googleCalendarId", "googleRefreshToken"];
      for (const key of nullableCalendarKeys) {
        if (filteredUpdates[key] === null) {
          filteredUpdates[key] = undefined;
        }
      }
      await ctx.db.patch(id, { ...filteredUpdates, updatedAt: Date.now() });
      return await ctx.db.get(id);
    }

    const { id, ...updates } = args;
    const nullableKeys: (keyof typeof updates)[] = [
      "email",
      "bio",
      "tagline",
      "profileImageUrl",
      "profileImageUploadPath",
      "socials",
      "googleCalendarId",
      "googleRefreshToken",
      "discordVoiceChannelUrl",
      "legacyInstructorRef",
      "kajabiCheckoutUrlOneOnOne",
      "kajabiCheckoutUrlGroup",
    ];
    for (const key of nullableKeys) {
      if ((updates as any)[key] === null) {
        (updates as any)[key] = undefined;
      }
    }

    // PR 1: delegate the full update to one atomic helper that writes all
    // fields plus `updatedAt` to `instructors` in a single transaction. PR 4
    // removed the legacy `instructorProfiles` table, so this is now a single-
    // table write. No outer writes here — that was the partial-commit risk
    // Greptile flagged on the previous shape (runMutation + outer patch).
    await ctx.runMutation(
      internal.instructors.internalAtomicFullUpdateInstructor,
      {
        instructorId: id,
        fields: updates,
      }
    );
    return await ctx.db.get(id);
  },
});

/**
 * Identity-free update for the `CONVEX_HTTP_KEY`-gated admin endpoints
 * (`/inventory/set`, `/inventory/admin-sync`). Mirrors the public
 * mutation's admin branch; the bearer check is the authorization.
 */
export const updateInstructorInternal = internalMutation({
  args: instructorUpdateArgs,
  handler: async (ctx, args) => {
    const { id, ...updates } = args as typeof args & Record<string, any>;
    const nullableKeys = [
      "email",
      "bio",
      "tagline",
      "profileImageUrl",
      "profileImageUploadPath",
      "socials",
      "googleCalendarId",
      "googleRefreshToken",
      "discordVoiceChannelUrl",
      "legacyInstructorRef",
      "kajabiCheckoutUrlOneOnOne",
      "kajabiCheckoutUrlGroup",
    ] as const;
    for (const key of nullableKeys) {
      if ((updates as any)[key] === null) (updates as any)[key] = undefined;
    }
    await ctx.runMutation(internal.instructors.internalAtomicFullUpdateInstructor, {
      instructorId: id,
      fields: updates,
    });
    return await ctx.db.get(id);
  },
});

/** Updates an instructor's own profile fields. Requires the caller to be the instructor (userId match). Passing undefined for an optional field removes it from the document. */
export const updateInstructorProfile = mutation({
  args: {
    id: v.id("instructors"),
    name: v.optional(v.string()),
    tagline: v.optional(v.string()),
    bio: v.optional(v.string()),
    specialties: v.optional(v.array(v.string())),
    background: v.optional(v.array(v.string())),
    profileImageUrl: v.optional(v.string()),
    profileImageUploadPath: v.optional(v.string()),
    portfolioImages: v.optional(v.array(v.string())),
    socials: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const instructor = await ctx.db.get(args.id);
    if (!instructor) throw new Error("Instructor not found");
    if (instructor.userId !== identity.subject) {
      throw new Error("Forbidden");
    }

    const { id, ...updates } = args;
    if (Object.keys(updates).length === 0) {
      return await ctx.db.get(id);
    }

    // PR 1: delegate fully to the atomic helper. PR 4 dropped the legacy
    // `instructorProfiles` table, so this is now a single-table write to
    // `instructors` (fields + `updatedAt`) inside one transaction.
    await ctx.runMutation(
      internal.instructors.internalAtomicUpdateProfileFields,
      {
        instructorId: id,
        fields: updates,
      }
    );
    return await ctx.db.get(id);
  },
});

/** Soft-deletes an instructor by setting deletedAt to the current timestamp. Requires admin role. */
export const deleteInstructor = mutation({
  args: { id: v.id("instructors") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    if (!(await isAdminUser(ctx, identity.subject))) throw new Error("Forbidden");
    await ctx.db.patch(args.id, { deletedAt: Date.now() });
  },
});

/** Permanently hard-deletes an instructor. Use with caution - this is irreversible. Requires admin role. */
export const hardDeleteInstructor = mutation({
  args: { id: v.id("instructors") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    if (!(await isAdminUser(ctx, identity.subject))) throw new Error("Forbidden");

    // A hard-deleted instructor loses the public profile row. HD now
    // treats an active users row with role=instructor as a valid upload/
    // assignment target (the profile is optional), so leaving the user
    // active would silently make the deleted instructor assignable
    // again. Mark the linked user inactive in the same transaction.
    // Callers (platform/web) also delete the Clerk user; this guard
    // covers a failed/deferred Clerk deletion.
    const instructor = await ctx.db.get(args.id);
    const linkedUserId = instructor?.userId;
    if (linkedUserId) {
      const linkedUser = await ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", linkedUserId))
        .first();
      if (linkedUser && linkedUser.deletedAt === undefined) {
        await ctx.db.patch(linkedUser._id, {
          deletedAt: Date.now(),
          deletedBy: identity.subject,
        });
      }
    }

    await ctx.db.delete(args.id);
  },
});

/** Decrements the oneOnOne or group inventory for an instructor by 1. */
export const decrementInventory = internalMutation({
  args: {
    id: v.id("instructors"),
    type: v.union(v.literal("oneOnOne"), v.literal("group"))
  },
  handler: async (ctx, args) => {
    const instructor = await ctx.db.get(args.id);
    if (!instructor) {
      throw new Error("Instructor not found");
    }

    const field = args.type === "oneOnOne" ? "oneOnOneInventory" : "groupInventory";
    const currentValue = instructor[field] as number;

    if (currentValue <= 0) {
      throw new Error("No inventory available");
    }

    await ctx.db.patch(args.id, { [field]: currentValue - 1 });
    return await ctx.db.get(args.id);
  },
});

/**
 * Decrements inventory once per payment. Duplicate fulfilment of the same
 * order (webhook + capture, or two admins recovering it) must not consume two
 * slots; `inventoryChangeLog.purchaseId` is the idempotency key.
 */
export const decrementInventoryForPayment = internalMutation({
  args: {
    id: v.id("instructors"),
    type: v.union(v.literal("oneOnOne"), v.literal("group")),
    purchaseId: v.string(),
  },
  handler: async (ctx, args) => {
    const prior = await ctx.db
      .query("inventoryChangeLog")
      .withIndex("by_purchaseId", (q) => q.eq("purchaseId", args.purchaseId))
      .first();

    if (prior) {
      return {
        applied: false,
        oldValue: prior.oldValue,
        newValue: prior.newValue,
      };
    }

    const instructor = await ctx.db.get(args.id);
    if (!instructor) throw new Error("Instructor not found");

    const field = args.type === "oneOnOne" ? "oneOnOneInventory" : "groupInventory";
    const oldValue = (instructor[field] as number | undefined) ?? 0;
    if (oldValue <= 0) throw new Error("No inventory available");

    await ctx.db.patch(args.id, { [field]: oldValue - 1 });
    await ctx.db.insert("inventoryChangeLog", {
      instructorSlug: instructor.slug ?? String(instructor._id),
      mentorshipType: args.type,
      changeType: "checkout_purchase",
      oldValue,
      newValue: oldValue - 1,
      changedAt: Date.now(),
      source: "checkout",
      purchaseId: args.purchaseId,
    });

    return { applied: true, oldValue, newValue: oldValue - 1 };
  },
});

/** Applies an inventory change (decrement by quantity) and records a
 * matching `inventoryChangeLog` row in a single atomic transaction.
 * This is the authoritative write target for Kajabi purchase events
 * (replacing the previous Supabase `decrement_inventory` RPC + log
 * row write). The whole sequence — slug lookup, idempotency check,
 * decrement, log append — runs in one Convex transaction so there is
 * no possible window where a replay could double-decrement.
 *
 * Idempotency is keyed on `purchaseId`: if an existing
 * `inventoryChangeLog` row already has this purchaseId, the mutation
 * returns the existing row's pre/post values without applying a
 * second decrement. The Kajabi webhook passes
 * `kajabi:${event.offer.id}` as the purchaseId so a Kajabi retry
 * (which Kajabi does on non-2xx responses) is replay-safe.
 *
 * Source of truth: Convex. Supabase writes from the same webhook are
 * downgraded to a best-effort mirror behind a runtime env flag so
 * existing Supabase readers keep working during the transition.
 */
export const applyInventoryChange = internalMutation({
  args: {
    instructorSlug: v.string(),
    type: v.union(v.literal("oneOnOne"), v.literal("group")),
    quantity: v.number(),
    changeType: v.union(
      v.literal("manual_update"),
      v.literal("kajabi_purchase")
    ),
    source: v.optional(v.string()),
    purchaseId: v.optional(v.string()),
    /** Legacy key(s) used before a dedupe-key format migration; checked atomically with purchaseId. */
    legacyPurchaseIds: v.optional(v.array(v.string())),
    /** Transaction/payment identity aliases stored with this row for cross-event dedupe. */
    purchaseAliases: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    if (!Number.isInteger(args.quantity) || args.quantity <= 0) {
      throw new Error(
        `Invalid quantity ${args.quantity}: must be a positive integer`,
      );
    }

    // Idempotency check: if a change log row with this purchaseId, a
    // bridged legacy key, or an intersecting transaction/payment alias
    // already exists, return its values without applying a second decrement.
    // Without purchaseId (e.g. manual updates), the mutation is
    // non-idempotent and applies the change directly.
    const purchaseAliases = Array.from(
      new Set(
        (args.purchaseAliases ?? [])
          .map((value) => value.trim())
          .filter((value) => value.length > 0),
      ),
    );
    const candidatePurchaseIds = Array.from(
      new Set([
        ...(args.purchaseId ? [args.purchaseId] : []),
        ...(args.legacyPurchaseIds ?? []),
        ...purchaseAliases,
      ]),
    );
    const ensurePurchaseAliases = async (
      linkedPurchaseId: string,
    ): Promise<void> => {
      if (purchaseAliases.length === 0) return;
      const createdAt = Date.now();
      for (const alias of purchaseAliases) {
        const existingAlias = await ctx.db
          .query("kajabiPurchaseAliases")
          .withIndex("by_alias", (q) => q.eq("alias", alias))
          .first();
        if (!existingAlias) {
          await ctx.db.insert("kajabiPurchaseAliases", {
            alias,
            purchaseId: linkedPurchaseId,
            instructorSlug: args.instructorSlug,
            createdAt,
          });
        }
      }
    };
    for (const candidatePurchaseId of candidatePurchaseIds) {
      const prior = await ctx.db
        .query("inventoryChangeLog")
        .withIndex("by_purchaseId", (q) =>
          q.eq("purchaseId", candidatePurchaseId),
        )
        .first();
      if (prior) {
        await ensurePurchaseAliases(prior.purchaseId ?? candidatePurchaseId);
        return {
          oldValue: prior.oldValue,
          newValue: prior.newValue,
          alreadyApplied: true,
        };
      }
    }
    if (purchaseAliases.length > 0) {
      for (const alias of candidatePurchaseIds) {
        const aliasRow = await ctx.db
          .query("kajabiPurchaseAliases")
          .withIndex("by_alias", (q) => q.eq("alias", alias))
          .first();
        if (!aliasRow) continue;
        const prior = await ctx.db
          .query("inventoryChangeLog")
          .withIndex("by_purchaseId", (q) =>
            q.eq("purchaseId", aliasRow.purchaseId),
          )
          .first();
        if (prior) {
          await ensurePurchaseAliases(prior.purchaseId ?? aliasRow.purchaseId);
          return {
            oldValue: prior.oldValue,
            newValue: prior.newValue,
            alreadyApplied: true,
          };
        }
      }
    }

    const candidates = await ctx.db
      .query("instructors")
      .withIndex("by_slug", (q) => q.eq("slug", args.instructorSlug))
      .collect();
    const activeCandidates = candidates.filter((row) => !row.deletedAt);
    if (activeCandidates.length === 0) {
      throw new Error(
        `Active instructor not found for slug ${args.instructorSlug}`,
      );
    }
    if (activeCandidates.length > 1) {
      throw new Error(
        `Ambiguous slug ${args.instructorSlug}: ${activeCandidates.length} active instructors share this slug. Disambiguate by passing instructorId instead.`,
      );
    }
    const instructor = activeCandidates[0];

    const field =
      args.type === "oneOnOne" ? "oneOnOneInventory" : "groupInventory";
    const currentValue = (instructor[field] as number | undefined) ?? 0;

    if (currentValue < args.quantity) {
      throw new Error(
        `Insufficient ${args.type} inventory: have ${currentValue}, need ${args.quantity}`,
      );
    }

    const newValue = currentValue - args.quantity;
    await ctx.db.patch(instructor._id, {
      [field]: newValue,
    });

    const changedAt = Date.now();
    await ctx.db.insert("inventoryChangeLog", {
      instructorSlug: args.instructorSlug,
      mentorshipType: args.type,
      changeType: args.changeType,
      oldValue: currentValue,
      newValue,
      changedAt,
      source: args.source,
      purchaseId: args.purchaseId,
    });
    if (args.purchaseId && purchaseAliases.length > 0) {
      await ensurePurchaseAliases(args.purchaseId);
    }

    return { oldValue: currentValue, newValue, alreadyApplied: false };
  },
});

/** Increments the oneOnOne or group inventory for an instructor by 1. */
export const incrementInventory = internalMutation({
  args: { 
    id: v.id("instructors"), 
    type: v.union(v.literal("oneOnOne"), v.literal("group")) 
  },
  handler: async (ctx, args) => {
    const instructor = await ctx.db.get(args.id);
    if (!instructor) {
      throw new Error("Instructor not found");
    }
    
    const field = args.type === "oneOnOne" ? "oneOnOneInventory" : "groupInventory";
    const currentValue = instructor[field] as number;
    
    await ctx.db.patch(args.id, { [field]: currentValue + 1 });
    return await ctx.db.get(args.id);
  },
});

/** Creates a testimonial for an instructor profile. Admin role enforced. */
export const createTestimonial = mutation({
  args: {
    instructorId: v.id("instructors"),
    name: v.string(),
    text: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");

    const id = await ctx.db.insert("instructorTestimonials", {
      instructorId: args.instructorId,
      name: args.name,
      text: args.text,
      createdAt: Date.now(),
    });
    const testimonial = await ctx.db.get(id);
    if (!testimonial) throw new Error("Failed to create testimonial");
    return testimonial;
  },
});

/** Creates a student result with an image URL for an instructor profile. Admin role enforced. */
export const createStudentResult = mutation({
  args: {
    instructorId: v.id('instructors'),
    imageUrl: v.string(),
    imageUploadPath: v.optional(v.string()),
    studentName: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");

    const id = await ctx.db.insert('studentResults', {
      instructorId: args.instructorId,
      imageUrl: args.imageUrl,
      imageUploadPath: args.imageUploadPath,
      studentName: args.studentName,
    });
    const result = await ctx.db.get(id);
    if (!result) throw new Error("Failed to create student result");

    return result;
  },
});

export const createStudentResultWithStorage = mutation({
  args: {
    instructorId: v.id('instructors'),
    imageUrl: v.string(),
    imageStorageId: v.string(),
    studentName: v.optional(v.string()),
    createdBy: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");

    const id = await ctx.db.insert('studentResults', {
      instructorId: args.instructorId,
      imageUrl: args.imageUrl,
      imageStorageId: args.imageStorageId,
      studentName: args.studentName,
      createdBy: args.createdBy,
      createdAt: Date.now(),
    });
    const result = await ctx.db.get(id);
    if (!result) throw new Error("Failed to create student result");

    return result;
  },
});

/** Idempotent upsert for instructor testimonials, keyed on instructorId + name + text. */
export const upsertInstructorTestimonial = internalMutation({
  args: {
    instructorId: v.string(),
    name: v.string(),
    text: v.string(),
    role: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('instructorTestimonials')
      .withIndex('by_instructorId', (q) => q.eq('instructorId', args.instructorId))
      .filter((q) => q.and(
        q.eq(q.field('name'), args.name),
        q.eq(q.field('text'), args.text)
      ))
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        role: args.role,
      });
      return existing._id;
    }

    return await ctx.db.insert('instructorTestimonials', {
      instructorId: args.instructorId,
      name: args.name,
      text: args.text,
      role: args.role,
    });
  },
});

/** Idempotent upsert for student results, keyed on instructorId + imageUrl. */
export const upsertStudentResult = internalMutation({
  args: {
    instructorId: v.string(),
    imageUrl: v.string(),
    studentName: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('studentResults')
      .withIndex('by_instructorId', (q) => q.eq('instructorId', args.instructorId))
      .filter((q) => q.eq(q.field('imageUrl'), args.imageUrl))
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        studentName: args.studentName,
        createdAt: Date.now(),
      });
      return existing._id;
    }

    const id = await ctx.db.insert('studentResults', {
      instructorId: args.instructorId,
      imageUrl: args.imageUrl,
      studentName: args.studentName,
      createdAt: Date.now(),
    });

    return id;
  },
});

type ImageType = "profile" | "portfolio" | "result";

function buildStorageKey(instructorSlug: string, type: ImageType, storageId: string): string {
  const typeFolder = type === "profile" ? "profile" : type === "portfolio" ? "portfolio" : "results";
  return `instructors/${instructorSlug}/${typeFolder}/${storageId}`;
}

export const generateInstructorUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    return await ctx.storage.generateUploadUrl();
  },
});

/** Generates a Convex storage upload URL for an authenticated instructor. */
export const generateAuthenticatedInstructorUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    return await ctx.storage.generateUploadUrl();
  },
});

/**
 * Authorizes a write to an instructor row.
 *
 * Admin always allowed. An instructor may write only their own row, and only
 * when that row is linked to a real Clerk user id (not an `admin-…` /
 * `seed-…` placeholder). Placeholder rows therefore require an admin or the
 * email-claim flow before the instructor can upload.
 */
async function assertInstructorWriteAccess(
  ctx: MutationCtx,
  instructor: Doc<"instructors">,
  actorId: string
): Promise<void> {
  const isOwner =
    isClerkUserId(instructor.userId) && instructor.userId === actorId;
  if (isOwner) return;
  if (await isAdminUser(ctx, actorId)) return;
  throw new Error("Forbidden");
}

export const uploadInstructorProfileImage = mutation({
  args: {
    instructorId: v.id("instructors"),
    storageId: v.string(),
    contentType: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor || !instructor.slug) {
      throw new Error("Instructor not found or missing slug");
    }

    await assertInstructorWriteAccess(ctx, instructor, identity.subject);

    const storageKey = buildStorageKey(instructor.slug, "profile", args.storageId);
    const url = await ctx.storage.getUrl(args.storageId as Id<"_storage">);
    if (!url) {
      throw new Error("Failed to get URL for storage ID");
    }

    await ctx.db.patch(args.instructorId, {
      profileImageUrl: url,
      profileImageStorageId: args.storageId,
    });

    return { storageId: args.storageId, url, storageKey };
  },
});

export const uploadInstructorPortfolioImage = mutation({
  args: {
    instructorId: v.id("instructors"),
    storageId: v.string(),
    contentType: v.string(),
    index: v.number(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor || !instructor.slug) {
      throw new Error("Instructor not found or missing slug");
    }

    await assertInstructorWriteAccess(ctx, instructor, identity.subject);

    const url = await ctx.storage.getUrl(args.storageId as Id<"_storage">);
    if (!url) {
      throw new Error("Failed to get URL for storage ID");
    }

    const currentPortfolio = instructor.portfolioImages ?? [];
    const currentStorageIds = instructor.portfolioImageStorageIds ?? [];

    const newPortfolioImages = [...currentPortfolio];
    const newStorageIds = [...currentStorageIds];

    while (newPortfolioImages.length <= args.index) {
      newPortfolioImages.push("");
      newStorageIds.push("");
    }

    newPortfolioImages[args.index] = url;
    newStorageIds[args.index] = args.storageId;

    await ctx.db.patch(args.instructorId, {
      portfolioImages: newPortfolioImages,
      portfolioImageStorageIds: newStorageIds,
    });

    return { storageId: args.storageId, url, index: args.index };
  },
});

/** Appends a portfolio image to an instructor's portfolio. The index is determined inside the mutation so concurrent appends are handled transactionally. Requires the caller to be the instructor. */
export const addInstructorPortfolioImage = mutation({
  args: {
    instructorId: v.id("instructors"),
    storageId: v.string(),
    contentType: v.optional(v.string()),
  },
  // PR 1: explicit return type breaks the module self-reference cycle that
  // arose when this public mutation started delegating to an internal helper
  // declared in the same file. See INSTRUCTOR_PROFILES_CONSOLIDATION_PLAN.md.
  returns: v.object({
    storageId: v.string(),
    url: v.string(),
    index: v.number(),
  }),
  handler: async (
    ctx,
    args
  ): Promise<{ storageId: string; url: string; index: number }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor || !instructor.slug) {
      throw new Error("Instructor not found or missing slug");
    }
    if (instructor.userId !== identity.subject) {
      throw new Error("Forbidden");
    }

    const url = await ctx.storage.getUrl(args.storageId as Id<"_storage">);
    if (!url) {
      throw new Error("Failed to get URL for storage ID");
    }

    // PR 1: delegate to the atomic helper so the `instructors` row is updated
    // in a single transaction. PR 4 removed the dual-write to `instructorProfiles`.
    return await ctx.runMutation(
      internal.instructors.internalAtomicAddPortfolioImage,
      {
        instructorId: args.instructorId,
        url,
        storageId: args.storageId,
      }
    );
  },
});

/** Sets an instructor's profile image. Requires the caller to be the instructor. */
export const addInstructorProfileImage = mutation({
  args: {
    instructorId: v.id("instructors"),
    storageId: v.string(),
    contentType: v.optional(v.string()),
  },
  // PR 1: explicit return type breaks the module self-reference cycle.
  returns: v.object({
    storageId: v.string(),
    url: v.string(),
  }),
  handler: async (ctx, args): Promise<{ storageId: string; url: string }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor || !instructor.slug) {
      throw new Error("Instructor not found or missing slug");
    }
    if (instructor.userId !== identity.subject) {
      throw new Error("Forbidden");
    }

    const url = await ctx.storage.getUrl(args.storageId as Id<"_storage">);
    if (!url) {
      throw new Error("Failed to get URL for storage ID");
    }

    // PR 1: delegate to the atomic helper so both tables are updated in one transaction.
    return await ctx.runMutation(
      internal.instructors.internalAtomicSetProfileImage,
      {
        instructorId: args.instructorId,
        url,
        storageId: args.storageId,
      }
    );
  },
});

export const uploadStudentResultImage = internalMutation({
  args: {
    studentResultId: v.id("studentResults"),
    storageId: v.string(),
    contentType: v.string(),
  },
  handler: async (ctx, args) => {
    const studentResult = await ctx.db.get(args.studentResultId);
    if (!studentResult) {
      throw new Error("Student result not found");
    }

    const url = await ctx.storage.getUrl(args.storageId as Id<"_storage">);
    if (!url) {
      throw new Error("Failed to get URL for storage ID");
    }

    await ctx.db.patch(args.studentResultId, {
      imageUrl: url,
      imageStorageId: args.storageId,
    });

    return { storageId: args.storageId, url };
  },
});

export const updateInstructorProfileImage = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    storageId: v.string(),
  },
  handler: async (ctx, args) => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) {
      throw new Error("Instructor not found");
    }

    const url = await ctx.storage.getUrl(args.storageId as Id<"_storage">);
    if (!url) {
      throw new Error("Failed to get URL for storage ID");
    }

    await ctx.db.patch(args.instructorId, {
      profileImageStorageId: args.storageId,
      profileImageUrl: url,
    });

    return { storageId: args.storageId, url };
  },
});

export const updateInstructorPortfolioImage = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    storageId: v.string(),
    index: v.number(),
  },
  handler: async (ctx, args) => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) {
      throw new Error("Instructor not found");
    }

    const url = await ctx.storage.getUrl(args.storageId as Id<"_storage">);
    if (!url) {
      throw new Error("Failed to get URL for storage ID");
    }

    const currentStorageIds = instructor.portfolioImageStorageIds ?? [];
    const newStorageIds = [...currentStorageIds];

    while (newStorageIds.length <= args.index) {
      newStorageIds.push("");
    }
    newStorageIds[args.index] = args.storageId;

    const currentUrls = instructor.portfolioImages ?? [];
    const newUrls = [...currentUrls];
    while (newUrls.length <= args.index) {
      newUrls.push("");
    }
    newUrls[args.index] = url;

    await ctx.db.patch(args.instructorId, {
      portfolioImageStorageIds: newStorageIds,
      portfolioImages: newUrls,
    });

    return { storageId: args.storageId, url, index: args.index };
  },
});

export const updateInstructorProfileStorageId = mutation({
  args: {
    instructorId: v.id("instructors"),
    storageId: v.string(),
    url: v.string(),
  },
  // PR 1: explicit return type breaks the module self-reference cycle.
  returns: v.object({
    storageId: v.string(),
    url: v.string(),
  }),
  handler: async (ctx, args): Promise<{ storageId: string; url: string }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");
    // PR 1: delegate to the atomic helper so both tables are updated in one transaction.
    return await ctx.runMutation(
      internal.instructors.internalAtomicSetProfileImage,
      {
        instructorId: args.instructorId,
        url: args.url,
        storageId: args.storageId,
      }
    );
  },
});

export const updateInstructorPortfolioStorageIds = mutation({
  args: {
    instructorId: v.id("instructors"),
    storageIds: v.array(v.string()),
    urls: v.array(v.string()),
  },
  // PR 1: explicit return type breaks the module self-reference cycle.
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");
    // PR 1: delegate to the atomic helper so both tables are updated in one transaction.
    await ctx.runMutation(internal.instructors.internalAtomicSetPortfolioImages, {
      instructorId: args.instructorId,
      urls: args.urls,
      storageIds: args.storageIds,
    });
    return null;
  },
});

export const updateStudentResultStorageId = mutation({
  args: {
    studentResultId: v.id("studentResults"),
    storageId: v.string(),
    url: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");

    const studentResult = await ctx.db.get(args.studentResultId);
    if (!studentResult) throw new Error("Student result not found");

    await ctx.db.patch(args.studentResultId, {
      imageStorageId: args.storageId,
      imageUrl: args.url,
    });

    return { storageId: args.storageId, url: args.url };
  },
});

/**
 * Resolve the publicly visible instructor row for a slug.
 *
 * Mirrors `getPublicInventoryBySlug` / `getInstructorBySlug`: a slug can
 * have more than one row (a soft-deleted historical instructor plus an
 * active replacement), so collect every candidate and prefer a row that
 * is neither soft-deleted nor explicitly unlisted.
 */
async function findVisibleInstructorBySlug(
  ctx: QueryCtx,
  slug: string
): Promise<Doc<"instructors"> | null> {
  const candidates = await ctx.db
    .query("instructors")
    .withIndex("by_slug", (q) => q.eq("slug", slug))
    .collect();
  if (candidates.length === 0) return null;
  const visible = candidates.filter(
    (c) => c.deletedAt === undefined && c.isListed !== false
  );
  return visible[0] ?? null;
}

/**
 * Every value that may have been written to
 * `instructorTestimonials.instructorId` / `studentResults.instructorId`.
 *
 * The column is a free-form string for legacy reasons. Older rows use the
 * instructor slug (or `legacyInstructorRef`), newer rows use the Convex
 * `_id`. Public profile pages must match all of them or testimonials that
 * predate the Convex migration silently disappear.
 */
function instructorReferenceKeys(
  instructor: Doc<"instructors">
): string[] {
  return Array.from(
    new Set(
      [instructor._id, instructor.slug, instructor.legacyInstructorRef].filter(
        (value): value is string => typeof value === "string" && value.length > 0
      )
    )
  );
}

/**
 * Public, unauthenticated testimonials for an instructor profile page.
 *
 * `getTestimonialsByInstructorId` is auth-gated for the instructor/admin
 * dashboards, so it returns `[]` for signed-out visitors. Marketing and
 * platform both render public profile pages for anonymous visitors, so
 * this query exists with an explicit allow-list of fields (no `legacyId`,
 * no `instructorId` internals).
 */
export const getPublicTestimonialsByInstructorSlug = query({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const instructor = await findVisibleInstructorBySlug(ctx, args.slug);
    if (!instructor) return [];

    const byId = new Map<
      Id<"instructorTestimonials">,
      Doc<"instructorTestimonials">
    >();
    for (const reference of instructorReferenceKeys(instructor)) {
      const rows = await ctx.db
        .query("instructorTestimonials")
        .withIndex("by_instructorId", (q) => q.eq("instructorId", reference))
        .collect();
      for (const row of rows) {
        byId.set(row._id, row);
      }
    }

    return Array.from(byId.values())
      .sort(
        (a, b) =>
          (a.createdAt ?? a._creationTime) - (b.createdAt ?? b._creationTime)
      )
      .map((testimonial) => ({
        _id: testimonial._id,
        name: testimonial.name,
        text: testimonial.text,
        ...(testimonial.role ? { role: testimonial.role } : {}),
      }));
  },
});

/**
 * Public, unauthenticated student success stories (before/after images)
 * for an instructor profile page. Same legacy-id matching and allow-list
 * rationale as `getPublicTestimonialsByInstructorSlug`.
 */
export const getPublicStudentResultsByInstructorSlug = query({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const instructor = await findVisibleInstructorBySlug(ctx, args.slug);
    if (!instructor) return [];

    const byId = new Map<
      Id<"studentResults">,
      Doc<"studentResults">
    >();
    for (const reference of instructorReferenceKeys(instructor)) {
      const rows = await ctx.db
        .query("studentResults")
        .withIndex("by_instructorId", (q) => q.eq("instructorId", reference))
        .collect();
      for (const row of rows) {
        byId.set(row._id, row);
      }
    }

    const results = Array.from(byId.values()).sort(
      (a, b) =>
        (a.createdAt ?? a._creationTime) - (b.createdAt ?? b._creationTime)
    );

    const resolved = await Promise.all(
      results.map(async (result) => {
        const imageUrl = result.imageStorageId
          ? (await ctx.storage.getUrl(
              result.imageStorageId as Id<"_storage">
            )) ?? result.imageUrl
          : result.imageUrl;
        return {
          _id: result._id,
          imageUrl: imageUrl ?? null,
          studentName: result.studentName ?? null,
        };
      })
    );

    return resolved.filter(
      (result): result is { _id: Id<"studentResults">; imageUrl: string; studentName: string | null } =>
        typeof result.imageUrl === "string"
    );
  },
});

/** Returns all testimonials for a given instructor. */
export const getTestimonialsByInstructorId = query({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("instructorTestimonials")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();
  },
});

/** Returns public testimonials for active instructors. */
export const getPublicTestimonials = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const rawLimit = args.limit ?? 50;
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.floor(rawLimit), 0), 100)
      : 50;

    const publicVisible = await ctx.db
      .query("instructors")
      .withIndex("by_deletedAt", (q) => q.eq("deletedAt", undefined))
      .filter((q) => q.neq(q.field("isListed"), false))
      .collect();

    // `instructorTestimonials.instructorId` is a free-form string. Older
    // rows store the slug (or `legacyInstructorRef`), newer rows store the
    // Convex `_id`; index every reference so legacy testimonials are not
    // silently dropped from the public carousel.
    const instructorByReference = new Map<string, Doc<"instructors">>();
    for (const instructor of publicVisible) {
      for (const reference of instructorReferenceKeys(instructor)) {
        instructorByReference.set(reference, instructor);
      }
    }

    const testimonials = await ctx.db.query("instructorTestimonials").collect();
    const eligible: Array<{
      _creationTime: number;
      _id: string;
      text: string;
      author: string;
      role?: string;
      instructorName: string;
      instructorSlug: string;
    }> = [];
    for (const t of testimonials) {
      if (!t.instructorId) continue;
      const instructor = instructorByReference.get(t.instructorId);
      if (!instructor) continue;
      eligible.push({
        _creationTime: t._creationTime,
        _id: t._id,
        text: t.text,
        author: t.name,
        ...(t.role ? { role: t.role } : {}),
        instructorName: instructor.name ?? "",
        instructorSlug: instructor.slug ?? "",
      });
    }

    // Deterministic order so the query result can be cached and shared
    // across subscribers (a previous Math.random() shuffle made every
    // invocation different and prevented Convex result caching).
    eligible.sort((a, b) =>
      a._creationTime === b._creationTime
        ? a._id.localeCompare(b._id)
        : a._creationTime - b._creationTime
    );

    return eligible.slice(0, limit).map(({ _creationTime: _t, _id: _id, ...row }) => row);
  },
});

/** Returns all student results for a given instructor. */
export const getStudentResultsByInstructorId = query({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("studentResults")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();
  },
});

/** Returns a testimonial by ID, or null if not found/not owned by instructor. */
export const getTestimonialById = query({
  args: { id: v.id("instructorTestimonials"), instructorId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    const testimonial = await ctx.db.get(args.id);
    if (!testimonial || testimonial.instructorId !== args.instructorId) {
      return null;
    }
    return testimonial;
  },
});

export const getStudentResultById = query({
  args: { id: v.id("studentResults"), instructorId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    const result = await ctx.db.get(args.id);
    if (!result || result.instructorId !== args.instructorId) {
      return null;
    }
    return result;
  },
});

/** Updates instructor scheduling settings (timeZone, workingHours, and availability options). Requires admin role or self. */
export const updateInstructorSchedulingSettings = mutation({
  args: {
    id: v.id("instructors"),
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
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    
    if (!user || (user.role !== "admin" && user.role !== "instructor")) {
      throw new Error("Forbidden");
    }
    
    if (user.role === "instructor") {
      const instructor = await ctx.db.get(args.id);
      if (!instructor || instructor.userId !== identity.subject) {
        throw new Error("Forbidden");
      }
    }
    
    const { id, ...updates } = args;
    await ctx.db.patch(id, updates);
    return await ctx.db.get(id);
  },
});

/** Returns students with session pack info for an instructor. */
export const getInstructorStudentsWithSessionInfo = query({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    
    const sessionPacks = await ctx.db
      .query("sessionPacks")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();
    
    const studentsMap = new Map<string, {
      userId: string;
      sessionPackId: string;
      totalSessions: number;
      remainingSessions: number;
      expiresAt: number | null;
      status: string;
    }>();
    
    for (const pack of sessionPacks) {
      if (!studentsMap.has(pack.userId) || pack.status === "active") {
        studentsMap.set(pack.userId, {
          userId: pack.userId,
          sessionPackId: pack._id,
          totalSessions: pack.totalSessions,
          remainingSessions: pack.remainingSessions,
          expiresAt: pack.expiresAt ?? null,
          status: pack.status,
        });
      }
    }
    
    const result = await Promise.all(
      Array.from(studentsMap.values()).map(async (m) => {
        const user = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", m.userId))
          .first();

        const sessions = await ctx.db
          .query("sessions")
          .withIndex("by_studentId", (q) => q.eq("studentId", m.userId))
.filter((q) => q.eq(q.field("instructorId"), args.instructorId))
          .collect();

        const completedSessions = sessions.filter(s => s.status === "completed");
        const lastSession = completedSessions.length > 0
          ? completedSessions.sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))[0]
          : null;

        const workspace = await resolveActiveWorkspaceForPair(ctx, {
          instructorId: args.instructorId,
          studentUserId: m.userId,
        });

        return {
          userId: m.userId,
          email: user?.email ?? null,
          sessionPackId: m.sessionPackId,
          totalSessions: m.totalSessions,
          remainingSessions: m.remainingSessions,
          expiresAt: m.expiresAt,
          status: m.status,
          lastSessionCompletedAt: lastSession?.completedAt ?? null,
          completedSessionCount: completedSessions.length,
          workspaceId: workspace?._id ?? null,
        };
      })
    );

    return result;
  },
});

/** Returns the session count for a user's session pack with an instructor. */
export const getUserSessionCountForInstructor = query({
  args: { userId: v.string(), instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    
    const sessionPacks = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .filter((q) => q.eq(q.field("instructorId"), args.instructorId))
      .collect();
    
    if (sessionPacks.length === 0) {
      return null;
    }
    
    const activePacks = sessionPacks.filter(p => p.status === "active");
    const pack = activePacks.length > 0 ? activePacks[0] : sessionPacks[0];
    
    return {
      sessionPackId: pack._id,
      totalSessions: pack.totalSessions,
      remainingSessions: pack.remainingSessions,
      expiresAt: pack.expiresAt ?? null,
      status: pack.status,
    };
  },
});

/** Returns detailed info about a student with all their sessions for an instructor. */
export const getStudentDetails = query({
  args: { 
    instructorId: v.id("instructors"),
    studentId: v.string(),
  },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor || instructor.userId !== user.subject) {
      return null;
    }

    const studentUser = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.studentId))
      .first();

    if (!studentUser) {
      return null;
    }

    const sessionPacks = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId", (q) => q.eq("userId", args.studentId))
      .filter((q) => q.eq(q.field("instructorId"), args.instructorId))
      .collect();

    const activePacks = sessionPacks.filter(p => p.status === "active");
    const pack = activePacks.length > 0 ? activePacks[0] : sessionPacks[0];

    const allSessions = await ctx.db
      .query("sessions")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .filter((q) => q.eq(q.field("studentId"), args.studentId))
      .collect();

    const sortedSessions = allSessions.sort((a, b) => b.scheduledAt - a.scheduledAt);

    return {
      userId: args.studentId,
      email: studentUser.email,
      firstName: studentUser.firstName ?? null,
      lastName: studentUser.lastName ?? null,
      timeZone: studentUser.timeZone ?? null,
      sessionPack: pack ? {
        id: pack._id,
        totalSessions: pack.totalSessions,
        remainingSessions: pack.remainingSessions,
        expiresAt: pack.expiresAt ?? null,
        status: pack.status,
      } : null,
      sessions: sortedSessions.map(s => ({
        id: s._id,
        scheduledAt: s.scheduledAt,
        completedAt: s.completedAt ?? null,
        canceledAt: s.canceledAt ?? null,
        status: s.status,
        notes: s.notes ?? null,
        cancelReason: s.cancelReason ?? null,
      })),
    };
  },
});

export const getInstructorByEmailInternal = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    return await collectInstructorsByEmail(ctx, args.email);
  },
});

export const getInstructorBasicById = internalQuery({
  args: { id: v.id("instructors") },
  handler: async (ctx, args) => {
    const instructor = await ctx.db.get(args.id);
    if (!instructor) return null;
    return {
      name: instructor.name ?? null,
      userId: instructor.userId ?? null,
    };
  },
});

export const getPendingStudentInvitationsByEmail = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const now = Date.now();
    try {
      const invitations = (await ctx.db
        .query("studentInvitations" as any)
        .withIndex("by_email" as any)
        .filter((q) => q.eq(q.field("email"), args.email.toLowerCase()))
        .collect()) as unknown as StudentInvitationDoc[];

      return invitations.filter(
        inv => inv.status === "pending" && inv.expiresAt > now
      );
    } catch (err) {
      console.error("getPendingStudentInvitationsByEmail: invitation query failed", err);
      // Gracefully degrade until schema/codegen is updated to remove casts
      return [];
    }
  },
});

/** Deletes a testimonial by ID. Requires admin role or instructor ownership. */
export const deleteTestimonial = mutation({
  args: { id: v.id("instructorTestimonials") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    
    if (!user || (user.role !== "admin" && user.role !== "instructor")) {
      throw new Error("Forbidden");
    }
    
    const testimonial = await ctx.db.get(args.id);
    if (!testimonial) throw new Error("Testimonial not found");
    
    if (user.role === "instructor") {
      const instructor = await ctx.db
        .query("instructors")
        .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
        .first();
      if (!instructor || instructor._id !== testimonial.instructorId) {
        throw new Error("Forbidden");
      }
    }
    
    await ctx.db.delete(args.id);
    return { success: true };
  },
});

/** Deletes a student result by ID. Requires admin role or instructor ownership. */
export const deleteStudentResult = mutation({
  args: { id: v.id("studentResults") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    
    if (!user || (user.role !== "admin" && user.role !== "instructor")) {
      throw new Error("Forbidden");
    }
    
    const studentResult = await ctx.db.get(args.id);
    if (!studentResult) throw new Error("Student result not found");
    
    if (user.role === "instructor") {
      const instructor = await ctx.db
        .query("instructors")
        .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
        .first();
      if (!instructor || instructor._id !== studentResult.instructorId) {
        throw new Error("Forbidden");
      }
    }
    
    await ctx.db.delete(args.id);

    return { success: true };
  },
});

/** Checks seat availability for an instructor (public endpoint). */
export const checkSeatAvailability = query({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) {
      throw new Error("Instructor not found");
    }

    const activeSeats = await ctx.db
      .query("seatReservations")
      .withIndex("by_instructorId_status", (q) =>
        q.eq("instructorId", args.instructorId).eq("status", "active")
      )
      .collect();

    // `oneOnOneInventory` is REMAINING SELLABLE (D-1), not capacity. The old
    // `capacity - activeSeats` subtraction double-counted every sale. Keep the
    // response shape; `maxSeats` now reports the same remaining number.
    const remainingSeats = Math.max(0, instructor.oneOnOneInventory ?? 0);
    const activeCount = activeSeats.length;

    return {
      available: remainingSeats > 0,
      activeSeats: activeCount,
      maxSeats: remainingSeats,
      remainingSeats,
    };
  },
});

/**
 * Adds one sellable 1-on-1 seat. Read and write happen in one transaction, so a
 * concurrent sale cannot be overwritten by a stale absolute value from the
 * admin UI.
 */
export const incrementOneOnOneSeat = mutation({
  args: { id: v.id("instructors") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");

    const instructor = await ctx.db.get(args.id);
    if (!instructor) throw new Error("Instructor not found");

    const oldValue = instructor.oneOnOneInventory ?? 0;
    await ctx.db.patch(args.id, { oneOnOneInventory: oldValue + 1 });
    // Log the manual change so the nightly drift audit does not report a
    // phantom mismatch between the stored value and the ledger.
    await ctx.db.insert("inventoryChangeLog", {
      instructorSlug: instructor.slug ?? String(instructor._id),
      mentorshipType: "oneOnOne",
      changeType: "manual_update",
      oldValue,
      newValue: oldValue + 1,
      changedAt: Date.now(),
      source: `admin:${identity.subject}`,
    });
    return await ctx.db.get(args.id);
  },
});

/** Updates inventory fields for an instructor. Requires admin role. */
export const updateInstructorInventory = mutation({
  args: {
    id: v.id("instructors"),
    oneOnOneInventory: v.optional(v.number()),
    groupInventory: v.optional(v.number()),
    maxActiveStudents: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") throw new Error("Forbidden");

    const { id, ...updates } = args;
    const instructor = await ctx.db.get(id);
    if (!instructor) throw new Error("Instructor not found");

    const filteredUpdates: Record<string, number> = {};
    if (updates.oneOnOneInventory !== undefined) filteredUpdates.oneOnOneInventory = updates.oneOnOneInventory;
    if (updates.groupInventory !== undefined) filteredUpdates.groupInventory = updates.groupInventory;
    if (updates.maxActiveStudents !== undefined) filteredUpdates.maxActiveStudents = updates.maxActiveStudents;

    if (Object.keys(filteredUpdates).length === 0) {
      throw new Error("No valid fields to update");
    }

    // Log inventory edits (not maxActiveStudents) so the drift audit stays
    // meaningful.
    for (const [field, type] of [
      ["oneOnOneInventory", "oneOnOne"],
      ["groupInventory", "group"],
    ] as const) {
      const next = filteredUpdates[field];
      if (next === undefined) continue;
      const prev = (instructor[field] as number | undefined) ?? 0;
      if (next === prev) continue;
      await ctx.db.insert("inventoryChangeLog", {
        instructorSlug: instructor.slug ?? String(instructor._id),
        mentorshipType: type,
        changeType: "manual_update",
        oldValue: prev,
        newValue: next,
        changedAt: Date.now(),
        source: `admin:${identity.subject}`,
      });
    }

    await ctx.db.patch(id, { ...filteredUpdates, updatedAt: Date.now() });
    return await ctx.db.get(id);
  },
});

export const unlinkInstructorByUserId = internalMutation({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const instructor = await ctx.db
      .query("instructors")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();

    if (!instructor) {
      return { unlinked: false, reason: "No instructor found with matching userId", userId: args.userId };
    }

    await ctx.db.patch(instructor._id, { userId: undefined, updatedAt: Date.now() });
    return {
      unlinked: true,
      instructorId: instructor._id,
      instructorName: instructor.name ?? null,
      userId: args.userId,
    };
  },
});

type UnlinkInstructorResult =
  | { unlinked: true; instructorId: Id<"instructors">; instructorName: string | null; userId: string }
  | { unlinked: false; reason: string; userId: string };

export const unlinkClerkUserFromInstructor = internalAction({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<UnlinkInstructorResult> => {
    const result = await ctx.runMutation(internal.instructors.unlinkInstructorByUserId, { userId: args.userId });
    return result as UnlinkInstructorResult;
  },
});

export const linkInstructorToLegacyMentor = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    legacyInstructorRef: v.optional(v.string()),
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    const updates: Record<string, any> = {
      userId: args.userId,
      updatedAt: Date.now(),
    };
    if (args.legacyInstructorRef) {
      updates.legacyInstructorRef = args.legacyInstructorRef;
    }
    await ctx.db.patch(args.instructorId, updates);
    return { success: true };
  },
});

export const acceptStudentInvitation = internalMutation({
  args: {
    email: v.string(),
    instructorId: v.id("instructors"),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    let invitation: StudentInvitationDoc | null = null;
    try {
      invitation = (await ctx.db
        .query("studentInvitations" as any)
        .withIndex("by_email_instructorId" as any)
        .filter((q) => q.and(
          q.eq(q.field("email"), args.email.toLowerCase()),
          q.eq(q.field("instructorId"), args.instructorId),
          q.eq(q.field("status"), "pending"),
          q.gt(q.field("expiresAt"), now)
        ))
        .first()) as unknown as StudentInvitationDoc | null;
    } catch (err) {
      console.error("acceptStudentInvitation: invitation query failed", err);
      return { accepted: false, reason: "Invitation lookup unavailable" };
    }

    if (!invitation) {
      return { accepted: false, reason: "No pending invitation found" };
    }

    await ctx.db.patch(invitation._id, {
      status: "accepted",
    });

    return { accepted: true, invitationId: invitation._id as Id<any> };
  },
});

type LinkResult = {
  linked: boolean;
  reason?: string;
  instructorId?: Id<"instructors">;
  instructorName?: string | null;
  legacyInstructorRef?: string;
  email?: string;
  userId?: string;
  invitationId?: Id<any>;
  needsSessionPack?: boolean;
};

export const linkClerkUserToInstructor = internalAction({
  args: {
    userId: v.string(),
    email: v.string(),
  },
  handler: async (ctx, args): Promise<{ instructorLinking: LinkResult; studentLinking: LinkResult }> => {
    const { userId, email } = args;

    if (!email || typeof email !== "string") {
      return {
        instructorLinking: { linked: false, reason: "No email provided" },
        studentLinking: { linked: false, reason: "No email provided" },
      };
    }

    const normalizedEmail = email.toLowerCase();

    const instructorsWithEmail = await ctx.runQuery(
      internal.instructors.getInstructorByEmailInternal,
      { email: normalizedEmail }
    );

    let instructorResult: LinkResult = { linked: false, reason: "No instructor found with matching email", email };

    // `getInstructorByEmailInternal` returns soft-deleted rows too. Linking a
    // Clerk user to a deleted profile would resurrect a row the admin already
    // retired (and the duplicate-repair runbook leaves a soft-deleted row
    // behind on purpose), so only live rows are eligible.
    const liveInstructorsWithEmail = instructorsWithEmail.filter(
      (inst) => inst.deletedAt === undefined,
    );
    if (liveInstructorsWithEmail.length > 0) {
      const instructor = liveInstructorsWithEmail[0];

      // If userId is set and different, only refuse if it already
      // matches a real Clerk user ID format. Anything else (the
      // `seed-${slug}` and `admin-${slug}` placeholders written by
      // `seed-instructors.ts` and `httpAdminSyncInventory`, plus
      // any future placeholder convention) is safe to overwrite
      // with the real Clerk user ID — otherwise the existing
      // placeholder would block the instructor from ever signing
      // in as themselves.
      if (instructor.userId && instructor.userId !== userId && isClerkUserId(instructor.userId)) {
        // Surface this refusal instead of silently dropping it at
        // the webhook call site (`convex/http.ts:httpClerkWebhook`).
        // Without this, the instructor keeps signing in with the
        // new Clerk account while `getInstructorByUserId` keeps
        // returning null, and the only fix is a manual DB write.
        // A `console.warn` makes the refusal visible in Convex logs;
        // the audit-log row makes it queryable in
        // `listAuditLogs({ action: "instructor_linking_refused" })`
        // so an admin dashboard can surface "needs reconciliation"
        // without scraping logs.
        //
        // Greptile P2: dedup the audit write per
        // (targetId, existingClerkUserId, newClerkUserId) ATOMICALLY
        // via `internal.auditLog.recordInstructorLinkingRefusedAudit`.
        // Doing the check-and-write inside a single mutation
        // eliminates the race that two concurrent webhook
        // deliveries would otherwise exploit (each one reads
        // "no audit yet", then both insert). The action still
        // short-circuits, so retries on the same
        // (existingClerkUserId, newClerkUserId) pair produce
        // exactly one audit row.
        console.warn(
          `[linkClerkUserToInstructor] REFUSAL: instructor ${instructor._id} (email=${normalizedEmail}, existingClerkUser=${instructor.userId}) cannot be relinked to new Clerk user ${userId}. Run internal.instructors.linkInstructorToLegacyMentor to fix.`,
        );
        await ctx.runMutation(
          internal.auditLog.recordInstructorLinkingRefusedAudit,
          {
            instructorId: instructor._id,
            existingClerkUserId: instructor.userId,
            newClerkUserId: userId,
            email: normalizedEmail,
            details:
              `Instructor ${instructor._id} (${normalizedEmail}) is already linked to Clerk user ${instructor.userId}; refusing to relink to new Clerk user ${userId}.`,
          }
        );
        instructorResult = { linked: false, reason: "Instructor already linked to a different Clerk user", instructorId: instructor._id };
      } else {
        // Update with the Clerk userId (handles placeholder userIds like "admin-slug")
        await ctx.runMutation(internal.instructors.linkInstructorToLegacyMentor, {
          instructorId: instructor._id,
          legacyInstructorRef: (instructor as any).legacyInstructorRef ?? (instructor as any).legacyId,
          userId,
        });

        instructorResult = {
          linked: true,
          instructorId: instructor._id,
          instructorName: instructor.name ?? null,
          userId,
          legacyInstructorRef: ((instructor as any).legacyInstructorRef ?? (instructor as any).legacyId) ?? undefined,
          email,
        };
      }
    } else if (process.env.CLERK_AUTO_CREATE_INSTRUCTOR === "true") {
      // Check if instructor already exists by userId (could have been created by handleClerkUserCreated)
      const existingByUserId = await ctx.runQuery(
        internal.instructors.getInstructorByUserIdInternal,
        { userId }
      );

      if (existingByUserId) {
        // Already created by handleClerkUserCreated, just link
        await ctx.runMutation(internal.instructors.linkInstructorToLegacyMentor, {
          instructorId: existingByUserId._id,
          legacyInstructorRef: (existingByUserId as any).legacyInstructorRef ?? (existingByUserId as any).legacyId,
          userId,
        });

        instructorResult = {
          linked: true,
          instructorId: existingByUserId._id,
          instructorName: existingByUserId.name ?? null,
          userId,
          legacyInstructorRef: ((existingByUserId as any).legacyInstructorRef ?? (existingByUserId as any).legacyId) ?? undefined,
          email: normalizedEmail,
        };
      } else {
        // Auto-create instructor if none found and feature flag is enabled
        const nameFromEmail = normalizedEmail.split("@")[0].replace(/[^a-z0-9]/gi, " ").trim().split(/\s+/).map((part, i) => i === 0 ? part.charAt(0).toUpperCase() + part.slice(1) : part).join(" ") || normalizedEmail;

        // Don't create instructor if we don't have at least name or email
        if (!nameFromEmail && !normalizedEmail) {
          instructorResult = { linked: false, reason: "Cannot create instructor: no name or email available", email: normalizedEmail };
        } else {
          const instructorId = await ctx.runMutation(internal.instructors.createInstructorInternal, {
            userId,
            name: nameFromEmail || undefined,
            email: normalizedEmail,
            isActive: true,
            isNew: true,
          });

          instructorResult = {
            linked: true,
            instructorId: instructorId as Id<"instructors">,
            instructorName: nameFromEmail || null,
            userId,
            email: normalizedEmail,
          };
        }
      }
    }

    const pendingInvitations = await ctx.runQuery(
      internal.instructors.getPendingStudentInvitationsByEmail,
      { email: normalizedEmail }
    );

    let studentResult: LinkResult = { linked: false, reason: "No pending student invitation found", email };

    if (pendingInvitations.length > 0) {
      const pendingInvitation = pendingInvitations[0];
      await ctx.runMutation(internal.instructors.acceptStudentInvitation, {
        email: normalizedEmail,
        instructorId: pendingInvitation.instructorId,
      });

      studentResult = {
        linked: true,
        invitationId: pendingInvitation._id as Id<any>,
        legacyInstructorRef: pendingInvitation.instructorId.toString(),
        email,
        needsSessionPack: true,
      };
    }

    return {
      instructorLinking: instructorResult,
      studentLinking: studentResult,
    };
  },
});

export const getInstructorByUserIdInternal = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("instructors")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
  },
});

export const getInstructorByIdInternal = internalQuery({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.instructorId);
  },
});

export const createInstructorInternal = internalMutation({
  args: {
    userId: v.optional(v.string()),
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    isActive: v.boolean(),
    isNew: v.boolean(),
  },
  handler: async (ctx, args) => {
    if (!args.name && !args.email) {
      throw new Error("At least one of name or email is required");
    }
    // Greptile P2 (round 2): normalize email on write so the `by_email`
    // index lookup in `getInstructorByEmailInternal` and
    // `getInstructorLinkingStatusForCurrentUser` becomes reliable.
    // Pre-existing mixed-case rows are still tolerated by the
    // case-insensitive fallback scan in the status query, but
    // normalizing on write prevents the legacy state from growing.
    const normalizedEmail = args.email?.toLowerCase().trim();

    // Duplicate-email guard. `instructors.by_email` is NOT unique, and
    // `createInstructorForClerkUserInternal` used to fall through to this
    // insert when an instructor profile already existed for the same email
    // but was linked to a DIFFERENT (e.g. stale) Clerk user. That produced
    // two live rows for one email, which surfaced as the same email twice
    // in the admin "Instructor ID" picker and split the profile between the
    // two Clerk accounts. The read path now refuses that case with a
    // friendly reason; this atomic write-side guard closes the race between
    // that read and this insert (and protects every other internal caller).
    //
    // Soft-deleted rows are deliberately ignored: re-hiring an instructor
    // whose old profile was deleted must still be possible.
    if (normalizedEmail) {
      const existingForEmail = await collectInstructorsByEmail(
        ctx,
        normalizedEmail,
      );
      const liveForEmail = existingForEmail.find(
        (inst) => inst.deletedAt === undefined,
      );
      if (liveForEmail) {
        throw new Error(
          `INSTRUCTOR_EMAIL_EXISTS:${JSON.stringify({
            email: normalizedEmail,
            existingInstructorId: liveForEmail._id,
            existingClerkUserId: isClerkUserId(liveForEmail.userId)
              ? liveForEmail.userId
              : null,
          })}`,
        );
      }
    }

    return await ctx.db.insert("instructors", {
      userId: args.userId,
      name: args.name ?? undefined,
      email: normalizedEmail,
      isActive: args.isActive,
      isNew: args.isNew,
      maxActiveStudents: 10,
      oneOnOneInventory: 0,
      groupInventory: 0,
    });
  },
});

/**
 * One-off production migration: lowercases the `email` field on every
 * instructor row. Run after this PR merges via
 * `npx convex run --prod --inline 'JSON.stringify({})' internal.instructors.normalizeAllInstructorEmails`.
 *
* Greptile P2 (round 2, "Fallback Scan Can Miss") flagged that the
  * case-insensitive fallback scan in `getInstructorLinkingStatusForCurrentUser`
  * could miss rows outside its `.take(N)` window, and that mixed-case
  * emails remain writable. We addressed both:
  *
  *   1. The read path now uses `.collect()` (no truncation) and walks
  *      every deduped row, so a mixed-case row past the previous 5000-row
  *      bound is still surfaced. See that query's doc comment.
  *   2. Write paths now lowercase on insert/update
  *      (`createInstructorInternal`, `internalAtomicFullUpdateInstructor`)
  *      so the `by_email` index stays reliable going forward.
  *
  * This mutation finishes the job for the legacy rows that pre-date the
  * write-path normalization. It is idempotent — lowercasing an
  * already-lowercase email is a no-op — so re-running it after a partial
  * pass is safe. The caller MUST be a Convex admin: the mutation is
  * `internal`, so it is only invokable from the Convex CLI / dashboard
  * with `CONVEX_HTTP_KEY`, not from a client.
  */
/**
 * One-off production migration: lowercases the `email` field on every
 * instructor row. Run after this PR merges via
 * `npx convex run --prod migrations:run '{"fn":"migrations:runNormalizeAllInstructorEmails"}'`.
 *
 * Greptile P2 (round 2, "Fallback Scan Can Miss") flagged that the
 * case-insensitive fallback scan in `getInstructorLinkingStatusForCurrentUser`
 * could miss rows outside its `.take(N)` window, and that mixed-case
 * emails remain writable. We addressed both:
 *
 *   1. The read path now uses a bounded `.take(N)` fallback (where
 *      N is well under Convex's 8192 per-transaction limit) and walks
 *      every deduped row, so a mixed-case row past the bound is
 *      surfaced by the index path in steady state. See that query's
 *      doc comment.
 *   2. Write paths now lowercase on insert/update
 *      (`createInstructorInternal`, `internalAtomicFullUpdateInstructor`)
 *      so the `by_email` index stays reliable going forward.
 *
 * This migration finishes the job for the legacy rows that pre-date the
 * write-path normalization. The actual definition lives in
 * `convex/migrations.ts` so it uses the project's batched, resumable
 * migration framework (`@convex-dev/migrations`). Idempotent —
 * lowercasing an already-normalized email is a no-op — so re-running
 * after a partial pass is safe.
 *
 * Greptile P1 round 3 ("Migration Cannot Scale Safely"): the previous
 * single-mutation implementation could exceed Convex's per-transaction
 * document limit (8192) if the instructors table grew large. The
 * batched framework processes rows in chunks (default batch size 50,
 * overridable via `Migrations.runner` options), is resumable, and
 * returns a status the operator can poll.
 */
export const deactivateInstructorInternal = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    actorId: v.optional(v.string()),
    actorRole: v.optional(v.union(
      v.literal("admin"),
      v.literal("support"),
      v.literal("instructor"),
      v.literal("student"),
      v.literal("system"),
    )),
    audit: v.optional(v.object({
      action: v.string(),
      targetType: v.string(),
      targetId: v.string(),
      details: v.optional(v.string()),
      metadata: v.optional(v.record(v.string(), v.any())),
    })),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.instructorId, {
      isActive: false,
      updatedAt: Date.now(),
    });
    if (args.audit) {
      await writeAuditLog(ctx, {
        actorId: args.actorId ?? "system",
        actorRole: args.actorRole ?? "system",
        action: args.audit.action,
        targetType: args.audit.targetType,
        targetId: args.audit.targetId,
        details: args.audit.details,
        metadata: args.audit.metadata,
      });
    }
  },
});

/**
 * Binds an instructor row to a Clerk user id.
 *
 * Internal-only: the caller has already verified that the row is an
 * unlinked placeholder matched by invitation or email
 * (`createInstructorForClerkUser`). A public version let any caller
 * overwrite another instructor's `userId` and take over the profile.
 *
 * User-initiated linking (the Google Calendar OAuth callback) goes
 * through `linkMyInstructorProfile`, which derives the id from the
 * authenticated identity and verifies email ownership.
 */
export const backfillInstructorUserId = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) {
      throw new Error("Instructor not found");
    }
    await ctx.db.patch(args.instructorId, {
      userId: args.userId,
      updatedAt: Date.now(),
    });
    return { success: true };
  },
});

/**
 * Links the signed-in instructor's placeholder profile to their Clerk
 * user id. Used by the Google Calendar OAuth callback, which
 * authenticates as the instructor but may find their pre-existing
 * placeholder row by email instead of `userId`.
 *
 * Guards (all derived server-side, no client-supplied identity):
 *   - the caller must be authenticated,
 *   - the instructor row's email must match the caller's identity email,
 *   - the row must not already be bound to a different Clerk user.
 *
 * Idempotent: re-linking the caller's own row is a no-op.
 */
export const linkMyInstructorProfile = mutation({
  args: {
    instructorId: v.id("instructors"),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const identityEmail = identity.email?.trim().toLowerCase();
    if (!identityEmail) throw new Error("Unauthorized: no email on identity");

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) throw new Error("Instructor not found");

    const instructorEmail = instructor.email?.trim().toLowerCase();
    if (!instructorEmail || instructorEmail !== identityEmail) {
      throw new Error("Forbidden: instructor does not belong to caller");
    }

    if (
      isClerkUserId(instructor.userId) &&
      instructor.userId !== identity.subject
    ) {
      throw new Error("Forbidden: instructor is already linked to another user");
    }

    if (instructor.userId === identity.subject) {
      return { success: true, linked: false };
    }

    await ctx.db.patch(args.instructorId, {
      userId: identity.subject,
      updatedAt: Date.now(),
    });
    return { success: true, linked: true };
  },
});

/**
 * Internal action backing the bearer-auth HTTP endpoint
 * `POST /instructors/create-for-clerk-user` (CONVEX_HTTP_KEY, see
 * `convex/http.ts:httpCreateInstructorForClerkUser`). Contains the
 * full lookup/create/sync logic. Auth is enforced by the HTTP endpoint;
 * no Clerk session required (server-to-server caller). The legacy
 * public `action` wrapper was removed in PR D once PR #669 confirmed
 * all consumers had migrated to the HTTP transport.
 */
export const createInstructorForClerkUserInternal = internalAction({
  args: {
    userId: v.string(),
    email: v.optional(v.string()),
    name: v.optional(v.string()),
    instructorId: v.optional(v.id("instructors")),
    actorId: v.optional(v.string()),
    actorRole: v.optional(v.union(v.literal("admin"), v.literal("support"), v.literal("instructor"), v.literal("student"), v.literal("system"))),
    /**
     * Greptile P1 (fifteenth pass, follow-up): webhook-driven callers
     * (Inngest Clerk-lifecycle events, the Clerk webhook handler)
     * default to `false` so an EXPLICIT admin -> instructor demotion
     * propagates correctly. The /api/instructor/sync-role self-heal
     * route opts in with `true` because the metadata-driven claim is
     * a best-effort reconciliation, not an instruction to demote
     * someone. The /users/ops-set-role HTTP endpoint has its own
     * elevated-preservation enforcement at the action layer; this
     * flag is purely for the create-for-clerk-user webhook path.
     */
    enforceElevatedPreservation: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ success: boolean; instructorId?: Id<"instructors">; reason?: string }> => {
    const actorId = args.actorId ?? "system";
    const actorRole = args.actorRole ?? "system";
    const preserveElevated = args.enforceElevatedPreservation === true;

    /**
     * Greptile P1 (fifteenth pass): mirror the mutation's args
     * faithfully. The `enforceElevatedPreservation` flag is forwarded;
     * if it is set, a refusal to overwrite elevated propagates as a
     * `preserved: true` shape on the action result -- not a 500.
     */
    async function syncRole(args: {
      userId: string;
      role: "student" | "instructor" | "admin" | "video_editor";
      audit: {
        action: string;
        targetType: string;
        targetId: string;
        details: string;
        metadata?: Record<string, unknown>;
      };
    }): Promise<{ preserved?: boolean; currentRole?: string }> {
      try {
        await ctx.runMutation(internal.users.setUserRoleTrusted, {
          userId: args.userId,
          role: args.role,
          actorId,
          actorRole,
          ...(preserveElevated ? { enforceElevatedPreservation: true } : {}),
          audit: args.audit,
        });
        return {};
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (preserveElevated && msg.startsWith("ELEVATED_ROLE_PRESERVED:")) {
          console.warn(
            `[platform:createInstructorForClerkUser] preserved elevated role on ${args.userId}; skipping role sync. Original error: ${msg}`,
          );
          try {
            const parsed = JSON.parse(msg.slice("ELEVATED_ROLE_PRESERVED:".length)) as {
              currentRole: string;
              requestedRole: string;
            };
            return { preserved: true, currentRole: parsed.currentRole };
          } catch {
            return { preserved: true };
          }
        }
        throw e;
      }
    }

    const existing = await ctx.runQuery(
      internal.instructors.getInstructorByUserIdInternal,
      { userId: args.userId }
    );

    if (existing) {
      console.log("createInstructorForClerkUser: Instructor already exists", args.userId);
      await syncRole({
        userId: args.userId,
        role: "instructor",
        audit: {
          action: "create_instructor_for_clerk_user",
          targetType: "instructor",
          targetId: existing._id,
          details: `Instructor already existed for user ${args.userId}; role synced to instructor`,
        },
      });
      console.log("createInstructorForClerkUser: Updated user role to instructor", args.userId);
      return { success: true, instructorId: existing._id, reason: "Already exists" };
    }

    // Instructors created by the admin dashboard before the Clerk user exists
    // are stored with a placeholder userId (e.g. `admin-<slug>`). When the
    // invited instructor later signs up, link the real Clerk userId to that
    // existing record instead of creating a duplicate.
    //
    // Prefer an invitation-specific instructorId when the Clerk webhook carries
    // one in public metadata; this prevents ambiguous email matches when
    // multiple placeholder records exist for the same address.
    const normalizedEmail = args.email?.toLowerCase().trim();

    /**
     * Surface an email conflict instead of silently creating a second
     * instructor row. `instructors.by_email` is not unique, so the old
     * fall-through-to-insert path turned a stale Clerk link into a duplicate
     * profile: two live rows for the same email, which the admin "Instructor
     * ID" picker rendered as the same address twice and which split the
     * instructor's data between their old and new Clerk accounts.
     *
     * The write-side guard in `createInstructorInternal` already blocks the
     * duplicate atomically; this helper only makes the refusal observable
     * (action result + deduped audit row) so operators can find the record
     * that needs reconciliation.
     */
    const refuseDuplicateEmail = async (
      instructor: Doc<"instructors">,
      existingClerkUserId: string,
      source: string,
    ): Promise<{ success: false; instructorId: Id<"instructors">; reason: string }> => {
      const reason =
        `Instructor profile ${instructor._id} (${normalizedEmail ?? instructor.email ?? "<no email>"}) ` +
        `is already linked to Clerk user ${existingClerkUserId}; refusing to create a duplicate profile for ${args.userId}`;
      console.warn(`[createInstructorForClerkUser] ${source}: ${reason}`);
      if (normalizedEmail) {
        await ctx.runMutation(
          internal.auditLog.recordInstructorLinkingRefusedAudit,
          {
            instructorId: instructor._id,
            existingClerkUserId,
            newClerkUserId: args.userId,
            email: normalizedEmail,
            details: `${source}: ${reason}. Run internal.adminMigration.relinkDuplicateInstructorEmail to reconcile.`,
          },
        );
      }
      return { success: false, instructorId: instructor._id, reason };
    };

    if (args.instructorId) {
      const invited = await ctx.runQuery(
        internal.instructors.getInstructorByIdInternal,
        { instructorId: args.instructorId }
      );
      if (invited && invited.deletedAt === undefined) {
        if (!isClerkUserId(invited.userId)) {
          console.log(
            "createInstructorForClerkUser: Linking invited instructor to Clerk user",
            args.userId,
            invited._id
          );
          await ctx.runMutation(internal.instructors.backfillInstructorUserId, {
            instructorId: invited._id,
            userId: args.userId,
          });
          await syncRole({
            userId: args.userId,
            role: "instructor",
            audit: {
              action: "create_instructor_for_clerk_user",
              targetType: "instructor",
              targetId: invited._id,
              details: `Linked invited instructor profile (${invited._id}) to Clerk user ${args.userId}`,
              metadata: { userId: args.userId, email: normalizedEmail, name: args.name },
            },
          });
          return { success: true, instructorId: invited._id, reason: "Linked invited instructor" };
        }
        // The invited profile is already bound to a real Clerk user. If that
        // is not the caller's user, this is the stale-link case: refund the
        // conflict instead of inserting a duplicate.
        if (invited.userId && invited.userId !== args.userId) {
          return await refuseDuplicateEmail(invited, invited.userId, "invited instructor");
        }
      }
    }

    // Fallback: email-only placeholder lookup for callers that don't have an
    // invitation-specific instructorId (e.g., manual role changes or older
    // Inngest events). This still protects against binding to a Clerk userId.
    if (normalizedEmail) {
      const byEmail = await ctx.runQuery(
        internal.instructors.getInstructorByEmailInternal,
        { email: normalizedEmail }
      );
      const liveByEmail = byEmail.filter((inst) => inst.deletedAt === undefined);
      const placeholder = liveByEmail.find((inst) => !isClerkUserId(inst.userId));
      if (placeholder) {
        console.log(
          "createInstructorForClerkUser: Linking existing instructor to Clerk user",
          args.userId,
          placeholder._id
        );
        await ctx.runMutation(internal.instructors.backfillInstructorUserId, {
          instructorId: placeholder._id,
          userId: args.userId,
        });
        await syncRole({
          userId: args.userId,
          role: "instructor",
          audit: {
            action: "create_instructor_for_clerk_user",
            targetType: "instructor",
            targetId: placeholder._id,
            details: `Linked existing instructor profile (${placeholder._id}) to Clerk user ${args.userId}`,
            metadata: { userId: args.userId, email: normalizedEmail, name: args.name },
          },
        });
        return { success: true, instructorId: placeholder._id, reason: "Linked existing instructor" };
      }

      // Any remaining live row for this email is already linked to a
      // different Clerk user. Creating another row here is exactly how the
      // duplicate-email bug was born.
      const linkedElsewhere = liveByEmail.find(
        (inst) => inst.userId && inst.userId !== args.userId,
      );
      if (linkedElsewhere?.userId) {
        return await refuseDuplicateEmail(
          linkedElsewhere,
          linkedElsewhere.userId,
          "email match",
        );
      }
    }

    let instructorId: Id<"instructors">;
    try {
      instructorId = await ctx.runMutation(internal.instructors.createInstructorInternal, {
        userId: args.userId,
        name: args.name,
        email: args.email,
        isActive: true,
        isNew: true,
      });
    } catch (e) {
      // `createInstructorInternal` re-checks email uniqueness atomically. A
      // concurrent webhook could have inserted the winning row between the
      // lookups above and this write; translate that tagged error into the
      // same refusal shape instead of surfacing a 500.
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.startsWith("INSTRUCTOR_EMAIL_EXISTS:")) {
        try {
          const conflict = JSON.parse(msg.slice("INSTRUCTOR_EMAIL_EXISTS:".length)) as {
            existingInstructorId: Id<"instructors">;
            existingClerkUserId: string | null;
          };
          const conflictRow = await ctx.runQuery(
            internal.instructors.getInstructorByIdInternal,
            { instructorId: conflict.existingInstructorId },
          );
          if (conflictRow && conflict.existingClerkUserId) {
            return await refuseDuplicateEmail(
              conflictRow,
              conflict.existingClerkUserId,
              "insert race",
            );
          }
        } catch {
          // Fall through to the generic error below.
        }
      }
      throw e;
    }

    console.log("createInstructorForClerkUser: Created instructor", args.userId, instructorId);

    await syncRole({
      userId: args.userId,
      role: "instructor",
      audit: {
        action: "create_instructor_for_clerk_user",
        targetType: "instructor",
        targetId: instructorId,
        details: `Created instructor profile for user ${args.userId}`,
        metadata: { userId: args.userId, email: args.email, name: args.name },
      },
    });
    console.log("createInstructorForClerkUser: Set user role to instructor", args.userId);

    return { success: true, instructorId };
  },
});

/**
 * Internal action backing the bearer-auth HTTP endpoint
 * `POST /instructors/deactivate-by-user-id` (CONVEX_HTTP_KEY, see
 * `convex/http.ts:httpDeactivateInstructorByUserId`). Auth is enforced
 * by the HTTP endpoint; no Clerk session required (server-to-server
 * caller). The legacy public `action` wrapper was removed in PR D
 * once PR #669 confirmed all consumers had migrated to the HTTP
 * transport.
 */
export const deactivateInstructorByUserIdInternal = internalAction({
  args: {
    userId: v.string(),
    actorId: v.optional(v.string()),
    actorRole: v.optional(v.union(v.literal("admin"), v.literal("support"), v.literal("instructor"), v.literal("student"), v.literal("system"))),
  },
  handler: async (ctx, args): Promise<{ success: boolean; instructorId?: Id<"instructors">; reason?: string }> => {
    const instructor = await ctx.runQuery(
      internal.instructors.getInstructorByUserIdInternal,
      { userId: args.userId }
    );

    if (!instructor) {
      console.log("deactivateInstructorByUserId: No instructor found", args.userId);
      return { success: false, reason: "No instructor found" };
    }

    await ctx.runMutation(internal.instructors.deactivateInstructorInternal, {
      instructorId: instructor._id,
      actorId: args.actorId ?? "system",
      actorRole: args.actorRole ?? "system",
      audit: {
        action: "deactivate_instructor_by_user_id",
        targetType: "instructor",
        targetId: instructor._id,
        details: `Deactivated instructor for user ${args.userId}`,
        metadata: { userId: args.userId },
      },
    });

    console.log("deactivateInstructorByUserId: Deactivated instructor", args.userId, instructor._id);

    return { success: true, instructorId: instructor._id };
  },
});

// Structural type for studentInvitations to avoid reliance on TableNames when
// generated types are stale in certain build environments.
type StudentInvitationDoc = {
  _id: Id<any>;
  _creationTime: number;
  email: string;
  instructorId: Id<"instructors">;
  clerkInvitationId?: string;
  expiresAt: number;
  status: "pending" | "accepted" | "expired" | "cancelled";
  deletedAt?: number;
  legacyId?: string;
};

// ---------------------------------------------------------------------------
// Inventory holds (W2)
// ---------------------------------------------------------------------------

/**
 * Consumes the reservation created with the order. Called by both fulfilment
 * workers after the pack/seat exist. Does not decrement again; a legacy order
 * with no hold falls back to the old decrement-once path.
 */
export const consumeInventoryHold = internalMutation({
  args: {
    orderId: v.id("orders"),
    instructorId: v.id("instructors"),
    type: v.union(v.literal("oneOnOne"), v.literal("group")),
    purchaseId: v.string(),
  },
  handler: async (ctx, args) => {
    return await consumeHoldForOrder(ctx, {
      orderId: args.orderId,
      instructorId: args.instructorId,
      type: args.type as InventoryType,
      purchaseId: args.purchaseId,
    });
  },
});

/** Returns a held unit for an abandoned/canceled/failed order. */
export const releaseInventoryHold = internalMutation({
  args: { orderId: v.id("orders"), reason: v.string() },
  handler: async (ctx, args) => {
    return await releaseHoldForOrder(ctx, args.orderId, args.reason);
  },
});

/**
 * Releases holds whose TTL elapsed while the order never became paid.
 * A paid order is skipped: its worker consumes the hold, and a missed
 * consume is surfaced by the drift audit rather than silently resold.
 */
export const releaseExpiredHolds = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const expired = await ctx.db
      .query("inventoryHolds")
      .withIndex("by_status_expiresAt", (q) =>
        q.eq("status", "held").lt("expiresAt", now)
      )
      .collect();

    let released = 0;
    for (const hold of expired) {
      const order = await ctx.db.get(hold.orderId);
      if (order?.status === "paid") continue;
      const result = await releaseHoldForOrder(ctx, hold.orderId, "expired");
      if (result.released) released++;
    }

    return { expired: expired.length, released };
  },
});

/**
 * Heartbeat wrapper for the scheduled inventory-hold sweep. The heartbeat is
 * scheduled by an action before the mutation runs, so a mutation that rolls
 * back after hitting a Convex limit cannot erase the heartbeat.
 */
export const releaseExpiredHoldsWithHeartbeat = internalAction({
  args: {},
  handler: async (ctx): Promise<{ expired: number; released: number }> => {
    await scheduleCronHeartbeat(ctx, {
      cron: "expire-inventory-holds",
      expectedEveryMinutes: 5,
    });
    return await ctx.runMutation(internal.instructors.releaseExpiredHolds, {});
  },
});

/**
 * Compares each instructor's stored inventory with the latest ledger value.
 * A mismatch means a path moved the number without logging it (or vice
 * versa). Intended for the nightly audit, not a hot path.
 */
type InventoryDriftRow = {
  instructorId: Id<"instructors">;
  instructorSlug: string;
  type: InventoryType;
  current: number;
  expected: number;
  lastChangeAt: number;
};

export const getInventoryDrift = internalQuery({
  args: {},
  handler: async (ctx): Promise<InventoryDriftRow[]> => {
    const instructors = await ctx.db.query("instructors").collect();
    const drift: InventoryDriftRow[] = [];

    for (const inst of instructors) {
      if (inst.deletedAt) continue;
      const slug = inst.slug ?? String(inst._id);
      const rows = await ctx.db
        .query("inventoryChangeLog")
        .withIndex("by_instructorSlug", (q) => q.eq("instructorSlug", slug))
        .collect();

      for (const type of ["oneOnOne", "group"] as const) {
        const typed = rows.filter((row) => row.mentorshipType === type);
        if (typed.length === 0) continue;

        // Multiple rows can share a timestamp (one mutation releasing several
        // units). If ANY row at the latest timestamp equals the stored value,
        // the last write is consistent; comparing an arbitrary intermediate
        // row would report a phantom drift.
        const latestAt = typed.reduce(
          (max, row) => Math.max(max, row.changedAt),
          0
        );
        const latestRows = typed.filter((row) => row.changedAt === latestAt);
        const current =
          (inst[inventoryField(type)] as number | undefined) ?? 0;

        if (latestRows.some((row) => row.newValue === current)) continue;

        const expected = latestRows[latestRows.length - 1].newValue;
        if (expected !== current) {
          drift.push({
            instructorId: inst._id,
            instructorSlug: slug,
            type,
            current,
            expected,
            lastChangeAt: latestAt,
          });
        }
      }
    }

    return drift;
  },
});

/** Nightly drift audit; logs when the ledger and stored values disagree. */
export const auditInventoryDrift = internalAction({
  args: {},
  handler: async (ctx): Promise<{ drift: number }> => {
    await scheduleCronHeartbeat(ctx, {
      cron: "audit-inventory-drift",
      expectedEveryMinutes: 24 * 60,
    });

    const drift: InventoryDriftRow[] = await ctx.runQuery(
      internal.instructors.getInventoryDrift,
      {}
    );
    if (drift.length > 0) {
      console.error("Inventory drift detected", drift);
    }
    return { drift: drift.length };
  },
});
