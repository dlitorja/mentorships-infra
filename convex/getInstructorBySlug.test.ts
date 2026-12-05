/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

async function seedInstructor(
  ctx: any,
  opts: {
    slug?: string;
    name?: string;
    profileImageUrl?: string;
    portfolioImages?: string[];
    isListed?: boolean;
    oneOnOneInventory?: number;
    groupInventory?: number;
  } = {}
): Promise<string> {
  const slug = opts.slug ?? "nino-vecia";
  return await ctx.db.insert("instructors", {
    slug,
    name: opts.name ?? "Nino Vecia",
    isActive: true,
    isListed: opts.isListed ?? true,
    profileImageUrl: opts.profileImageUrl,
    portfolioImages: opts.portfolioImages,
    oneOnOneInventory: opts.oneOnOneInventory ?? 4,
    groupInventory: opts.groupInventory ?? 0,
    updatedAt: Date.now(),
  });
}

test("getInstructorBySlug returns 5 portfolio URLs in the same order as stored", async () => {
  const t = convexTest(schema, modules);
  const urls = [
    "https://example.com/portfolio-1.png",
    "https://example.com/portfolio-2.png",
    "https://example.com/portfolio-3.png",
    "https://example.com/portfolio-4.png",
    "https://example.com/portfolio-5.png",
  ];
  await t.run(async (ctx) => {
    await seedInstructor(ctx, {
      slug: "portfolio-order",
      portfolioImages: urls,
      profileImageUrl: "https://example.com/profile.png",
    });
  });

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "portfolio-order",
  });

  expect(result).not.toBeNull();
  expect(result?.portfolioImages).toEqual(urls);
  expect(result?.profileImageUrl).toBe("https://example.com/profile.png");
  expect(result?.slug).toBe("portfolio-order");
  expect(result?.instructorId).toBeDefined();
});

test("getInstructorBySlug returns portfolio images and profile image from the instructors row", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await seedInstructor(ctx, {
      slug: "no-profile-row",
      portfolioImages: ["https://example.com/a.png", "https://example.com/b.png"],
      profileImageUrl: "https://example.com/p.png",
    });
  });

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "no-profile-row",
  });

  expect(result).not.toBeNull();
  expect(result?.portfolioImages).toEqual([
    "https://example.com/a.png",
    "https://example.com/b.png",
  ]);
  expect(result?.profileImageUrl).toBe("https://example.com/p.png");
});

test("getInstructorBySlug returns null when isListed is false", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await seedInstructor(ctx, { slug: "hidden", isListed: false });
  });

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "hidden",
  });
  expect(result).toBeNull();
});

test("getInstructorBySlug returns null when no instructor exists", async () => {
  const t = convexTest(schema, modules);

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "ghost-no-row",
  });
  expect(result).toBeNull();
});

test("getInstructorBySlug surfaces inventory and kajabi fields from instructors", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await seedInstructor(ctx, {
      slug: "kajabi-instructor",
      oneOnOneInventory: 7,
      groupInventory: 2,
    });
    await ctx.db.patch(
      (await ctx.db
        .query("instructors")
        .withIndex("by_slug", (q: any) => q.eq("slug", "kajabi-instructor"))
        .first())._id,
      {
        useKajabiCheckout: true,
        kajabiCheckoutUrlOneOnOne: "https://kajabi.example/one-on-one",
        kajabiCheckoutUrlGroup: "https://kajabi.example/group",
      }
    );
  });

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "kajabi-instructor",
  });

  expect(result).not.toBeNull();
  expect(result?.oneOnOneInventory).toBe(7);
  expect(result?.groupInventory).toBe(2);
  expect(result?.useKajabiCheckout).toBe(true);
  expect(result?.kajabiCheckoutUrlOneOnOne).toBe("https://kajabi.example/one-on-one");
  expect(result?.kajabiCheckoutUrlGroup).toBe("https://kajabi.example/group");
});

test("getInstructorBySlug does NOT expose operational metadata (PR 3 security regression guard)", async () => {
  // PR 3 security: the query is unauthenticated. The previous shape spread the
  // full instructor document after stripping googleRefreshToken, leaking
  // googleCalendarId, googleRefreshToken, timeZone, workingHours, scheduling
  // fields, discordVoiceChannelUrl, stripe* metadata, etc. The query must
  // use an explicit public allowlist and omit operational fields.
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    const id = await seedInstructor(ctx, { slug: "operational" });
    await ctx.db.patch(id, {
      googleRefreshToken: "secret-refresh-token",
      googleCalendarId: "ops-calendar-id",
      timeZone: "America/New_York",
      workingHours: { mon: { start: "09:00", end: "17:00" } },
      bufferMinutesBetweenSessions: 15,
      minBookingLeadMinutes: 60,
      maxBookingAdvanceDays: 30,
      blockedDateRanges: [{ start: "2026-01-01", end: "2026-01-07", label: "Holiday" }],
      discordVoiceChannelUrl: "https://discord.com/channels/secret",
      maxActiveStudents: 10,
    } as any);
  });

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "operational",
  });

  expect(result).not.toBeNull();
  const exposed = result as Record<string, unknown>;
  for (const forbidden of [
    "googleRefreshToken",
    "googleCalendarId",
    "timeZone",
    "workingHours",
    "bufferMinutesBetweenSessions",
    "minBookingLeadMinutes",
    "maxBookingAdvanceDays",
    "blockedDateRanges",
    "discordVoiceChannelUrl",
    "maxActiveStudents",
  ]) {
    expect(exposed[forbidden]).toBeUndefined();
  }
});

test("getInstructorBySlug does NOT surface stale storage IDs when arrays diverge in length", async () => {
  // Reproduces the nino-vecia bug: admin edit form's `removePortfolioImage`
  // drops a URL from `portfolioImages` but leaves the matching entry in
  // `portfolioImageStorageIds`. When the two arrays diverge in length, the
  // public profile page must NOT trust positional pairing — the orphan
  // storage ID would otherwise resolve to a fresh URL and surface a deleted
  // image. The defensive read path falls back to the canonical URLs.
  const t = convexTest(schema, modules);

  const orphanedStorageId = await t.run(async (ctx) => {
    return await ctx.storage.store(new Blob(["orphaned image bytes"]));
  });
  const keptStorageId = await t.run(async (ctx) => {
    return await ctx.storage.store(new Blob(["kept image bytes"]));
  });

  await t.run(async (ctx) => {
    await seedInstructor(ctx, { slug: "stale-storage-ids" });
    const id = await ctx.db
      .query("instructors")
      .withIndex("by_slug", (q: any) => q.eq("slug", "stale-storage-ids"))
      .first()
      .then((d: any) => d?._id);
    if (!id) throw new Error("seed failed");
    // Simulate the post-remove state: admin removed the image at index 0
    // from `portfolioImages`, leaving the matching storage ID behind.
    await ctx.db.patch(id, {
      portfolioImages: ["https://example.com/keep.jpg"],
      portfolioImageStorageIds: [orphanedStorageId, keptStorageId],
    } as any);
  });

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "stale-storage-ids",
  });

  expect(result).not.toBeNull();
  // Lengths diverge → ignore storage IDs, return canonical URLs only.
  expect(result?.portfolioImages).toEqual(["https://example.com/keep.jpg"]);
});

test("getInstructorBySlug pairs storage IDs with URLs by index when lengths match", async () => {
  // Happy path: when the two arrays have matching length and are
  // index-aligned, the read path pairs them and prefers fresh storage URLs.
  const t = convexTest(schema, modules);

  const firstStorageId = await t.run(async (ctx) => {
    return await ctx.storage.store(new Blob(["first image bytes"]));
  });
  const secondStorageId = await t.run(async (ctx) => {
    return await ctx.storage.store(new Blob(["second image bytes"]));
  });

  await t.run(async (ctx) => {
    await seedInstructor(ctx, { slug: "aligned-storage-ids" });
    const id = await ctx.db
      .query("instructors")
      .withIndex("by_slug", (q: any) => q.eq("slug", "aligned-storage-ids"))
      .first()
      .then((d: any) => d?._id);
    if (!id) throw new Error("seed failed");
    await ctx.db.patch(id, {
      portfolioImages: [
        "https://example.com/old-1.jpg",
        "https://example.com/old-2.jpg",
      ],
      portfolioImageStorageIds: [firstStorageId, secondStorageId],
    } as any);
  });

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "aligned-storage-ids",
  });

  expect(result).not.toBeNull();
  expect(result?.portfolioImages).toHaveLength(2);
  // Each entry resolves to its paired storage URL, not the placeholder.
  for (const url of result?.portfolioImages ?? []) {
    expect(url).toMatch(/^https?:\/\/.*convex\.cloud\/api\/storage\//);
    expect(url).not.toMatch(/^https:\/\/example\.com\//);
  }
});

test("getInstructorBySlug prefers the live row when a slug has a soft-deleted duplicate", async () => {
  const t = convexTest(schema, modules);

  await t.run(async (ctx) => {
    // Historical, soft-deleted row inserted first so `.first()` would have
    // returned it under the old implementation.
    await ctx.db.insert("instructors", {
      slug: "reused-slug",
      name: "Old Instructor",
      isActive: true,
      isListed: true,
      deletedAt: Date.now(),
      updatedAt: Date.now(),
    });
    await ctx.db.insert("instructors", {
      slug: "reused-slug",
      name: "Current Instructor",
      isActive: true,
      isListed: true,
      updatedAt: Date.now(),
    });
  });

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "reused-slug",
  });

  expect(result?.name).toBe("Current Instructor");
  expect(result?.deletedAt).toBeUndefined();
});

test("getInstructorBySlug returns null when the only row for the slug is soft-deleted", async () => {
  const t = convexTest(schema, modules);

  await t.run(async (ctx) => {
    await ctx.db.insert("instructors", {
      slug: "deleted-only",
      name: "Deleted Instructor",
      isActive: true,
      isListed: true,
      deletedAt: Date.now(),
      updatedAt: Date.now(),
    });
  });

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "deleted-only",
  });

  expect(result).toBeNull();
});
