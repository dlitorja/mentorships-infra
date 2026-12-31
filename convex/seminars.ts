import { query, mutation } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { getActiveUserRowsForSubject } from "./lib/activeUser";
import {
  SEMINAR_DESCRIPTION_MAX_LENGTH,
  SEMINAR_HOST_NAME_MAX_LENGTH,
  SEMINAR_MVP_ENABLED_FLAG,
  SEMINAR_TIMEZONE_MAX_LENGTH,
  isValidSeminarCapacity,
  normalizeOptionalSeminarText,
  normalizeSeminarEmail,
  normalizeSeminarName,
  normalizeSeminarSlug,
  normalizeSeminarTitle,
  slugifySeminarTitle,
} from "./lib/seminarPolicy";

function seminarMvpEnabled(): boolean {
  return process.env[SEMINAR_MVP_ENABLED_FLAG] === "true";
}

async function isAdminUser(
  ctx: QueryCtx | MutationCtx,
  userId: string
): Promise<boolean> {
  const rows = await getActiveUserRowsForSubject(ctx, userId);
  return rows.some((row) => row.role === "admin");
}

async function requireAdmin(
  ctx: QueryCtx | MutationCtx,
  userId: string
): Promise<void> {
  if (!(await isAdminUser(ctx, userId))) {
    throw new Error("Admin access required");
  }
}

async function countRegistered(
  ctx: QueryCtx | MutationCtx,
  seminarId: Id<"seminars">
): Promise<number> {
  const rows = await ctx.db
    .query("seminarRegistrations")
    .withIndex("by_seminar_status", (q) =>
      q.eq("seminarId", seminarId).eq("status", "registered")
    )
    .collect();
  return rows.length;
}

/** Admin paginated list of seminars with registration counts; requires active admin. */
export const listSeminars = query({
  args: { paginationOpts: v.any() },
  handler: async (ctx, args) => {
    if (!seminarMvpEnabled()) {
      throw new Error("Seminar MVP is disabled");
    }
    const user = await ctx.auth.getUserIdentity();
    if (!user) throw new Error("Unauthorized");
    await requireAdmin(ctx, user.subject);

    const result = await ctx.db
      .query("seminars")
      .order("desc")
      .paginate(args.paginationOpts);
    const page = await Promise.all(
      result.page.map(async (seminar) => {
        const registeredCount = await countRegistered(ctx, seminar._id);
        return {
          id: seminar._id,
          slug: seminar.slug,
          title: seminar.title,
          description: seminar.description ?? null,
          hostName: seminar.hostName ?? null,
          startAt: seminar.startAt,
          endAt: seminar.endAt ?? null,
          timezone: seminar.timezone ?? null,
          capacity: seminar.capacity,
          status: seminar.status,
          createdAt: seminar.createdAt,
          registeredCount,
          remainingCapacity: Math.max(0, seminar.capacity - registeredCount),
        };
      })
    );
    return {
      page,
      continueCursor: result.isDone ? null : result.continueCursor,
      isDone: result.isDone,
    };
  },
});

/** Admin create seminar. Additive only; default status draft. */
export const createSeminar = mutation({
  args: {
    title: v.string(),
    slug: v.optional(v.string()),
    description: v.optional(v.string()),
    hostName: v.optional(v.string()),
    hostInstructorId: v.optional(v.id("instructors")),
    startAt: v.number(),
    endAt: v.optional(v.number()),
    timezone: v.optional(v.string()),
    capacity: v.number(),
    status: v.optional(v.union(v.literal("draft"), v.literal("published"))),
  },
  handler: async (ctx, args) => {
    if (!seminarMvpEnabled()) {
      throw new Error("Seminar MVP is disabled");
    }
    const user = await ctx.auth.getUserIdentity();
    if (!user) throw new Error("Unauthorized");
    await requireAdmin(ctx, user.subject);

    const title = normalizeSeminarTitle(args.title);
    if (!title) throw new Error("Invalid seminar title");

    const rawSlug = args.slug ?? slugifySeminarTitle(title);
    const slug = normalizeSeminarSlug(rawSlug);
    if (!slug) throw new Error("Invalid seminar slug");

    const existing = await ctx.db
      .query("seminars")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .first();
    if (existing) throw new Error("Seminar slug already exists");

    if (!isValidSeminarCapacity(args.capacity)) {
      throw new Error("Invalid seminar capacity");
    }
    if (!Number.isFinite(args.startAt) || args.startAt <= 0) {
      throw new Error("Invalid seminar start time");
    }
    if (
      args.endAt !== undefined &&
      (!Number.isFinite(args.endAt) || args.endAt <= args.startAt)
    ) {
      throw new Error("Seminar end time must be after start time");
    }

    const description = normalizeOptionalSeminarText(
      args.description,
      SEMINAR_DESCRIPTION_MAX_LENGTH
    );
    if (description === null) throw new Error("Invalid seminar description");
    const hostName = normalizeOptionalSeminarText(
      args.hostName,
      SEMINAR_HOST_NAME_MAX_LENGTH
    );
    if (hostName === null) throw new Error("Invalid host name");
    const timezone = normalizeOptionalSeminarText(
      args.timezone,
      SEMINAR_TIMEZONE_MAX_LENGTH
    );
    if (timezone === null) throw new Error("Invalid timezone");

    if (args.hostInstructorId) {
      const instructor = await ctx.db.get(args.hostInstructorId);
      if (!instructor || instructor.deletedAt !== undefined) {
        throw new Error("Host instructor not found");
      }
    }

    const now = Date.now();
    const id = await ctx.db.insert("seminars", {
      slug,
      title,
      ...(description !== undefined ? { description } : {}),
      ...(hostName !== undefined ? { hostName } : {}),
      ...(args.hostInstructorId !== undefined
        ? { hostInstructorId: args.hostInstructorId }
        : {}),
      startAt: args.startAt,
      ...(args.endAt !== undefined ? { endAt: args.endAt } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      capacity: args.capacity,
      status: args.status ?? "draft",
      createdBy: user.subject,
      createdAt: now,
    });
    return await ctx.db.get(id);
  },
});

/** Public safe seminar projection; only published seminars are returned when enabled. */
export const getPublicSeminarBySlug = query({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    if (!seminarMvpEnabled()) return null;
    const slug = normalizeSeminarSlug(args.slug);
    if (!slug) return null;
    const seminar = await ctx.db
      .query("seminars")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .first();
    if (!seminar || seminar.status !== "published") return null;
    const registeredCount = await countRegistered(ctx, seminar._id);
    return {
      slug: seminar.slug,
      title: seminar.title,
      description: seminar.description ?? null,
      hostName: seminar.hostName ?? null,
      startAt: seminar.startAt,
      endAt: seminar.endAt ?? null,
      timezone: seminar.timezone ?? null,
      capacity: seminar.capacity,
      registeredCount,
      remainingCapacity: Math.max(0, seminar.capacity - registeredCount),
    };
  },
});

/**
 * Public signup with atomic capacity check and non-enumerating responses.
 * Duplicate and first-time registrations both return the same generic result;
 * callers cannot discover whether an email is registered. No roster data,
 * email, or registration id is returned. Caller is the feature-flagged Next
 * route; Convex serializes mutations so count+insert is atomic.
 */
export const registerForSeminar = mutation({
  args: {
    slug: v.string(),
    name: v.string(),
    email: v.string(),
  },
  handler: async (ctx, args) => {
    if (!seminarMvpEnabled()) return { result: "not_found" as const };
    const slug = normalizeSeminarSlug(args.slug);
    if (!slug) return { result: "invalid" as const, field: "slug" as const };
    const name = normalizeSeminarName(args.name);
    if (!name) return { result: "invalid" as const, field: "name" as const };
    const email = normalizeSeminarEmail(args.email);
    if (!email) return { result: "invalid" as const, field: "email" as const };

    const seminar = await ctx.db
      .query("seminars")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .first();
    if (!seminar) return { result: "not_found" as const };
    if (seminar.status !== "published") return { result: "not_open" as const };
    if (Date.now() >= seminar.startAt) return { result: "closed" as const };

    const registeredCount = await countRegistered(ctx, seminar._id);
    if (registeredCount >= seminar.capacity) {
      return { result: "full" as const };
    }

    const existing = await ctx.db
      .query("seminarRegistrations")
      .withIndex("by_seminar_email", (q) =>
        q.eq("seminarId", seminar._id).eq("email", email)
      )
      .first();
    if (existing) {
      if (existing.status !== "registered") {
        await ctx.db.patch(existing._id, {
          name,
          status: "registered",
          createdAt: Date.now(),
        });
      }
    } else {
      await ctx.db.insert("seminarRegistrations", {
        seminarId: seminar._id,
        name,
        email,
        status: "registered",
        createdAt: Date.now(),
      });
    }
    return { result: "registered" as const };
  },
});
