/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

async function seedInstructor(
  ctx: any,
  opts: {
    slug: string;
    name?: string;
    isListed?: boolean;
    deletedAt?: number;
    legacyInstructorRef?: string;
  }
): Promise<string> {
  return await ctx.db.insert("instructors", {
    slug: opts.slug,
    name: opts.name ?? "Test Instructor",
    isActive: true,
    ...(opts.isListed !== undefined ? { isListed: opts.isListed } : {}),
    ...(opts.deletedAt !== undefined ? { deletedAt: opts.deletedAt } : {}),
    ...(opts.legacyInstructorRef
      ? { legacyInstructorRef: opts.legacyInstructorRef }
      : {}),
    updatedAt: Date.now(),
  });
}

test("getPublicTestimonialsByInstructorSlug matches Convex ids and legacy slugs", async () => {
  const t = convexTest(schema, modules);

  await t.run(async (ctx) => {
    const instructorId = await seedInstructor(ctx, {
      slug: "jane-artist",
      name: "Jane Artist",
    });
    await seedInstructor(ctx, { slug: "someone-else", name: "Someone Else" });

    // Newer rows store the Convex `_id`.
    await ctx.db.insert("instructorTestimonials", {
      instructorId,
      name: "Current Student",
      text: "Stored by Convex id",
      createdAt: 2,
    });
    // Older rows store the slug.
    await ctx.db.insert("instructorTestimonials", {
      instructorId: "jane-artist",
      name: "Legacy Student",
      text: "Stored by legacy slug",
      createdAt: 1,
    });
    // Another instructor's testimonial must not leak.
    await ctx.db.insert("instructorTestimonials", {
      instructorId: "someone-else",
      name: "Other Student",
      text: "Should not appear",
      createdAt: 3,
    });
  });

  const testimonials = await t.query(
    api.instructors.getPublicTestimonialsByInstructorSlug,
    { slug: "jane-artist" }
  );

  expect(testimonials.map((row) => row.name)).toEqual([
    "Legacy Student",
    "Current Student",
  ]);
  expect(testimonials.map((row) => row.text)).toEqual([
    "Stored by legacy slug",
    "Stored by Convex id",
  ]);
});

test("getPublicStudentResultsByInstructorSlug matches ids, slugs, and legacy refs", async () => {
  const t = convexTest(schema, modules);

  await t.run(async (ctx) => {
    const instructorId = await seedInstructor(ctx, {
      slug: "jane-artist",
      name: "Jane Artist",
      legacyInstructorRef: "legacy-jane",
    });

    await ctx.db.insert("studentResults", {
      instructorId,
      imageUrl: "https://example.com/result-by-id.jpg",
      createdAt: 1,
    });
    await ctx.db.insert("studentResults", {
      instructorId: "jane-artist",
      imageUrl: "https://example.com/result-by-slug.jpg",
      createdAt: 2,
    });
    await ctx.db.insert("studentResults", {
      instructorId: "legacy-jane",
      imageUrl: "https://example.com/result-by-legacy-ref.jpg",
      createdAt: 3,
    });
    await ctx.db.insert("studentResults", {
      instructorId: "someone-else",
      imageUrl: "https://example.com/other.jpg",
      createdAt: 4,
    });
  });

  const results = await t.query(
    api.instructors.getPublicStudentResultsByInstructorSlug,
    { slug: "jane-artist" }
  );

  expect(results.map((row) => row.imageUrl)).toEqual([
    "https://example.com/result-by-id.jpg",
    "https://example.com/result-by-slug.jpg",
    "https://example.com/result-by-legacy-ref.jpg",
  ]);
});

test("getPublicTestimonials includes testimonials stored by legacy slug and excludes hidden instructors", async () => {
  const t = convexTest(schema, modules);

  await t.run(async (ctx) => {
    const listedId = await seedInstructor(ctx, {
      slug: "jane-artist",
      name: "Jane Artist",
    });
    const unlistedId = await seedInstructor(ctx, {
      slug: "hidden-artist",
      name: "Hidden Artist",
      isListed: false,
    });

    await ctx.db.insert("instructorTestimonials", {
      instructorId: listedId,
      name: "By Id",
      text: "Stored by id",
    });
    await ctx.db.insert("instructorTestimonials", {
      instructorId: "jane-artist",
      name: "By Slug",
      text: "Stored by slug",
    });
    await ctx.db.insert("instructorTestimonials", {
      instructorId: unlistedId,
      name: "Hidden",
      text: "Should not appear",
    });
  });

  const testimonials = await t.query(api.instructors.getPublicTestimonials, {});
  const names = testimonials.map((row) => row.author).sort();

  expect(names).toEqual(["By Id", "By Slug"]);
  expect(
    testimonials.every((row) => row.instructorName === "Jane Artist")
  ).toBe(true);
  expect(
    testimonials.every((row) => row.instructorSlug === "jane-artist")
  ).toBe(true);
});

test("public profile queries hide unlisted and soft-deleted instructors", async () => {
  const t = convexTest(schema, modules);

  await t.run(async (ctx) => {
    const unlistedId = await seedInstructor(ctx, {
      slug: "unlisted-artist",
      isListed: false,
    });
    const deletedId = await seedInstructor(ctx, {
      slug: "deleted-artist",
      deletedAt: Date.now(),
    });

    for (const instructorId of [unlistedId, deletedId]) {
      await ctx.db.insert("instructorTestimonials", {
        instructorId,
        name: "Hidden Student",
        text: "Should not be public",
      });
      await ctx.db.insert("studentResults", {
        instructorId,
        imageUrl: "https://example.com/hidden.jpg",
      });
    }
  });

  for (const slug of ["unlisted-artist", "deleted-artist"]) {
    await expect(
      t.query(api.instructors.getPublicTestimonialsByInstructorSlug, { slug })
    ).resolves.toEqual([]);
    await expect(
      t.query(api.instructors.getPublicStudentResultsByInstructorSlug, { slug })
    ).resolves.toEqual([]);
  }
});

test("getPublicTestimonials is deterministic, unauthenticated-safe, and omits undefined role", async () => {
  const t = convexTest(schema, modules);

  await t.run(async (ctx) => {
    const listedId = await seedInstructor(ctx, {
      slug: "deterministic-artist",
      name: "Deterministic Artist",
    });
    const hiddenId = await seedInstructor(ctx, {
      slug: "hidden-testimonial-artist",
      name: "Hidden",
      isListed: false,
    });

    await ctx.db.insert("instructorTestimonials", {
      instructorId: listedId,
      name: "With Role",
      text: "First testimonial",
      role: "Illustrator",
    });
    await ctx.db.insert("instructorTestimonials", {
      instructorId: listedId,
      name: "Without Role",
      text: "Second testimonial",
    });
    await ctx.db.insert("instructorTestimonials", {
      instructorId: hiddenId,
      name: "Hidden Author",
      text: "Must not leak",
    });
  });

  // No identity: this is the anonymous public landing-page path.
  const first = await t.query(api.instructors.getPublicTestimonials, {});
  const second = await t.query(api.instructors.getPublicTestimonials, {});

  expect(first).toEqual(second);
  expect(first).toHaveLength(2);
  expect(first.every((row) => row.instructorSlug === "deterministic-artist")).toBe(true);

  const withRole = first.find((row) => row.author === "With Role");
  const withoutRole = first.find((row) => row.author === "Without Role");
  expect(withRole?.role).toBe("Illustrator");
  expect(withoutRole).toBeDefined();
  expect("role" in (withoutRole as Record<string, unknown>)).toBe(false);

  const limited = await t.query(api.instructors.getPublicTestimonials, { limit: 1 });
  expect(limited).toHaveLength(1);
  expect(limited[0]).toEqual(first[0]);
});

test("getPublicTestimonials clamps limit bounds", async () => {
  const t = convexTest(schema, modules);

  await t.run(async (ctx) => {
    const instructorId = await seedInstructor(ctx, {
      slug: "bounds-artist",
      name: "Bounds Artist",
    });
    for (let i = 0; i < 105; i++) {
      await ctx.db.insert("instructorTestimonials", {
        instructorId,
        name: `Author ${i}`,
        text: `Testimonial ${i}`,
      });
    }
  });

  const zero = await t.query(api.instructors.getPublicTestimonials, { limit: 0 });
  expect(zero).toHaveLength(0);

  const negative = await t.query(api.instructors.getPublicTestimonials, { limit: -5 });
  expect(negative).toHaveLength(0);

  const fractional = await t.query(api.instructors.getPublicTestimonials, { limit: 2.9 });
  expect(fractional).toHaveLength(2);

  const capped = await t.query(api.instructors.getPublicTestimonials, { limit: 500 });
  expect(capped).toHaveLength(100);

  const byDefault = await t.query(api.instructors.getPublicTestimonials, {});
  expect(byDefault).toHaveLength(50);

  for (const nonFinite of [NaN, Infinity, -Infinity]) {
    const fallback = await t.query(api.instructors.getPublicTestimonials, {
      limit: nonFinite,
    });
    expect(fallback).toHaveLength(50);
  }
});
