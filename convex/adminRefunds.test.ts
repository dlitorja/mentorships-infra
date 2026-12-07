/// <reference types="vite/client" />
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const originalFetch = global.fetch;
const envKeys = [
  "STRIPE_SECRET_KEY",
  "RESEND_API_KEY",
  "EMAIL_FROM_TRANSACTIONAL",
] as const;
const originalEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

beforeEach(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test";
  process.env.RESEND_API_KEY = "re_test";
  process.env.EMAIL_FROM_TRANSACTIONAL = "hello@example.com";
});

afterEach(() => {
  global.fetch = originalFetch;
  for (const key of envKeys) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

type Seed = {
  orderId: string;
  packId: string;
  seatId: string;
  instructorId: string;
};

async function seedRefundable(
  t: ReturnType<typeof convexTest>,
  opts: {
    orderUserId?: string;
    amount?: string;
    priorRefunded?: string;
    packRemaining?: number;
    withHold?: boolean;
  } = {}
): Promise<Seed> {
  return await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_admin",
      clerkId: "user_admin",
      email: "admin@example.com",
      role: "admin",
    });
    const instructorId = await ctx.db.insert("instructors", {
      name: "Ada Instructor",
      oneOnOneInventory: 2,
    });
    const orderId = await ctx.db.insert("orders", {
      userId: opts.orderUserId ?? "guest",
      status: "paid",
      provider: "stripe",
      totalAmount: opts.amount ?? "5.00",
      currency: "usd",
    });
    const paymentId = await ctx.db.insert("payments", {
      orderId,
      provider: "stripe",
      providerPaymentId: "pi_fixture",
      amount: opts.amount ?? "5.00",
      currency: "usd",
      status: "completed",
      ...(opts.priorRefunded ? { refundedAmount: opts.priorRefunded } : {}),
    });
    if (opts.withHold !== false) {
      await ctx.db.insert("inventoryHolds", {
        orderId,
        instructorId,
        mentorshipType: "oneOnOne",
        status: "consumed",
        expiresAt: Date.now() + 60 * 60 * 1000,
        createdAt: Date.now() - 60 * 60 * 1000,
        consumedAt: Date.now() - 30 * 60 * 1000,
      });
    }
    const packId = await ctx.db.insert("sessionPacks", {
      userId: "email:guest@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: opts.packRemaining ?? 2,
      purchasedAt: Date.now() - 10 * 24 * 60 * 60 * 1000,
      expiresAt: Date.now() + 10 * 24 * 60 * 60 * 1000,
      status: "active",
      paymentId,
    });
    const seatId = await ctx.db.insert("seatReservations", {
      instructorId,
      userId: "email:guest@example.com",
      sessionPackId: packId,
      seatExpiresAt: Date.now() + 10 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    return { orderId, packId, seatId, instructorId };
  });
}

function mockProviders() {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("api.stripe.com")) {
      return new Response(JSON.stringify({ id: "re_fixture" }), { status: 200 });
    }
    if (url.includes("api.resend.com")) {
      return new Response(JSON.stringify({ id: "em_fixture" }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return { fetchMock, calls };
}

async function runRefund(
  t: ReturnType<typeof convexTest>,
  paymentId: string,
  args: { refundType: "full" | "partial"; amount?: string }
) {
  return await t.withIdentity({ subject: "user_admin" }).action(
    api.adminRefunds.processRefundForAdmin,
    {
      paymentId,
      refundType: args.refundType,
      amount: args.amount,
      reason: "Requested by customer",
      nonce: "nonce_fixture_123",
    }
  );
}

test("a full refund closes the pack and emails the guest via the pack", async () => {
  const t = convexTest(schema, modules);
  const seed = await seedRefundable(t);
  const { fetchMock } = mockProviders();
  const payment = await t.run((ctx) =>
    ctx.db
      .query("payments")
      .withIndex("by_orderId", (q) => q.eq("orderId", seed.orderId))
      .first()
  );

  const result = await runRefund(t, payment!._id, { refundType: "full" });
  expect(result.refund.packClosed).toBe(true);

  const state = await t.run(async (ctx) => ({
    pack: await ctx.db.get(seed.packId),
    seat: await ctx.db.get(seed.seatId),
    instructor: await ctx.db.get(seed.instructorId),
  }));
  expect(state.pack?.status).toBe("refunded");
  expect(state.pack?.refundClosedAt).toBeTypeOf("number");
  expect(state.seat?.status).toBe("released");
  expect(state.instructor?.oneOnOneInventory).toBe(3);

  const resend = fetchMock.mock.calls.find(([url]) =>
    String(url).includes("api.resend.com")
  );
  const body = JSON.parse((resend![1] as RequestInit).body as string);
  expect(body.to).toEqual(["guest@example.com"]);
  // The legacy action now uses the shared platform receipt template.
  expect(body.subject).toBe("Refund processed — Your Instructor mentorship");
  expect(body.html).toContain("Refund Processed");
  expect(body.html).toContain("Refund details");
  expect(body.headers["X-Email-Type"]).toBe("refund");
});

test("a final partial refund also closes the pack", async () => {
  const t = convexTest(schema, modules);
  const seed = await seedRefundable(t, {
    amount: "10.00",
    priorRefunded: "9.50",
  });
  const { fetchMock } = mockProviders();
  const payment = await t.run((ctx) =>
    ctx.db
      .query("payments")
      .withIndex("by_orderId", (q) => q.eq("orderId", seed.orderId))
      .first()
  );

  const result = await runRefund(t, payment!._id, {
    refundType: "partial",
    amount: "0.50",
  });
  expect(result.refund.packClosed).toBe(true);
  expect((await t.run((ctx) => ctx.db.get(seed.packId)))?.status).toBe(
    "refunded"
  );

  // A final partial closes the pack, so the receipt must describe a full
  // refund rather than saying the pack stays active.
  const resend = fetchMock.mock.calls.find(([url]) =>
    String(url).includes("api.resend.com")
  );
  const body = JSON.parse((resend![1] as RequestInit).body as string);
  expect(body.html).toContain("This was a full refund");
  expect(body.html).not.toContain("This is a partial refund");
});

test("an ordinary partial refund leaves the pack open but still sends a receipt", async () => {
  const t = convexTest(schema, modules);
  const seed = await seedRefundable(t, { amount: "10.00" });
  const { fetchMock } = mockProviders();
  const payment = await t.run((ctx) =>
    ctx.db
      .query("payments")
      .withIndex("by_orderId", (q) => q.eq("orderId", seed.orderId))
      .first()
  );

  const result = await runRefund(t, payment!._id, {
    refundType: "partial",
    amount: "2.00",
  });
  expect(result.refund.packClosed).toBeNull();
  expect((await t.run((ctx) => ctx.db.get(seed.packId)))?.status).toBe(
    "active"
  );
  expect((await t.run((ctx) => ctx.db.get(seed.seatId)))?.status).toBe(
    "active"
  );

  const resend = fetchMock.mock.calls.find(([url]) =>
    String(url).includes("api.resend.com")
  );
  expect(resend).toBeTruthy();
  const body = JSON.parse((resend![1] as RequestInit).body as string);
  expect(body.to).toEqual(["guest@example.com"]);
  expect(body.html).toContain("This is a partial refund");
});
