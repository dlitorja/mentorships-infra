/// <reference types="vite/client" />
import { afterEach, beforeEach, expect, test } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const originalFlag = process.env.SEMINAR_MVP_ENABLED;

beforeEach(() => {
  process.env.SEMINAR_MVP_ENABLED = "true";
});
afterEach(() => {
  if (originalFlag === undefined) delete process.env.SEMINAR_MVP_ENABLED;
  else process.env.SEMINAR_MVP_ENABLED = originalFlag;
});

async function seedAdmin(t: ReturnType<typeof convexTest>): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "admin_seminar",
      clerkId: "admin_seminar",
      email: "admin-seminar@example.test",
      role: "admin",
    });
  });
}

async function seedSeminar(
  t: ReturnType<typeof convexTest>,
  args: { slug: string; startAt: number; capacity?: number; status?: "draft" | "published" }
) {
  return await t
    .withIdentity({ subject: "admin_seminar" })
    .mutation(api.seminars.createSeminar, {
      title: "Seminar",
      slug: args.slug,
      startAt: args.startAt,
      capacity: args.capacity ?? 100,
      status: args.status ?? "published",
    });
}

test("seminars require the feature flag and active admin", async () => {
  const t = convexTest({ schema, modules });
  await seedAdmin(t);
  const startAt = Date.now() + 60 * 60 * 1000;
  const created = await t
    .withIdentity({ subject: "admin_seminar" })
    .mutation(api.seminars.createSeminar, {
      title: "Neil Gray January Seminar",
      slug: "neil-gray-january",
      hostName: "Neil Gray",
      startAt,
      capacity: 150,
      status: "published",
    });
  expect(created?.slug).toBe("neil-gray-january");

  const listed = await t
    .withIdentity({ subject: "admin_seminar" })
    .query(api.seminars.listSeminars, { paginationOpts: { numItems: 20, cursor: null } });
  expect(listed.page).toHaveLength(1);
  expect(listed.page[0]).toMatchObject({
    slug: "neil-gray-january",
    capacity: 150,
    registeredCount: 0,
    remainingCapacity: 150,
  });

  await expect(
    t.withIdentity({ subject: "not_admin" }).mutation(api.seminars.createSeminar, {
      title: "Blocked",
      startAt,
      capacity: 100,
    })
  ).rejects.toThrow("Admin access required");

  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "revoked_admin",
      clerkId: "revoked_admin",
      email: "revoked-admin@example.test",
      role: "admin",
      authRevokedAt: 123,
    });
  });
  await expect(
    t.withIdentity({ subject: "revoked_admin" }).mutation(api.seminars.createSeminar, {
      title: "Blocked revoked",
      startAt,
      capacity: 100,
    })
  ).rejects.toThrow("Admin access required");
});

test("seminars public functions fail closed when flag is off", async () => {
  const t = convexTest({ schema, modules });
  await seedAdmin(t);
  await seedSeminar(t, { slug: "flag-off", startAt: Date.now() + 60_000 });
  delete process.env.SEMINAR_MVP_ENABLED;

  expect(await t.query(api.seminars.getPublicSeminarBySlug, { slug: "flag-off" })).toBeNull();
  expect(
    (await t.mutation(api.seminars.registerForSeminar, {
      slug: "flag-off",
      name: "Ada Example",
      email: "ada@example.test",
    })).result
  ).toBe("not_found");
  await expect(
    t.withIdentity({ subject: "admin_seminar" }).query(api.seminars.listSeminars, {
      paginationOpts: { numItems: 20, cursor: null },
    })
  ).rejects.toThrow("Seminar MVP is disabled");
});

test("seminars.registerForSeminar enforces capacity, non-enumerating duplicates, and public visibility", async () => {
  const t = convexTest({ schema, modules });
  await seedAdmin(t);
  const startAt = Date.now() + 60 * 60 * 1000;
  const doc = await seedSeminar(t, { slug: "small-seminar", startAt, capacity: 2 });
  expect(doc?._id).toBeTruthy();

  const pub = await t.query(api.seminars.getPublicSeminarBySlug, {
    slug: "small-seminar",
  });
  expect(pub).toMatchObject({ capacity: 2, registeredCount: 0, remainingCapacity: 2 });
  expect(JSON.stringify(pub)).not.toContain("@");

  const first = await t.mutation(api.seminars.registerForSeminar, {
    slug: "small-seminar",
    name: "Ada Example",
    email: "ADA@Example.test",
  });
  expect(first).toEqual({ result: "registered" });

  const duplicate = await t.mutation(api.seminars.registerForSeminar, {
    slug: "small-seminar",
    name: "Ada Again",
    email: "ada@example.test",
  });
  expect(duplicate).toEqual({ result: "registered" });

  const second = await t.mutation(api.seminars.registerForSeminar, {
    slug: "small-seminar",
    name: "Grace Example",
    email: "grace@example.test",
  });
  expect(second).toEqual({ result: "registered" });

  const full = await t.mutation(api.seminars.registerForSeminar, {
    slug: "small-seminar",
    name: "Linus Example",
    email: "linus@example.test",
  });
  expect(full.result).toBe("full");

  const rows = await t.run(async (ctx) => {
    const regs = await ctx.db.query("seminarRegistrations").collect();
    return regs.map((r) => ({ email: r.email, status: r.status }));
  });
  expect(rows).toEqual([
    { email: "ada@example.test", status: "registered" },
    { email: "grace@example.test", status: "registered" },
  ]);
});

test("seminars public projection hides drafts and closed/invalid signups return safe results", async () => {
  const t = convexTest({ schema, modules });
  await seedAdmin(t);
  const startAt = Date.now() + 60 * 60 * 1000;
  await t.withIdentity({ subject: "admin_seminar" }).mutation(api.seminars.createSeminar, {
    title: "Draft Seminar",
    slug: "draft-seminar",
    startAt,
    capacity: 100,
  });
  expect(
    await t.query(api.seminars.getPublicSeminarBySlug, { slug: "draft-seminar" })
  ).toBeNull();
  expect(
    (await t.mutation(api.seminars.registerForSeminar, {
      slug: "draft-seminar",
      name: "Ada Example",
      email: "ada@example.test",
    })).result
  ).toBe("not_open");

  await t.withIdentity({ subject: "admin_seminar" }).mutation(api.seminars.createSeminar, {
    title: "Closed Seminar",
    slug: "closed-seminar",
    startAt: Date.now() - 1000,
    capacity: 100,
    status: "published",
  });
  expect(
    (await t.mutation(api.seminars.registerForSeminar, {
      slug: "closed-seminar",
      name: "Ada Example",
      email: "ada@example.test",
    })).result
  ).toBe("closed");

  expect(
    (await t.mutation(api.seminars.registerForSeminar, {
      slug: "missing",
      name: "Ada Example",
      email: "ada@example.test",
    })).result
  ).toBe("not_found");
  expect(
    (await t.mutation(api.seminars.registerForSeminar, {
      slug: "closed-seminar",
      name: "Ada Example",
      email: "not-an-email",
    })).result
  ).toBe("invalid");
});
