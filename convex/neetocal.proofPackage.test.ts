/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { NeetoCalQuarantineReasonCode } from "./lib/neetocalWebhook";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const approval = "synthetic.approval@example.test";
const syntheticEmail = "synthetic.neetocal.instructor@example.test";

async function seedProofFixture(
  t: ReturnType<typeof convexTest>
): Promise<{ sessionId: Id<"sessions"> }> {
  const sessionId = await t.run(async (ctx): Promise<Id<"sessions">> => {
    await ctx.db.insert("users", {
      userId: "synthetic_proof_admin",
      clerkId: "synthetic_proof_admin",
      email: approval,
      role: "admin",
    });
    const instructorId = await ctx.db.insert("instructors", {
      name: "Synthetic NeetoCal Proof Instructor",
      email: syntheticEmail,
      isActive: false,
      isNew: false,
      isListed: false,
    });
    const sessionId = await ctx.db.insert("sessions", {
      instructorId,
      studentId: "synthetic.neetocal.student@example.test",
      scheduledAt: 1798470000000,
      status: "scheduled",
      recordingConsent: false,
      neetoBookingSid: "8wqtujz",
      notes: "Synthetic staging-only NeetoCal proof fixture",
    });

    const baselineCutoff = 1798139257140;
    const insertRow = async (
      index: number,
      overrides: Partial<{
        type: string;
        status: "received" | "processed" | "quarantined" | "failed";
        signatureValid: boolean;
        receivedAt: number;
        bookingSid?: string;
        quarantineReasonCode?: NeetoCalQuarantineReasonCode;
        error?: string;
        mappedBy?: string;
        mappingSessionId?: typeof sessionId;
        mappedAt?: number;
        processedAt?: number;
        rawPayload: string;
        bodyHash?: string;
      }>
    ): Promise<void> => {
      await ctx.db.insert("neetocalWebhookEvents", {
        bodyHash: overrides.bodyHash ?? `hash_proof_${index}`,
        payloadFingerprint: `fp_proof_${index}`,
        type: overrides.type ?? "create",
        bookingSid: overrides.bookingSid,
        receivedAt: overrides.receivedAt ?? baselineCutoff - 1000 + index,
        signatureValid: overrides.signatureValid ?? true,
        status: overrides.status ?? "processed",
        error: overrides.error,
        processedAt: overrides.processedAt,
        quarantineReasonCode: overrides.quarantineReasonCode,
        mappingSessionId: overrides.mappingSessionId,
        mappedBy: overrides.mappedBy,
        mappedAt: overrides.mappedAt,
        rawPayload: overrides.rawPayload,
      });
    };

    // Step127 baseline: 21 = 16 processed + 5 quarantined.
    await insertRow(1, {
      type: "create",
      status: "quarantined",
      bookingSid: "hfhzbxw",
      quarantineReasonCode: "unrecognized_shape",
      error: "Unrecognized NeetoCal webhook shape",
      rawPayload: "{}",
    });
    await insertRow(2, {
      type: "update",
      status: "quarantined",
      bookingSid: "hfhzbxw",
      quarantineReasonCode: "unrecognized_shape",
      error: "Unrecognized NeetoCal webhook shape",
      rawPayload: "{}",
    });
    await insertRow(3, {
      type: "cancel",
      status: "quarantined",
      bookingSid: "hfhzbxw",
      quarantineReasonCode: "unknown_booking_sid",
      error: "Unknown NeetoCal booking SID",
      rawPayload: "{}",
    });
    await insertRow(4, {
      type: "create",
      status: "quarantined",
      bookingSid: "8wqtujz",
      quarantineReasonCode: "unknown_booking_sid",
      error: "Unknown NeetoCal booking SID",
      rawPayload: "{}",
    });
    await insertRow(5, {
      type: "update",
      status: "quarantined",
      bookingSid: "8wqtujz",
      quarantineReasonCode: "unknown_booking_sid",
      error: "Unknown NeetoCal booking SID",
      rawPayload: "{}",
    });
    await insertRow(6, {
      type: "cancel",
      status: "processed",
      bookingSid: "8wqtujz",
      mappedBy: "neetocal_webhook",
      mappingSessionId: sessionId,
      mappedAt: 1798133660407,
      processedAt: 1798133660407,
      rawPayload: "{}",
    });
    for (let index = 7; index <= 21; index += 1) {
      await insertRow(index, {
        type: "create",
        status: "processed",
        rawPayload: "{}",
      });
    }

    const fixtureRaw = (method: "create" | "update"): string =>
      JSON.stringify({
        webhook: {
          source: "neetoCal",
          method,
          id: `synthetic-neetocal-rehearsal-${method}`,
          sid: "8wqtujz",
          hosts: [
            {
              name: "Synthetic NeetoCal Proof Host",
              email: syntheticEmail,
            },
          ],
        },
      });

    await insertRow(22, {
      type: "create",
      status: "processed",
      receivedAt: 1798300000000,
      bookingSid: "8wqtujz",
      mappedBy: "neetocal_webhook",
      mappingSessionId: sessionId,
      mappedAt: 1798300000010,
      processedAt: 1798300000010,
      rawPayload: fixtureRaw("create"),
    });
    await insertRow(23, {
      type: "update",
      status: "processed",
      receivedAt: 1798300001000,
      bookingSid: "8wqtujz",
      mappedBy: "neetocal_webhook",
      mappingSessionId: sessionId,
      mappedAt: 1798300001010,
      processedAt: 1798300001010,
      rawPayload: fixtureRaw("update"),
    });
    for (const [index, method] of [
      [24, "create"],
      [25, "update"],
      [26, "cancel"],
    ] as const) {
      await insertRow(index, {
        type: method,
        status: "quarantined",
        receivedAt: 1798300010000 + index,
        bookingSid: "ksw3kqv",
        quarantineReasonCode: "unknown_booking_sid",
        error: "Unknown NeetoCal booking SID",
        rawPayload: "{}",
      });
    }
    return sessionId;
  });
  return { sessionId };
}

test("getNeetoCalProofPackageForAdmin returns sanitized 26-row proof package with correct classification", async () => {
  const t = convexTest(schema, modules);
  await seedProofFixture(t);

  const result = await t
    .withIdentity({ subject: "synthetic_proof_admin" })
    .query(api.neetocal.getNeetoCalProofPackageForAdmin, {});

  expect(result.ledger.counts).toMatchObject({
    total: 26,
    processed: 18,
    quarantined: 8,
    failed: 0,
    received: 0,
    invalidSignatures: 0,
    duplicateRows: 0,
  });
  expect(result.ledger.counts.quarantineReasonBreakdown).toMatchObject({
    unknown_booking_sid: 6,
    unrecognized_shape: 2,
  });
  expect(result.ledger.baselineComparison.countsMatchExpected).toBe(true);
  expect(result.ledger.classificationCounts).toEqual({
    "baseline-old": 21,
    "new-create": 1,
    "new-update": 1,
    "new-icloud": 3,
    unexplained: 0,
  });
  expect(result.ledger.rows).toHaveLength(26);
  expect(result.ledger.rows.map((row) => row.receivedAtUtc)).toEqual(
    [...result.ledger.rows.map((row) => row.receivedAtUtc)].sort()
  );
  const newRows = result.ledger.rows.filter(
    (row) => row.classification !== "baseline-old"
  );
  expect(newRows).toHaveLength(5);
  expect(
    newRows.filter((row) => row.classification === "new-icloud")
  ).toHaveLength(3);
  expect(
    newRows
      .filter((row) => row.quarantineReasonCode === "unknown_booking_sid")
      .every((row) => row.errorCode === "UNKNOWN_BOOKING_SID")
  ).toBe(true);

  expect(result.fixtureBooleans.rows).toHaveLength(2);
  expect(result.fixtureBooleans.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        method: "create",
        sid_matches_approved_constant: true,
        hosts_object_array_single: true,
        host_email_matches_approved_synthetic_test: true,
        forbidden_field_presence: {
          metadata: false,
          link: false,
          reschedule: false,
          payment: false,
          error: false,
          root_event_fields: false,
        },
        status_processed: true,
        signature_valid: true,
        no_duplicate: true,
      }),
      expect.objectContaining({
        method: "update",
        sid_matches_approved_constant: true,
        hosts_object_array_single: true,
        host_email_matches_approved_synthetic_test: true,
        status_processed: true,
        signature_valid: true,
        no_duplicate: true,
      }),
    ])
  );

  expect(result.iCloudProof.lifecycle).toHaveLength(3);
  expect(result.iCloudProof.lifecycle.map((entry) => entry.type).sort()).toEqual([
    "cancel",
    "create",
    "update",
  ]);
  expect(result.iCloudProof).toMatchObject({
    providerConnectionStateTimeline: [],
    busySlotCheck: null,
    syncLagSeconds: null,
    reconnectBehavior: null,
    vendorEmailsDisabled: null,
    unintendedSends: null,
  });
  expect(result.ciDeployReview).toEqual({
    commitSha: null,
    treeSha: null,
    testsStatus: null,
    reviewGate: null,
    deployRun: null,
    smoke: null,
    independentReview: null,
  });
  expect(result.invariants.counts).toMatchObject({
    sessionsTotal: 1,
    sessionsNonDeleted: 1,
    bookingsTotal: 0,
    instructorsTotal: 1,
    instructorsNonDeleted: 1,
  });
  expect(result.invariants.syntheticSessions).toHaveLength(1);
  expect(result.invariants.syntheticSessions[0]).toMatchObject({
    status: "scheduled",
    neetoBookingSid: "8wqtujz",
  });
  expect(result.invariants.syntheticInstructor).toMatchObject({
    isActive: false,
    isNew: false,
    isListed: false,
    deleted: false,
    emailMatchesApprovedSyntheticTest: true,
  });
  expect(result.invariants.ksw3kqvAbsentAsHuckleberryBooking).toBe(true);
  expect(result.invariants.adminAuditCounts).toEqual({
    neetocal_webhook_requeue: 0,
    neetocal_webhook_manual_map: 0,
  });
  expect(result.invariants.adminBaselineMutationCount).toBe(0);

  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain("rawPayload");
  expect(serialized).not.toContain("bodyHash");
  expect(serialized).not.toContain("payloadFingerprint");
  expect(serialized).not.toContain(syntheticEmail);
  expect(serialized).not.toContain("Synthetic NeetoCal Proof Host");
  expect(result.ledger.rows[0]).not.toHaveProperty("rawPayload");
  expect(result.ledger.rows[0]).not.toHaveProperty("error");
});

test("getNeetoCalProofPackageForAdmin rejects unauthenticated and non-admin callers", async () => {
  const t = convexTest(schema, modules);
  await seedProofFixture(t);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "synthetic_student",
      clerkId: "synthetic_student",
      email: "synthetic.student@example.test",
      role: "student",
    });
  });

  await expect(
    t.query(api.neetocal.getNeetoCalProofPackageForAdmin, {})
  ).rejects.toThrow("Unauthorized");
  await expect(
    t
      .withIdentity({ subject: "synthetic_student" })
      .query(api.neetocal.getNeetoCalProofPackageForAdmin, {})
  ).rejects.toThrow("Forbidden");
});

test("getNeetoCalProofPackageForAdmin reports audit counts and booking presence booleans safely", async () => {
  const t = convexTest(schema, modules);
  await seedProofFixture(t);
  await t.run(async (ctx) => {
    await ctx.db.insert("auditLogs", {
      actorId: "synthetic_proof_admin",
      actorRole: "admin",
      action: "neetocal_webhook_requeue",
      targetType: "neetocalWebhookEvent",
      targetId: "synthetic-row",
      timestamp: 1798300020000,
    });
    const instructor = await ctx.db.query("instructors").first();
    if (!instructor) throw new Error("fixture instructor missing");
    await ctx.db.insert("bookings", {
      instructorId: instructor._id,
      startUtc: 1798300020000,
      endUtc: 1798300023600,
      timezone: "UTC",
      studentEmail: "synthetic.student@example.test",
      studentName: "Synthetic Student",
      status: "pending",
      idempotencyKey: "ksw3kqv",
      createdByUserId: "synthetic_student",
    });
  });

  const result = await t
    .withIdentity({ subject: "synthetic_proof_admin" })
    .query(api.neetocal.getNeetoCalProofPackageForAdmin, {});
  expect(result.invariants.adminAuditCounts.neetocal_webhook_requeue).toBe(1);
  expect(result.invariants.adminBaselineMutationCount).toBe(1);
  expect(result.invariants.counts.bookingsTotal).toBe(1);
  expect(result.invariants.ksw3kqvAbsentAsHuckleberryBooking).toBe(false);
  expect(JSON.stringify(result)).not.toContain("synthetic.student@example.test");
  expect(JSON.stringify(result)).not.toContain("synthetic-row");
});

test("getNeetoCalProofPackageForAdmin flags payment fields even when method has no payment signal", async () => {
  const t = convexTest(schema, modules);
  const { sessionId } = await seedProofFixture(t);
  const rowId = await t.run(async (ctx) => {
    return await ctx.db.insert("neetocalWebhookEvents", {
      bodyHash: "hash_proof_payment_field",
      payloadFingerprint: "fp_proof_payment_field",
      type: "create",
      bookingSid: "8wqtujz",
      receivedAt: 1798300030000,
      signatureValid: true,
      status: "processed",
      processedAt: 1798300030010,
      mappingSessionId: sessionId,
      mappedBy: "neetocal_webhook",
      mappedAt: 1798300030010,
      rawPayload: JSON.stringify({
        webhook: {
          source: "neetoCal",
          method: "create",
          id: "synthetic-neetocal-rehearsal-payment-field",
          sid: "8wqtujz",
          hosts: [
            {
              name: "Synthetic NeetoCal Proof Host",
              email: syntheticEmail,
            },
          ],
          payment: { amount: 100 },
        },
      }),
    });
  });

  const result = await t
    .withIdentity({ subject: "synthetic_proof_admin" })
    .query(api.neetocal.getNeetoCalProofPackageForAdmin, {});
  const fixture = result.fixtureBooleans.rows.find((row) => row.rowId === rowId);
  expect(fixture?.method).toBe("create");
  expect(fixture?.forbidden_field_presence.payment).toBe(true);
});
