/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import {
  RATE_LIMIT_PILOT_ENABLED_FLAG,
  isRateLimitPilotEnabled,
  sha256Hex,
} from "./rateLimits";

const modules = import.meta.glob("./**/*.ts");

type RateLimitRow = {
  _id: string;
  name: string;
  key?: string;
  shard: number;
  value: number;
  ts: number;
};

type ComponentTestApi = {
  runInComponent<T>(
    componentPath: string,
    handler: (ctx: {
      db: {
        query: (table: string) => {
          collect: () => Promise<RateLimitRow[]>;
        };
        insert: (table: string, doc: Omit<RateLimitRow, "_id">) => Promise<string>;
        patch: (
          table: string,
          id: string,
          fields: Partial<RateLimitRow>,
        ) => Promise<void>;
      };
    }) => Promise<T>,
  ): Promise<T>;
};

type RateLimitErrorData = {
  code: "RATE_LIMITED";
  limit: string;
  retryAfter: number;
};

type BookingArgs = {
  instructorId: Id<"instructors">;
  startUtc: number;
  endUtc: number;
  timezone: string;
  studentEmail: string;
  studentName: string;
  idempotencyKey: string;
};

type OrderArgs = {
  userId: string;
  provider: "stripe";
  totalAmount: string;
  rateLimitBuyerKey: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isComponentTestApi(value: unknown): value is ComponentTestApi {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "runInComponent") === "function"
  );
}

function getComponentTestApi(
  t: ReturnType<typeof convexTest>,
): ComponentTestApi {
  if (!isComponentTestApi(t)) {
    throw new Error("convex-test instance does not expose runInComponent");
  }
  return t;
}

function isRateLimitErrorData(value: unknown): value is RateLimitErrorData {
  if (!isRecord(value)) return false;
  return (
    value.code === "RATE_LIMITED" &&
    typeof value.limit === "string" &&
    typeof value.retryAfter === "number" &&
    Number.isFinite(value.retryAfter)
  );
}

function makeTest(): ReturnType<typeof convexTest> {
  const t = convexTest(schema, modules);
  rateLimiterTest.register(t);
  return t;
}

async function readRateLimitRows(
  t: ReturnType<typeof convexTest>,
): Promise<RateLimitRow[]> {
  return await getComponentTestApi(t).runInComponent(
    "rateLimiter",
    async (ctx) => await ctx.db.query("rateLimits").collect(),
  );
}

async function insertRateLimitRow(
  t: ReturnType<typeof convexTest>,
  row: Omit<RateLimitRow, "_id">,
): Promise<void> {
  await getComponentTestApi(t).runInComponent(
    "rateLimiter",
    async (ctx) => await ctx.db.insert("rateLimits", row),
  );
}

async function pinFixedWindowStart(
  t: ReturnType<typeof convexTest>,
  name: string,
  key: string,
  ts: number,
): Promise<void> {
  await getComponentTestApi(t).runInComponent(
    "rateLimiter",
    async (ctx) => {
      const rows = await ctx.db.query("rateLimits").collect();
      const row = rows.find((entry) => entry.name === name && entry.key === key);
      if (!row) throw new Error(`Missing rate-limit row for ${name}`);
      await ctx.db.patch("rateLimits", row._id, { ts });
    },
  );
}

async function seedInstructor(
  t: ReturnType<typeof convexTest>,
): Promise<Id<"instructors">> {
  return await t.run(async (ctx) => {
    return await ctx.db.insert("instructors", {
      userId: "user-synthetic-instructor",
      name: "Synthetic Instructor",
      email: "instructor-synthetic@example.test",
      isActive: false,
      isListed: false,
    });
  });
}

async function expectRateLimitError(
  promise: Promise<unknown>,
): Promise<RateLimitErrorData> {
  try {
    await promise;
  } catch (error) {
    const data = isRecord(error) ? error.data : null;
    if (!isRateLimitErrorData(data)) {
      throw new Error("Expected a structured RATE_LIMITED error");
    }
    expect(data.retryAfter).toBeGreaterThanOrEqual(1);
    return data;
  }
  throw new Error("Expected a structured RATE_LIMITED error");
}

function bookingArgs(
  instructorId: Id<"instructors">,
  idempotencyKey: string,
): BookingArgs {
  return {
    instructorId,
    startUtc: 1_800_000_000_000,
    endUtc: 1_800_003_600_000,
    timezone: "UTC",
    studentEmail: "student-synthetic@example.test",
    studentName: "Synthetic Student",
    idempotencyKey,
  };
}

async function bookingCount(
  t: ReturnType<typeof convexTest>,
): Promise<number> {
  return await t.run(async (ctx) =>
    (await ctx.db.query("bookings").collect()).length,
  );
}

async function orderCount(t: ReturnType<typeof convexTest>): Promise<number> {
  return await t.run(async (ctx) =>
    (await ctx.db.query("orders").collect()).length,
  );
}

async function contactCount(
  t: ReturnType<typeof convexTest>,
): Promise<number> {
  return await t.run(async (ctx) =>
    (await ctx.db.query("contacts").collect()).length,
  );
}

const originalPilotFlag = process.env[RATE_LIMIT_PILOT_ENABLED_FLAG];

beforeEach(() => {
  process.env[RATE_LIMIT_PILOT_ENABLED_FLAG] = "true";
});

afterEach(() => {
  if (originalPilotFlag === undefined) {
    delete process.env[RATE_LIMIT_PILOT_ENABLED_FLAG];
  } else {
    process.env[RATE_LIMIT_PILOT_ENABLED_FLAG] = originalPilotFlag;
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("rate-limit pilot deployment gate", () => {
  test("defaults off unless RATE_LIMIT_PILOT_ENABLED is exact true", () => {
    delete process.env[RATE_LIMIT_PILOT_ENABLED_FLAG];
    expect(isRateLimitPilotEnabled()).toBe(false);
    for (const value of ["false", "TRUE", "1", "yes", " true "]) {
      process.env[RATE_LIMIT_PILOT_ENABLED_FLAG] = value;
      expect(isRateLimitPilotEnabled()).toBe(false);
    }
    process.env[RATE_LIMIT_PILOT_ENABLED_FLAG] = "true";
    expect(isRateLimitPilotEnabled()).toBe(true);
  });

  test("disabled pilot leaves booking, checkout, and contact writes unthrottled with no limiter rows", async () => {
    delete process.env[RATE_LIMIT_PILOT_ENABLED_FLAG];
    const t = makeTest();
    const instructorId = await seedInstructor(t);
    const bookingClient = t.withIdentity({ subject: "user-synthetic-pilot-off" });
    for (let i = 0; i < 6; i += 1) {
      const result = await bookingClient.mutation(
        api.bookings.createPending,
        bookingArgs(instructorId, `ik_pilot_off_${i}`),
      );
      expect(result.conflict).toBe(false);
    }
    expect(await bookingCount(t)).toBe(6);

    for (let i = 0; i < 4; i += 1) {
      const result = await t.mutation(internal.orders.createOrderInternal, {
        userId: "guest",
        provider: "stripe",
        totalAmount: "10.00",
        rateLimitBuyerKey: `checkout:guest:${await sha256Hex(
          `pilot-off-guest-${i}@example.test`,
        )}`,
      });
      expect(result).toBeDefined();
    }
    expect(await orderCount(t)).toBe(4);

    for (let i = 0; i < 4; i += 1) {
      const result = await t.mutation(api.contacts.addContact, {
        email: "pilot-off-contact@example.test",
      });
      expect(result.success).toBe(true);
    }
    expect(await contactCount(t)).toBe(1);
    expect(await readRateLimitRows(t)).toEqual([]);
  });
});

describe("booking createPending rate limits", () => {
  test("allows 5/min per user, caps the 6th, isolates users, and stores only hashed keys", async () => {
    const t = makeTest();
    const instructorId = await seedInstructor(t);
    const userA = "user-synthetic-booking-a";
    const userB = "user-synthetic-booking-b";
    const clientA = t.withIdentity({ subject: userA });

    for (let i = 0; i < 5; i += 1) {
      const result = await clientA.mutation(api.bookings.createPending, bookingArgs(instructorId, `ik_a_${i}`));
      expect(result.conflict).toBe(false);
    }
    expect(await bookingCount(t)).toBe(5);

    const denied = await expectRateLimitError(
      clientA.mutation(api.bookings.createPending, bookingArgs(instructorId, "ik_a_5")),
    );
    expect(denied.limit).toBe("bookingCreateShort");
    expect(await bookingCount(t)).toBe(5);

    // Distinct user has an isolated bucket.
    const resultB = await t
      .withIdentity({ subject: userB })
      .mutation(api.bookings.createPending, bookingArgs(instructorId, "ik_b_0"));
    expect(resultB.conflict).toBe(false);

    const rows = await readRateLimitRows(t);
    const expectedA = `booking:${await sha256Hex(userA)}`;
    expect(rows.some((r) => r.name === "bookingCreateShort" && r.key === expectedA)).toBe(true);
    expect(rows.some((r) => r.name === "bookingCreateLong" && r.key === expectedA)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(userA);
  });

  test("same-idempotencyKey replay does not consume the limit or fail after exhaustion", async () => {
    const t = makeTest();
    const instructorId = await seedInstructor(t);
    const client = t.withIdentity({ subject: "user-synthetic-booking-replay" });
    const first = bookingArgs(instructorId, "ik_replay_0");
    const initial = await client.mutation(api.bookings.createPending, first);
    expect(initial.conflict).toBe(false);
    for (let i = 1; i < 5; i += 1) {
      await client.mutation(api.bookings.createPending, bookingArgs(instructorId, `ik_replay_${i}`));
    }

    const replay = await client.mutation(api.bookings.createPending, first);
    expect(replay).toEqual({ conflict: true, bookingId: initial.bookingId });
    await expectRateLimitError(
      client.mutation(api.bookings.createPending, bookingArgs(instructorId, "ik_replay_5")),
    );
    expect(await bookingCount(t)).toBe(5);
  });

  test("enforces the 20/hour long window after short-window tokens refill", async () => {
    vi.useFakeTimers();
    const base = Date.UTC(2026, 11, 28, 0, 0, 0);
    vi.setSystemTime(base);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const t = makeTest();
    const instructorId = await seedInstructor(t);
    const client = t.withIdentity({ subject: "user-synthetic-booking-long" });

    const longKey = `booking:${await sha256Hex("user-synthetic-booking-long")}`;
    for (let batch = 0; batch < 4; batch += 1) {
      vi.setSystemTime(base + batch * 61_000);
      for (let i = 0; i < 5; i += 1) {
        const result = await client.mutation(
          api.bookings.createPending,
          bookingArgs(instructorId, `ik_long_${batch}_${i}`),
        );
        expect(result.conflict).toBe(false);
      }
      if (batch === 0) {
        await pinFixedWindowStart(t, "bookingCreateLong", longKey, base);
      }
    }
    vi.setSystemTime(base + 244_000);
    const denied = await expectRateLimitError(
      client.mutation(api.bookings.createPending, bookingArgs(instructorId, "ik_long_20")),
    );
    expect(denied.limit).toBe("bookingCreateLong");
    expect(await bookingCount(t)).toBe(20);
  });
});

describe("checkout /orders/create rate limits", () => {
  const guestEmail = "guest-synthetic@example.test";

  test("allows 3/min for a guest key, caps the 4th, and stores hashed keys only", async () => {
    const t = makeTest();
    const guestKey = `checkout:guest:${await sha256Hex(guestEmail)}`;
    const args: OrderArgs = {
      userId: "guest",
      provider: "stripe",
      totalAmount: "10.00",
      rateLimitBuyerKey: guestKey,
    };
    for (let i = 0; i < 3; i += 1) {
      await t.mutation(internal.orders.createOrderInternal, args);
    }
    const denied = await expectRateLimitError(
      t.mutation(internal.orders.createOrderInternal, args),
    );
    expect(denied.limit).toBe("checkoutCreateShort");
    expect(await orderCount(t)).toBe(3);

    const rows = await readRateLimitRows(t);
    expect(rows.some((r) => r.name === "checkoutCreateShort" && r.key === guestKey)).toBe(true);
    expect(rows.some((r) => r.name === "checkoutCreateLong" && r.key === guestKey)).toBe(true);
    const globalKey = `global:${await sha256Hex("checkoutGuestGlobal")}`;
    expect(rows.some((r) => r.name === "checkoutGuestGlobal" && r.key === globalKey)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(guestEmail);
    expect(JSON.stringify(rows)).not.toContain("checkout:guest:guest");

    // Different guest keys are isolated.
    const otherKey = `checkout:guest:${await sha256Hex("other-guest-synthetic@example.test")}`;
    await t.mutation(internal.orders.createOrderInternal, {
      ...args,
      rateLimitBuyerKey: otherKey,
    });
    expect(await orderCount(t)).toBe(4);
  });

  test("unthrottled internal/test callers missing a buyer key still create orders", async () => {
    const t = makeTest();
    for (let i = 0; i < 12; i += 1) {
      await t.mutation(internal.orders.createOrderInternal, {
        userId: `user-missing-key-${i}`,
        provider: "stripe",
        totalAmount: "10.00",
      });
    }
    expect(await orderCount(t)).toBe(12);
    expect(await readRateLimitRows(t)).toEqual([]);
  });

  test("enforces 10/hour long window, 300/hour guest singleton, and unthrottled user keys", async () => {
    vi.useFakeTimers();
    const base = Date.UTC(2026, 11, 28, 1, 0, 0);
    vi.setSystemTime(base);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const t = makeTest();
    const guestKey = `checkout:guest:${await sha256Hex(guestEmail)}`;
    const args: OrderArgs = {
      userId: "guest",
      provider: "stripe",
      totalAmount: "10.00",
      rateLimitBuyerKey: guestKey,
    };

    for (let batch = 0; batch < 3; batch += 1) {
      vi.setSystemTime(base + batch * 61_000);
      for (let i = 0; i < 3; i += 1) {
        await t.mutation(internal.orders.createOrderInternal, args);
      }
      if (batch === 0) {
        await pinFixedWindowStart(t, "checkoutCreateLong", guestKey, base);
      }
    }
    vi.setSystemTime(base + 183_000);
    await t.mutation(internal.orders.createOrderInternal, args);
    const denied = await expectRateLimitError(
      t.mutation(internal.orders.createOrderInternal, args),
    );
    expect(denied.limit).toBe("checkoutCreateLong");
    expect(await orderCount(t)).toBe(10);

    // Exhaust the guest-global singleton; a guest is rejected but a user key is not.
    const globalT = makeTest();
    const globalKey = `global:${await sha256Hex("checkoutGuestGlobal")}`;
    await insertRateLimitRow(globalT, {
      name: "checkoutGuestGlobal",
      key: globalKey,
      shard: 0,
      value: -1,
      ts: Date.now(),
    });
    const globalDenied = await expectRateLimitError(
      globalT.mutation(internal.orders.createOrderInternal, {
        ...args,
        rateLimitBuyerKey: `checkout:guest:${await sha256Hex("blocked-guest@example.test")}`,
      }),
    );
    expect(globalDenied.limit).toBe("checkoutGuestGlobal");
    const userKey = `checkout:user:${await sha256Hex("user-synthetic-checkout")}`;
    await globalT.mutation(internal.orders.createOrderInternal, {
      ...args,
      userId: "user-synthetic-checkout",
      rateLimitBuyerKey: userKey,
    });
    expect(await orderCount(globalT)).toBe(1);
  });

  test("POST /orders/create returns HTTP 429 with numeric Retry-After on limit hit", async () => {
    const previousKey = process.env.CONVEX_HTTP_KEY;
    process.env.CONVEX_HTTP_KEY = "test-rate-limit-http-key";
    try {
      const t = makeTest();
      const buyerKey = `checkout:guest:${await sha256Hex("http-guest-synthetic@example.test")}`;
      const headers = {
        "Content-Type": "application/json",
        Authorization: "Bearer test-rate-limit-http-key",
      };
      const body = JSON.stringify({
        userId: "guest",
        provider: "stripe",
        totalAmount: "10.00",
        rateLimitBuyerKey: buyerKey,
      });
      for (let i = 0; i < 3; i += 1) {
        const response = await t.fetch("/orders/create", {
          method: "POST",
          headers,
          body,
        });
        expect(response.status).toBe(200);
      }
      const limited = await t.fetch("/orders/create", {
        method: "POST",
        headers,
        body,
      });
      expect(limited.status).toBe(429);
      const retryAfter = limited.headers.get("retry-after");
      expect(retryAfter).toMatch(/^\d+$/);
      expect(Number(retryAfter)).toBeGreaterThan(0);
      const json: unknown = await limited.json();
      expect(isRecord(json)).toBe(true);
      if (!isRecord(json)) throw new Error("Expected JSON object");
      expect(json.code).toBe("RATE_LIMITED");
      expect(typeof json.retryAfter).toBe("number");
      expect(await orderCount(t)).toBe(3);
    } finally {
      if (previousKey === undefined) {
        delete process.env.CONVEX_HTTP_KEY;
      } else {
        process.env.CONVEX_HTTP_KEY = previousKey;
      }
    }
  });
});

describe("contact addContact rate limits", () => {
  const email = "  Lead-Synthetic@Example.Test  ";
  const normalizedEmail = "lead-synthetic@example.test";

  test("limits before lookup, caps 3/min, isolates emails, and stores hashed keys only", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const t = makeTest();
    const first = await t.mutation(api.contacts.addContact, { email });
    expect(first.created).toBe(true);
    expect(first.success).toBe(true);
    const second = await t.mutation(api.contacts.addContact, { email });
    expect(second.created).toBe(false);
    const third = await t.mutation(api.contacts.addContact, { email });
    expect(third.created).toBe(false);

    // Fourth attempt is rejected before the existing-row lookup returns data.
    const denied = await expectRateLimitError(
      t.mutation(api.contacts.addContact, { email }),
    );
    expect(denied.limit).toBe("contactAddShort");
    expect(await contactCount(t)).toBe(1);

    const other = await t.mutation(api.contacts.addContact, {
      email: "other-lead-synthetic@example.test",
    });
    expect(other.created).toBe(true);

    const rows = await readRateLimitRows(t);
    const emailKey = `contact:${await sha256Hex(normalizedEmail)}`;
    expect(rows.some((r) => r.name === "contactAddShort" && r.key === emailKey)).toBe(true);
    expect(rows.some((r) => r.name === "contactAddLong" && r.key === emailKey)).toBe(true);
    const globalKey = `global:${await sha256Hex("contactGlobal")}`;
    expect(rows.some((r) => r.name === "contactGlobal" && r.key === globalKey)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(email);
    expect(JSON.stringify(rows)).not.toContain(normalizedEmail);

    const telemetry = JSON.stringify(infoSpy.mock.calls);
    expect(telemetry).toContain("contactAddShort");
    expect(telemetry).not.toContain(normalizedEmail);
    expect(telemetry).not.toContain(emailKey);
  });

  test("enforces 10/hour long window and 200/hour global singleton", async () => {
    vi.useFakeTimers();
    const base = Date.UTC(2026, 11, 28, 2, 0, 0);
    vi.setSystemTime(base);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const t = makeTest();
    const email = "contact-long@example.test";
    const longKey = `contact:${await sha256Hex(email)}`;

    // Same email: the first call inserts, the rest exercise the per-email
    // long window (existing-row returns still consume the limiter).
    for (let batch = 0; batch < 3; batch += 1) {
      vi.setSystemTime(base + batch * 61_000);
      for (let i = 0; i < 3; i += 1) {
        await t.mutation(api.contacts.addContact, { email });
      }
      if (batch === 0) {
        await pinFixedWindowStart(t, "contactAddLong", longKey, base);
      }
    }
    vi.setSystemTime(base + 183_000);
    await t.mutation(api.contacts.addContact, { email });
    const denied = await expectRateLimitError(
      t.mutation(api.contacts.addContact, { email }),
    );
    expect(denied.limit).toBe("contactAddLong");
    expect(await contactCount(t)).toBe(1);

    const globalT = makeTest();
    const globalKey = `global:${await sha256Hex("contactGlobal")}`;
    await insertRateLimitRow(globalT, {
      name: "contactGlobal",
      key: globalKey,
      shard: 0,
      value: -1,
      ts: Date.now(),
    });
    const globalDenied = await expectRateLimitError(
      globalT.mutation(api.contacts.addContact, {
        email: "blocked-contact@example.test",
      }),
    );
    expect(globalDenied.limit).toBe("contactGlobal");
    expect(await contactCount(globalT)).toBe(0);
  });
});

describe("fail-closed behavior on limiter/component failure", () => {
  test("all three paths roll back and throw structured RATE_LIMITED when the component errors", async () => {
    // Deliberately do not register the rateLimiter component: each limit call
    // errors, and the surrounding mutation must roll back and fail closed.
    const t = convexTest(schema, modules);
    const instructorId = await seedInstructor(t);
    const booking = await expectRateLimitError(
      t
        .withIdentity({ subject: "user-synthetic-fail-closed" })
        .mutation(api.bookings.createPending, bookingArgs(instructorId, "ik_fail_closed")),
    );
    expect(booking.retryAfter).toBe(60);
    expect(await bookingCount(t)).toBe(0);

    const contact = await expectRateLimitError(
      t.mutation(api.contacts.addContact, {
        email: "fail-closed-synthetic@example.test",
      }),
    );
    expect(contact.retryAfter).toBe(60);
    expect(await contactCount(t)).toBe(0);

    const checkout = await expectRateLimitError(
      t.mutation(internal.orders.createOrderInternal, {
        userId: "guest",
        provider: "stripe",
        totalAmount: "10.00",
        rateLimitBuyerKey: `checkout:guest:${await sha256Hex("fail-closed-guest@example.test")}`,
      }),
    );
    expect(checkout.retryAfter).toBe(60);
    expect(await orderCount(t)).toBe(0);
  });
});
