/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const baseDraft = {
  invoiceId: "in_failed_1",
  payerName: "Test Payer",
  payerEmail: "payer@example.com",
  amountDue: 39900,
  currency: "usd",
  draftSubject: "Your Huckleberry mentorship payment didn't go through",
  draftBody: "Hi Test, your payment did not go through.",
};

async function seedLinkedAdmin(t: ReturnType<typeof convexTest>) {
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "legacy_user_id",
      clerkId: "user_clerk_admin",
      email: "admin@example.com",
      role: "admin",
    });
  });
  return t.withIdentity({ subject: "user_clerk_admin" });
}

test("an admin linked only by clerkId can read and claim a draft", async () => {
  const t = convexTest(schema, modules);
  const asAdmin = await seedLinkedAdmin(t);
  const created = await t.mutation(internal.stripeFailedPayments.upsertFromStripe, baseDraft);

  const rows = await asAdmin.query(api.stripeFailedPayments.list, {});
  expect(rows).toHaveLength(1);

  const claim = await asAdmin.mutation(api.stripeFailedPayments.claimForSend, {
    id: created.id,
  });
  expect(claim.ok).toBe(true);
  if (claim.ok) {
    expect(claim.subject).toBe(baseDraft.draftSubject);
    expect(claim.payerEmail).toBe(baseDraft.payerEmail);
  }
});

test("a claim locks edits and dismissal until it is released", async () => {
  const t = convexTest(schema, modules);
  const asAdmin = await seedLinkedAdmin(t);
  const created = await t.mutation(internal.stripeFailedPayments.upsertFromStripe, baseDraft);

  const claim = await asAdmin.mutation(api.stripeFailedPayments.claimForSend, {
    id: created.id,
  });
  expect(claim.ok).toBe(true);

  await expect(
    asAdmin.mutation(api.stripeFailedPayments.updateDraft, {
      id: created.id,
      draftSubject: "Changed subject",
      draftBody: "Changed body",
    })
  ).rejects.toThrow(/only drafts can be edited/i);

  await expect(
    asAdmin.mutation(api.stripeFailedPayments.dismiss, { id: created.id })
  ).rejects.toThrow(/send is in progress/i);

  await asAdmin.mutation(api.stripeFailedPayments.releaseSendClaim, {
    id: created.id,
  });
  await asAdmin.mutation(api.stripeFailedPayments.updateDraft, {
    id: created.id,
    draftSubject: "Changed subject",
    draftBody: "Changed body",
  });

  const row = await asAdmin.query(api.stripeFailedPayments.get, { id: created.id });
  expect(row?.draftSubject).toBe("Changed subject");
});

test("markSent ends the claim and blocks a second send", async () => {
  const t = convexTest(schema, modules);
  const asAdmin = await seedLinkedAdmin(t);
  const created = await t.mutation(internal.stripeFailedPayments.upsertFromStripe, baseDraft);

  await asAdmin.mutation(api.stripeFailedPayments.claimForSend, { id: created.id });
  await asAdmin.mutation(api.stripeFailedPayments.markSent, {
    id: created.id,
    resendMessageId: "re_test_1",
  });

  const again = await asAdmin.mutation(api.stripeFailedPayments.claimForSend, {
    id: created.id,
  });
  expect(again.ok).toBe(false);
  if (!again.ok) {
    expect(again.reason).toBe("sent");
    expect(again.resendMessageId).toBe("re_test_1");
  }
});

test("a stale sending claim can be reclaimed without editing the copy", async () => {
  const t = convexTest(schema, modules);
  const asAdmin = await seedLinkedAdmin(t);
  const created = await t.mutation(internal.stripeFailedPayments.upsertFromStripe, baseDraft);

  await asAdmin.mutation(api.stripeFailedPayments.claimForSend, { id: created.id });

  // Move the claim past its two-minute lease to simulate a crashed attempt.
  await t.run(async (ctx) => {
    await ctx.db.patch(created.id, { sendClaimedAt: Date.now() - 3 * 60 * 1000 });
  });

  const reclaimed = await asAdmin.mutation(api.stripeFailedPayments.claimForSend, {
    id: created.id,
  });
  expect(reclaimed.ok).toBe(true);
  if (reclaimed.ok) {
    expect(reclaimed.subject).toBe(baseDraft.draftSubject);
    expect(reclaimed.body).toBe(baseDraft.draftBody);
  }
});

test("upsert dedupes on the Stripe invoice id", async () => {
  const t = convexTest(schema, modules);
  const first = await t.mutation(internal.stripeFailedPayments.upsertFromStripe, baseDraft);
  const second = await t.mutation(internal.stripeFailedPayments.upsertFromStripe, {
    ...baseDraft,
    draftSubject: "Different copy",
  });

  expect(first.created).toBe(true);
  expect(second.created).toBe(false);
  expect(second.id).toBe(first.id);
});

test("an admin on a linked row is admin even when the primary row is a student", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_linked_admin";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: "user_primary_student",
      email: "primary@example.com",
      role: "student",
    });
    await ctx.db.insert("users", {
      userId: "legacy_admin_id",
      clerkId: subject,
      email: "admin@example.com",
      role: "admin",
    });
  });
  const asAdmin = t.withIdentity({ subject });
  const created = await t.mutation(internal.stripeFailedPayments.upsertFromStripe, baseDraft);

  const rows = await asAdmin.query(api.stripeFailedPayments.list, {});
  expect(rows).toHaveLength(1);

  const claim = await asAdmin.mutation(api.stripeFailedPayments.claimForSend, {
    id: created.id,
  });
  expect(claim.ok).toBe(true);
});

test("an admin can add a recipient to a draft that Stripe left without one", async () => {
  const t = convexTest(schema, modules);
  const asAdmin = await seedLinkedAdmin(t);
  const created = await t.mutation(internal.stripeFailedPayments.upsertFromStripe, {
    ...baseDraft,
    payerEmail: "",
  });

  await asAdmin.mutation(api.stripeFailedPayments.updateDraft, {
    id: created.id,
    draftSubject: baseDraft.draftSubject,
    draftBody: baseDraft.draftBody,
    payerEmail: "  Payer@Example.com ",
  });

  const row = await asAdmin.query(api.stripeFailedPayments.get, { id: created.id });
  expect(row?.payerEmail).toBe("payer@example.com");

  const claim = await asAdmin.mutation(api.stripeFailedPayments.claimForSend, {
    id: created.id,
  });
  expect(claim.ok).toBe(true);
  if (claim.ok) expect(claim.payerEmail).toBe("payer@example.com");
});

test("updateDraft rejects an invalid recipient email", async () => {
  const t = convexTest(schema, modules);
  const asAdmin = await seedLinkedAdmin(t);
  const created = await t.mutation(internal.stripeFailedPayments.upsertFromStripe, baseDraft);

  await expect(
    asAdmin.mutation(api.stripeFailedPayments.updateDraft, {
      id: created.id,
      draftSubject: baseDraft.draftSubject,
      draftBody: baseDraft.draftBody,
      payerEmail: "not-an-email",
    })
  ).rejects.toThrow(/valid recipient email/i);
});
