import { describe, expect, it } from "vitest";
import {
  auditPurchaseEmails,
  buildPublicCheckoutReadPlan,
  parsePublicCheckoutAvailabilityResponse,
  resolveStoredLimits,
  runWebhookInventoryShadow,
  type PublicCheckoutAvailabilitySnapshot,
  type ShadowTargetState,
  type WebhookInventoryShadowResult,
  type WebhookShadowEventOutcome,
  type WebhookShadowInput,
} from "./kajabiWebhookInventoryShadow";
import { resolveOfferMappings, targetKey } from "./kajabiInventoryShadow";
import fixtureJson from "./fixtures/kajabiWebhookInventoryShadow.fixture.json";

const fixture = fixtureJson as unknown as WebhookShadowInput;

function targetFor(
  result: WebhookInventoryShadowResult,
  slug: string,
  type: "one-on-one" | "group" = "one-on-one",
): ShadowTargetState {
  const target = result.ledger.targets.find(
    (row) => row.instructorSlug === slug && row.mentorshipType === type,
  );
  if (!target) throw new Error(`Missing target ${slug}/${type}`);
  return target;
}

function outcomeFor(
  result: WebhookInventoryShadowResult,
  eventId: string,
  occurrence = 0,
): WebhookShadowEventOutcome {
  const matches = result.ledger.outcomes.filter((o) => o.eventId === eventId);
  const outcome = matches[occurrence];
  if (!outcome) throw new Error(`Missing outcome ${eventId}#${occurrence}`);
  return outcome;
}

function makeInput(overrides: Partial<WebhookShadowInput>): WebhookShadowInput {
  const slug = "instructor-a";
  const token = "tokenAAA";
  return {
    instructors: [
      {
        slug,
        storedLimit: 2,
        platformSpots: 2,
        platformVisible: true,
        publicOfferLinks: [
          {
            mentorshipType: "one-on-one",
            url: `https://home.huckleberry.art/offers/${token}/checkout`,
            billingModel: "one_time",
          },
        ],
      },
    ],
    crosswalks: [
      {
        kajabiOfferId: "9000000901",
        publicOfferToken: token,
        instructorSlug: slug,
        mentorshipType: "one-on-one",
        billingModel: "one_time",
        verification: "synthetic_fixture",
      },
    ],
    mappings: [],
    storedLimits: [
      {
        instructorSlug: slug,
        mentorshipType: "one-on-one",
        storedLimit: 2,
        source: "fixture_synthetic",
        effectiveAt: "2026-12-10T00:00:00Z",
        canonicalOfferId: "9000000901",
      },
    ],
    events: [],
    ...overrides,
  };
}

describe("webhook-led 15-instructor shadow fixture", () => {
  const result = runWebhookInventoryShadow(fixture);

  it("is fixture-only, dry-run and alert-only with zero writes or live sends", () => {
    expect(result.fixtureOnly).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.safety).toEqual({
      platformWrites: 0,
      kajabiWrites: 0,
      liveNotifications: 0,
      networkCalls: 0,
      dryRunOnly: true,
    });
    expect(result.ledger.outcomes).toHaveLength(33);
    expect(
      result.ledger.outcomes.every(
        (o) =>
          o.dryRun === true &&
          o.wrotePlatform === false &&
          o.wroteKajabi === false,
      ),
    ).toBe(true);
    expect(result.alertLog.mode).toBe("dry_run_shadow_only");
    expect(result.alertLog.delivered).toBe(false);
    expect(result.alertLog.liveSends).toBe(0);
    expect(result.alertLog.entries).toHaveLength(result.alerts.length);
    expect(alertsHaveNoLiveSend(result)).toBe(true);
  });

  it("covers all 15 public instructors, canonical mapping and stored limits", () => {
    expect(result.ledger.targets).toHaveLength(15);
    expect(result.mappingCoverage).toEqual({
      targets: 15,
      canonicalNumericResolved: 15,
      highConfidence: 15,
      mediumConfidence: 0,
      lowConfidence: 0,
      missingOrConflict: 0,
    });
    expect(result.storedLimitCoverage).toMatchObject({
      resolved: 15,
      missing: 0,
    });
    expect(result.storedLimitCoverage.flags).toEqual([
      expect.objectContaining({
        target: "amanda-kiefer|one-on-one",
        flag: "stored_limit_superseded_snapshot",
      }),
    ]);
    const neil = targetFor(result, "neil-gray");
    expect(neil.canonicalOfferId).toBe("2149759054");
    expect(neil.publicOfferToken).toBe("ADNkiMXF");
    expect(neil.storedLimit).toBe(3);
    expect(neil.sold).toBe(2);
    expect(neil.remaining).toBe(1);
  });

  it("matches expected ledger counts for normal, duplicate, refund, cancel, subscription and manual rows", () => {
    const expected: Array<[string, number, number, number | null]> = [
      ["amanda-kiefer", 1, 2, 2], // [slug, sold, remaining, platformSpots]
      ["andrea-sipl", 1, 1, 1],
      ["ash-kirk", 1, 7, 7],
      ["cameron-nissen", 0, 4, 4],
      ["cedarcia", 1, 0, 0],
      ["daniel-new", 1, 0, 0],
      ["jeszika-le-vye", 2, -1, 0],
      ["jordan-jardine", 0, 2, 2],
      ["keven-mallqui", 1, 2, 2],
      ["kimea-zizzari", 2, 0, 0],
      ["neil-gray", 2, 1, 1],
      ["nino-vecia", 1, 2, 3],
      ["oliver-titley", 1, 3, 3],
      ["rakasa", 1, 1, 1],
      ["sawyer-lee", 1, 0, 0],
    ];
    for (const [slug, sold, remaining, platformSpots] of expected) {
      const target = targetFor(result, slug);
      expect(target.sold).toBe(sold);
      expect(target.remaining).toBe(remaining);
      expect(target.platformSpots).toBe(platformSpots);
      expect(target.drift).toBe(
        platformSpots !== null && remaining !== null
          ? platformSpots - remaining
          : null,
      );
    }
    expect(targetFor(result, "jeszika-le-vye").flags).toEqual(
      expect.arrayContaining(["negative_remaining", "oversold_beyond_limit"]),
    );
    expect(targetFor(result, "oliver-titley").storedLimit).toBe(4);
  });

  it("collapses duplicate events and purchase identities with explicit idempotency outcomes", () => {
    const first = outcomeFor(result, "fx-amanda-e1", 0);
    expect(first).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_decrement",
      soldBefore: 0,
      soldAfter: 1,
      remainingAfter: 2,
    });
    const replay = outcomeFor(result, "fx-amanda-e1", 1);
    expect(replay.status).toBe("duplicate_ignored");
    expect(replay.flags).toContain("duplicate_event_delivery");
    const duplicateType = outcomeFor(result, "fx-amanda-e2");
    expect(duplicateType.status).toBe("duplicate_ignored");
    expect(duplicateType.simulatedPlatformAction).toBe("would_skip_duplicate");
    expect(duplicateType.flags).toContain("duplicate_purchase_event_collapsed");
  });

  it("handles subscription renewals, full refunds, cancellations, partial refunds and orphans", () => {
    expect(outcomeFor(result, "fx-ash-e2")).toMatchObject({
      status: "applied_no_change",
      simulatedPlatformAction: "would_skip_renewal",
    });
    expect(outcomeFor(result, "fx-ash-e2").flags).toContain(
      "subscription_renewal_collapsed",
    );
    expect(outcomeFor(result, "fx-ash-orphan-refund")).toMatchObject({
      status: "orphan_flagged",
      simulatedPlatformAction: "would_skip_flagged",
    });
    expect(outcomeFor(result, "fx-ash-orphan-refund").flags).toContain(
      "orphan_refund",
    );

    const refund = outcomeFor(result, "fx-cameron-refund");
    expect(refund).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_increment",
      soldBefore: 1,
      soldAfter: 0,
      remainingAfter: 4,
    });
    expect(refund.flags).toEqual(
      expect.arrayContaining([
        "refund_matched_to_purchase",
        "refund_released_seat",
      ]),
    );
    expect(outcomeFor(result, "fx-cameron-refund-dup").flags).toContain(
      "duplicate_refund_id_ignored",
    );
    expect(outcomeFor(result, "fx-cameron-refund-dup").status).toBe(
      "duplicate_ignored",
    );

    expect(outcomeFor(result, "fx-jordan-cancel")).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_increment",
      soldBefore: 1,
      soldAfter: 0,
      remainingAfter: 2,
    });
    expect(outcomeFor(result, "fx-jordan-cancel").flags).toContain(
      "cancel_released_seat",
    );
    expect(outcomeFor(result, "fx-jordan-cancel-dup").flags).toContain(
      "duplicate_cancel_id_ignored",
    );

    const partial = outcomeFor(result, "fx-rakasa-partial-refund");
    expect(partial.status).toBe("flagged_no_change");
    expect(partial.soldAfter).toBe(1);
    expect(partial.flags).toEqual(
      expect.arrayContaining([
        "partial_refund_requires_manual_review",
        "partial_refund_no_inventory_change",
      ]),
    );
  });

  it("handles manual limit/correction idempotency and oversold simulation", () => {
    const limit = outcomeFor(result, "fx-oliver-limit1");
    expect(limit).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_update_limit_state",
      remainingAfter: 3,
    });
    expect(limit.flags).toContain("manual_limit_changed");
    expect(outcomeFor(result, "fx-oliver-limit-dup").flags).toContain(
      "duplicate_limit_adjustment_id_ignored",
    );

    const correction = outcomeFor(result, "fx-kimea-corr1");
    expect(correction).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_update_sold_state",
      soldBefore: 1,
      soldAfter: 2,
      remainingAfter: 0,
    });
    expect(correction.flags).toContain("manual_sold_correction");
    expect(outcomeFor(result, "fx-kimea-corr-dup").flags).toContain(
      "duplicate_correction_id_ignored",
    );

    const oversold = outcomeFor(result, "fx-jeszika-e1");
    expect(oversold).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_reject_insufficient",
      soldBefore: 0,
      soldAfter: 2,
      remainingAfter: -1,
    });
    expect(oversold.flags).toEqual(
      expect.arrayContaining([
        "order_created_treated_as_paid_assumption",
        "oversold_beyond_limit",
        "webhook_would_reject_insufficient_inventory",
      ]),
    );
    expect(outcomeFor(result, "fx-unmapped-1").status).toBe("unmapped_offer");
    expect(outcomeFor(result, "fx-unmapped-1").flags).toContain(
      "unmapped_offer_mapping",
    );
  });

  it("audits public checkout availability without network calls", () => {
    expect(result.publicAvailability.coverage).toEqual({
      expectedTargets: 15,
      matched: 14,
      drift: 3,
      statusMismatch: 2,
      missing: 1,
      unmatched: 1,
    });
    expect(result.publicAvailability.unmatched).toEqual([
      expect.objectContaining({
        instructorSlug: "amanda-kiefer",
        offerToken: "unknownPublicToken",
      }),
    ]);
    expect(result.publicAvailability.missing).toEqual([
      expect.objectContaining({
        instructorSlug: "rakasa",
        flags: ["public_checkout_missing"],
      }),
    ]);
    const nino = result.publicAvailability.rows.find(
      (row) => row.instructorSlug === "nino-vecia",
    );
    expect(nino).toMatchObject({
      publicStatus: "sold_out",
      publicRemaining: 3,
      expectedRemaining: 2,
      remainingDelta: 1,
      flags: expect.arrayContaining([
        "public_checkout_remaining_drift",
        "public_checkout_status_mismatch",
      ]),
    });
  });

  it("audits purchase-email evidence and explicitly preserves field gaps", () => {
    expect(result.emailAudit).toMatchObject({
      totalEmails: 10,
      parsedEmails: 9,
      skippedEmails: 1,
      matchedEmails: 7,
      unmatchedEmails: 2,
      duplicatePurchaseIds: 1,
      conflictEmails: 2,
    });
    expect(result.emailAudit.fieldCoverage).toMatchObject({
      subject: 10,
      offerTitle: 9,
      kajabiPurchaseId: 8,
      kajabiContactId: 9,
      offerNumericId: 0,
      transactionId: 0,
      refundOrCancelStatus: 0,
      subscriptionId: 0,
    });
    expect(result.emailAudit.notAvailableFromEmail).toEqual(
      expect.arrayContaining([
        expect.stringContaining("numeric Kajabi offer ID"),
        expect.stringContaining("refund, partial refund, cancellation"),
        expect.stringContaining("subscription id"),
      ]),
    );
    const kevenEmails = result.emailAudit.rows.filter((row) =>
      row.resendEmailId.startsWith("fx-email-keven-"),
    );
    expect(kevenEmails.every((row) => row.matchStatus === "matched")).toBe(
      true,
    );
    expect(
      kevenEmails.every((row) =>
        row.flags.includes("email_conflict_duplicate_purchase_id"),
      ),
    ).toBe(true);
  });

  it("builds alert-only dry-run payloads and log entries with no live delivery", () => {
    expect(result.alerts).toHaveLength(14);
    const types = result.alerts.reduce<Record<string, number>>((acc, alert) => {
      acc[alert.alertType] = (acc[alert.alertType] ?? 0) + 1;
      return acc;
    }, {});
    expect(types).toEqual({
      kajabi_inventory_drift: 2,
      kajabi_public_checkout_drift: 3,
      kajabi_ledger_event_anomaly: 4,
      kajabi_email_audit_exception: 5,
    });
    expect(
      result.alerts.find(
        (a) =>
          a.alertType === "kajabi_inventory_drift" &&
          a.instructorSlug === "jeszika-le-vye",
      ),
    ).toMatchObject({
      severity: "critical",
      dryRun: true,
      deliveryMode: "dry_run",
      liveSend: false,
      recommendedAction: "review_only_no_write",
      expectedRemaining: -1,
      platformSpots: 0,
      driftAmount: 1,
    });
    expect(
      result.alerts.find(
        (a) =>
          a.alertType === "kajabi_inventory_drift" &&
          a.instructorSlug === "nino-vecia",
      )?.severity,
    ).toBe("warning");
    expect(new Set(result.alerts.map((a) => a.dedupeKey)).size).toBe(
      result.alerts.length,
    );
    // PII-minimized output: fixture input hashes are not copied into results.
    expect(JSON.stringify(result)).not.toContain("hash_student_");
    expect(JSON.stringify(result)).not.toContain("buyer@");
  });
});

function alertsHaveNoLiveSend(result: WebhookInventoryShadowResult): boolean {
  return result.alerts.every(
    (alert) =>
      alert.dryRun === true &&
      alert.deliveryMode === "dry_run" &&
      alert.liveSend === false &&
      alert.recommendedAction === "review_only_no_write",
  );
}

describe("stored limit resolution", () => {
  it("selects latest effective snapshot and flags superseded/conflicting/invalid rows", () => {
    const base = makeInput({});
    const resolution = resolveOfferMappings(base);
    const resolved = resolveStoredLimits(base.instructors, [
      {
        instructorSlug: "instructor-a",
        mentorshipType: "one-on-one",
        storedLimit: 5,
        source: "manual_config_snapshot",
        effectiveAt: "2026-12-01T00:00:00Z",
      },
      {
        instructorSlug: "instructor-a",
        mentorshipType: "one-on-one",
        storedLimit: 3,
        source: "manual_config_snapshot",
        effectiveAt: "2026-12-10T00:00:00Z",
        canonicalOfferId: "9000000901",
      },
      {
        instructorSlug: "other",
        mentorshipType: "one-on-one",
        storedLimit: -1,
        source: "fixture_synthetic",
        effectiveAt: "2026-12-10T00:00:00Z",
      },
    ], resolution);
    expect(
      resolved.byTarget.get(targetKey("instructor-a", "one-on-one")),
    ).toMatchObject({
      storedLimit: 3,
      source: "manual_config_snapshot",
      confidence: "high",
    });
    expect(resolved.flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "instructor-a|one-on-one",
          flag: "stored_limit_superseded_snapshot",
        }),
        expect.objectContaining({
          flag: "stored_limit_negative_or_non_integer",
        }),
      ]),
    );
  });

  it("marks conflicting same-timestamp snapshots unusable and rejects canonical mismatch", () => {
    const base = makeInput({});
    const resolution = resolveOfferMappings(base);
    const conflicting = resolveStoredLimits(base.instructors, [
      {
        instructorSlug: "instructor-a",
        mentorshipType: "one-on-one",
        storedLimit: 2,
        source: "manual_config_snapshot",
        effectiveAt: "2026-12-10T00:00:00Z",
      },
      {
        instructorSlug: "instructor-a",
        mentorshipType: "one-on-one",
        storedLimit: 4,
        source: "manual_config_snapshot",
        effectiveAt: "2026-12-10T00:00:00Z",
      },
    ], resolution);
    expect(
      conflicting.byTarget.get(targetKey("instructor-a", "one-on-one"))
        ?.storedLimit,
    ).toBeNull();
    expect(conflicting.flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "stored_limit_conflicting_snapshots" }),
      ]),
    );

    const mismatch = resolveStoredLimits(base.instructors, [
      {
        instructorSlug: "instructor-a",
        mentorshipType: "one-on-one",
        storedLimit: 2,
        source: "manual_config_snapshot",
        effectiveAt: "2026-12-10T00:00:00Z",
        canonicalOfferId: "wrong-id",
      },
    ], resolution);
    expect(mismatch.flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "stored_limit_offer_mismatch" }),
      ]),
    );
  });
});

describe("purchase identity and manual edge cases", () => {
  it("dedupes transaction/payment aliases across event types and links aliases", () => {
    const input = makeInput({
      events: [
        {
          kind: "purchase",
          eventId: "e1",
          offerRef: "tokenAAA",
          transactionId: "tx-1",
          paymentTransactionId: "pay-1",
          rawEventType: "purchase.created",
        },
        {
          kind: "purchase",
          eventId: "e2",
          offerRef: "tokenAAA",
          paymentTransactionId: "pay-1",
          rawEventType: "payment.succeeded",
        },
      ],
    });
    const result = runWebhookInventoryShadow(input);
    expect(targetFor(result, "instructor-a").sold).toBe(1);
    expect(outcomeFor(result, "e1").status).toBe("applied");
    expect(outcomeFor(result, "e2")).toMatchObject({
      status: "duplicate_ignored",
      simulatedPlatformAction: "would_skip_duplicate",
    });
    expect(outcomeFor(result, "e2").flags).toContain(
      "duplicate_purchase_event_collapsed",
    );
  });

  it("flags conflicting target/quantity and exact event-id payload conflicts", () => {
    const input = makeInput({
      instructors: [
        {
          slug: "instructor-a",
          storedLimit: 2,
          platformSpots: 2,
          platformVisible: true,
        },
        {
          slug: "instructor-b",
          storedLimit: 2,
          platformSpots: 2,
          platformVisible: true,
        },
      ],
      crosswalks: [
        {
          kajabiOfferId: "9000000901",
          publicOfferToken: "tokenAAA",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
        {
          kajabiOfferId: "9000000902",
          publicOfferToken: "tokenBBB",
          instructorSlug: "instructor-b",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
      ],
      events: [
        {
          kind: "purchase",
          eventId: "e1",
          offerRef: "tokenAAA",
          transactionId: "tx-1",
          quantity: 1,
        },
        {
          kind: "purchase",
          eventId: "e2",
          offerRef: "tokenBBB",
          transactionId: "tx-1",
          quantity: 1,
        },
        {
          kind: "purchase",
          eventId: "e3",
          offerRef: "tokenAAA",
          transactionId: "tx-1",
          quantity: 2,
        },
        {
          kind: "purchase",
          eventId: "e1",
          offerRef: "tokenAAA",
          transactionId: "tx-1",
          quantity: 2,
        },
      ],
    });
    const result = runWebhookInventoryShadow(input);
    expect(outcomeFor(result, "e1", 0).status).toBe("applied");
    expect(outcomeFor(result, "e2").flags).toContain(
      "duplicate_purchase_target_mismatch",
    );
    expect(outcomeFor(result, "e3").flags).toContain(
      "duplicate_purchase_quantity_mismatch",
    );
    expect(outcomeFor(result, "e1", 1).status).toBe("conflict_ignored");
    expect(outcomeFor(result, "e1", 1).flags).toContain(
      "event_id_payload_conflict",
    );
    expect(targetFor(result, "instructor-a").sold).toBe(1);
    expect(targetFor(result, "instructor-b").sold).toBe(0);
  });

  it("handles subscription cancel-by-subscription-id and renewal after cancel", () => {
    const subscriptionInput = makeInput({
      crosswalks: [
        {
          kajabiOfferId: "9000000903",
          publicOfferToken: "tokenAAA",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          billingModel: "subscription",
          verification: "synthetic_fixture",
        },
      ],
      storedLimits: [
        {
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          storedLimit: 2,
          source: "fixture_synthetic",
          effectiveAt: "2026-12-10T00:00:00Z",
          canonicalOfferId: "9000000903",
        },
      ],
      events: [
        {
          kind: "purchase",
          eventId: "s1",
          offerRef: "tokenAAA",
          transactionId: "tx-sub-1",
          subscriptionId: "sub-1",
          rawEventType: "purchase.created",
        },
        {
          kind: "purchase",
          eventId: "s2",
          offerRef: "tokenAAA",
          transactionId: "tx-sub-2",
          subscriptionId: "sub-1",
          isRenewal: true,
          rawEventType: "payment.succeeded",
        },
        {
          kind: "cancel",
          eventId: "s3",
          cancelId: "cancel-sub-1",
          subscriptionId: "sub-1",
          source: "manual_admin",
        },
        {
          kind: "purchase",
          eventId: "s4",
          offerRef: "tokenAAA",
          transactionId: "tx-sub-3",
          subscriptionId: "sub-1",
          rawEventType: "payment.succeeded",
        },
      ],
    });
    const result = runWebhookInventoryShadow(subscriptionInput);
    expect(outcomeFor(result, "s1").status).toBe("applied");
    expect(outcomeFor(result, "s2")).toMatchObject({
      status: "applied_no_change",
      simulatedPlatformAction: "would_skip_renewal",
    });
    expect(outcomeFor(result, "s3").status).toBe("applied");
    expect(outcomeFor(result, "s3").flags).toContain("cancel_released_seat");
    expect(outcomeFor(result, "s4")).toMatchObject({
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
    });
    expect(outcomeFor(result, "s4").flags).toContain(
      "subscription_after_cancel_requires_review",
    );
    const target = targetFor(result, "instructor-a");
    expect(target.sold).toBe(0);
    expect(target.activeSubscriptionIds).toEqual([]);
  });

  it("rejects invalid manual limit/correction values and flags limit below sold", () => {
    const input = makeInput({
      events: [
        {
          kind: "purchase",
          eventId: "e1",
          offerRef: "tokenAAA",
          transactionId: "tx-1",
          quantity: 1,
        },
        {
          kind: "limit_set",
          eventId: "l1",
          adjustmentId: "adj-1",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          newLimit: -1,
        },
        {
          kind: "limit_set",
          eventId: "l2",
          adjustmentId: "adj-2",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          newLimit: 0,
        },
        {
          kind: "sold_correction",
          eventId: "c1",
          correctionId: "corr-1",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          soldDelta: -5,
        },
        {
          kind: "sold_correction",
          eventId: "c2",
          correctionId: "corr-2",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          soldDelta: 0,
        },
      ],
    });
    const result = runWebhookInventoryShadow(input);
    expect(outcomeFor(result, "l1").status).toBe("rejected_invalid");
    expect(outcomeFor(result, "l1").flags).toContain("invalid_limit_value");
    expect(outcomeFor(result, "l2").flags).toContain("limit_below_sold_units");
    expect(outcomeFor(result, "l2").flags).toContain("oversold_beyond_limit");
    expect(outcomeFor(result, "l2").simulatedPlatformAction).toBe(
      "would_update_limit_state",
    );
    expect(outcomeFor(result, "c1").status).toBe("rejected_invalid");
    expect(outcomeFor(result, "c1").flags).toContain(
      "correction_would_make_sold_negative",
    );
    expect(outcomeFor(result, "c2").status).toBe("rejected_invalid");
    expect(outcomeFor(result, "c2").flags).toContain(
      "invalid_sold_correction_delta",
    );
    expect(targetFor(result, "instructor-a").remaining).toBe(-1);
  });

  it("returns ambiguous_offer_mapping when a shared alias conflicts", () => {
    const input = makeInput({
      instructors: [
        {
          slug: "instructor-a",
          storedLimit: 1,
          platformSpots: 1,
          platformVisible: true,
        },
        {
          slug: "instructor-b",
          storedLimit: 1,
          platformSpots: 1,
          platformVisible: true,
        },
      ],
      crosswalks: [
        {
          kajabiOfferId: "111111",
          publicOfferToken: "tokenAAA",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
        {
          kajabiOfferId: "222222",
          publicOfferToken: "tokenAAA",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
      ],
      storedLimits: [],
      events: [
        {
          kind: "purchase",
          eventId: "e1",
          offerRef: "tokenAAA",
          transactionId: "tx-1",
          quantity: 1,
        },
      ],
    });
    const result = runWebhookInventoryShadow(input);
    const outcome = outcomeFor(result, "e1");
    expect(outcome.status).toBe("unmapped_offer");
    expect(outcome.flags).toContain("ambiguous_offer_mapping");
    expect(outcome.simulatedPlatformAction).toBe("would_reject_unmapped");
  });
});

describe("public checkout and email audit helpers", () => {
  it("parses public checkout JSON and builds credential-free read-only GET plan", () => {
    const snapshot = parsePublicCheckoutAvailabilityResponse({
      instructorSlug: "instructor-a",
      mentorshipType: "one-on-one",
      offerToken: "tokenAAA",
      checkedAt: "2026-12-18T12:00:00Z",
      payload: {
        offer: { status: "available", quantity_remaining: 2 },
        price: { type: "subscription", amount: 600 },
      },
    });
    expect(snapshot).toEqual({
      instructorSlug: "instructor-a",
      mentorshipType: "one-on-one",
      offerToken: "tokenAAA",
      checkedAt: "2026-12-18T12:00:00Z",
      status: "available",
      quantityRemaining: 2,
      priceType: "subscription",
      source: "public_checkout_api",
    });
    const soldOut = parsePublicCheckoutAvailabilityResponse({
      instructorSlug: "instructor-a",
      mentorshipType: "one-on-one",
      offerToken: "tokenAAA",
      checkedAt: "2026-12-18T12:00:00Z",
      payload: {
        offer: { status: "sold_out", quantity_remaining: 0 },
        price_type: "one_time",
      },
    });
    expect(soldOut).toMatchObject({
      status: "sold_out",
      quantityRemaining: 0,
      priceType: "one_time",
    });

    const plan = buildPublicCheckoutReadPlan([
      {
        instructorSlug: "instructor-a",
        mentorshipType: "one-on-one",
        offerToken: "tokenAAA",
      },
      {
        instructorSlug: "instructor-b",
        mentorshipType: "group",
        offerToken: "REPLACE_ME",
      },
    ]);
    expect(plan.requests).toEqual([
      {
        instructorSlug: "instructor-a",
        mentorshipType: "one-on-one",
        offerToken: "tokenAAA",
        method: "GET",
        url: "https://home.huckleberry.art/api/offers/tokenAAA/checkout?source=embedded",
        credentialRequired: false,
        write: false,
      },
    ]);
    expect(plan.skipped).toEqual([
      {
        instructorSlug: "instructor-b",
        mentorshipType: "group",
        offerToken: "REPLACE_ME",
        reason: "non_public_or_placeholder_offer_token",
      },
    ]);
  });

  it("emits public availability drift, mismatch, missing and unmatched flags", () => {
    const snapshots: PublicCheckoutAvailabilitySnapshot[] = [
      {
        instructorSlug: "instructor-a",
        mentorshipType: "one-on-one",
        offerToken: "tokenAAA",
        checkedAt: "2026-12-18T12:00:00Z",
        status: "sold_out",
        quantityRemaining: 1,
        priceType: "one_time",
        source: "fixture_synthetic",
      },
      {
        instructorSlug: "instructor-a",
        mentorshipType: "one-on-one",
        offerToken: "unknownTokenX",
        checkedAt: "2026-12-18T12:00:00Z",
        status: "available",
        quantityRemaining: 1,
        source: "fixture_synthetic",
      },
    ];
    const result = runWebhookInventoryShadow(
      makeInput({ publicAvailability: snapshots }),
    );
    const row = result.publicAvailability.rows[0];
    expect(row.flags).toEqual(
      expect.arrayContaining([
        "public_checkout_remaining_drift",
        "public_checkout_status_mismatch",
      ]),
    );
    expect(result.publicAvailability.unmatched[0].flags).toContain(
      "public_checkout_unmatched_offer",
    );
  });

  it("keeps email audit output PII-minimized and flags conflicts/unparsed/skipped rows", () => {
    const report = auditPurchaseEmails({
      emails: [
        {
          resendEmailId: "email-1",
          receivedAt: "2026-12-18T12:00:00Z",
          subject: "New purchase for 'Instructor A - 1-on-1'",
          parseOutcome: "parsed",
          offerTitle: "Instructor A - 1-on-1",
          purchaseType: "one-on-one",
          instructorName: "Instructor A",
          studentEmailHash: "hash_secret_student",
          kajabiPurchaseId: "PUR-1",
          kajabiContactId: "C-1",
        },
        {
          resendEmailId: "email-2",
          receivedAt: "2026-12-18T12:00:01Z",
          subject: "New purchase for 'Instructor A - 1-on-1'",
          parseOutcome: "parsed",
          offerTitle: "Instructor A - 1-on-1",
          purchaseType: "one-on-one",
          instructorName: "Instructor A",
          kajabiPurchaseId: "PUR-1",
          conflictWithEmailId: "email-1",
        },
        {
          resendEmailId: "email-3",
          receivedAt: "2026-12-18T12:00:02Z",
          subject: "Odd confirmation",
          parseOutcome: "skipped_no_match",
        },
      ],
      purchaseRecords: [
        {
          identityKey: "txn:tx-1",
          aliases: ["txn:tx-1"],
          target: "instructor-a|one-on-one",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          transactionId: "tx-1",
          kajabiPurchaseId: "PUR-1",
          quantity: 1,
          soldUnits: 1,
          status: "active",
          appliedEventIds: ["e1"],
          rawEventTypes: ["purchase.created"],
        },
      ],
    });
    expect(report.rows.map((row) => row.resendEmailId)).toEqual([
      "email-1",
      "email-2",
      "email-3",
    ]);
    expect(report.rows[0].matchStatus).toBe("matched");
    expect(report.rows[0].flags).toEqual(
      expect.arrayContaining([
        "duplicate_email_purchase_id",
        "email_conflict_duplicate_purchase_id",
      ]),
    );
    expect(report.rows[1].flags).toContain("email_conflict_marker_present");
    expect(report.rows[2].matchStatus).toBe("skipped");
    expect(report.rows[2].flags).toContain("email_unparseable_or_skipped");
    expect(JSON.stringify(report)).not.toContain("hash_secret_student");
  });
});

describe("refresh review regression coverage", () => {
  it("excludes stored-limit snapshots effective after asOf before choosing a limit", () => {
    const base = makeInput({});
    const resolution = resolveOfferMappings(base);
    const resolved = resolveStoredLimits(
      base.instructors,
      [
        {
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          storedLimit: 2,
          source: "fixture_synthetic",
          effectiveAt: "2026-12-10T00:00:00Z",
        },
        {
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          storedLimit: 5,
          source: "manual_config_snapshot",
          effectiveAt: "2026-12-20T00:00:00Z",
        },
      ],
      resolution,
      "2026-12-15T00:00:00Z",
    );
    expect(
      resolved.byTarget.get(targetKey("instructor-a", "one-on-one"))
        ?.storedLimit,
    ).toBe(2);
    expect(resolved.flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "instructor-a|one-on-one",
          flag: "stored_limit_future_snapshot",
        }),
      ]),
    );

    const result = runWebhookInventoryShadow(
      makeInput({
        asOf: "2026-12-15T00:00:00Z",
        instructors: [
          {
            slug: "instructor-a",
            storedLimit: 2,
            platformSpots: 3,
            platformVisible: true,
          },
        ],
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 2,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
          },
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 5,
            source: "manual_config_snapshot",
            effectiveAt: "2026-12-20T00:00:00Z",
          },
        ],
        events: [
          {
            kind: "purchase",
            eventId: "future-limit-p1",
            offerRef: "tokenAAA",
            transactionId: "tx-future-limit",
            quantity: 2,
          },
        ],
      }),
    );
    const target = targetFor(result, "instructor-a");
    expect(target.storedLimit).toBe(2);
    expect(target.sold).toBe(2);
    expect(target.remaining).toBe(0);
    expect(target.platformSpots).toBe(3);
    // A leaked future limit of 5 would imply remaining 3 and drift 0 (hidden).
    expect(target.drift).toBe(3);
    expect(
      result.alerts.some(
        (alert) =>
          alert.alertType === "kajabi_inventory_drift" &&
          alert.instructorSlug === "instructor-a",
      ),
    ).toBe(true);
  });

  it("does not add aliases from rejected duplicate purchases", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        events: [
          {
            kind: "purchase",
            eventId: "alias-p1",
            offerRef: "tokenAAA",
            transactionId: "tx-alias-1",
            quantity: 1,
          },
          {
            kind: "purchase",
            eventId: "alias-p2-rejected",
            offerRef: "tokenAAA",
            transactionId: "tx-alias-1",
            paymentTransactionId: "pay-alias-rejected",
            quantity: 2,
            rawEventType: "payment.succeeded",
          },
          {
            kind: "refund",
            eventId: "alias-refund",
            refundId: "rf-alias-1",
            offerRef: "tokenAAA",
            paymentTransactionId: "pay-alias-rejected",
            refundType: "full",
            quantity: 1,
          },
        ],
      }),
    );
    expect(outcomeFor(result, "alias-p1").status).toBe("applied");
    expect(outcomeFor(result, "alias-p2-rejected")).toMatchObject({
      status: "conflict_ignored",
    });
    expect(outcomeFor(result, "alias-p2-rejected").flags).toContain(
      "duplicate_purchase_quantity_mismatch",
    );
    expect(outcomeFor(result, "alias-refund")).toMatchObject({
      status: "orphan_flagged",
    });
    expect(outcomeFor(result, "alias-refund").flags).toContain("orphan_refund");
    expect(targetFor(result, "instructor-a").sold).toBe(1);
    expect(result.ledger.purchaseRecords[0]?.aliases).not.toContain(
      "pay:pay-alias-rejected",
    );
  });

  it("registers a late subscription id and uses it for renewals and cancellation", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        crosswalks: [
          {
            kajabiOfferId: "9000000903",
            publicOfferToken: "tokenAAA",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            billingModel: "subscription",
            verification: "synthetic_fixture",
          },
        ],
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 2,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000903",
          },
        ],
        events: [
          {
            kind: "purchase",
            eventId: "late-sub-p1",
            offerRef: "tokenAAA",
            transactionId: "tx-late-sub-1",
            rawEventType: "purchase.created",
          },
          {
            kind: "purchase",
            eventId: "late-sub-p2",
            offerRef: "tokenAAA",
            transactionId: "tx-late-sub-1",
            subscriptionId: "sub-late-1",
            rawEventType: "payment.succeeded",
          },
          {
            kind: "purchase",
            eventId: "late-sub-renewal",
            offerRef: "tokenAAA",
            transactionId: "tx-late-sub-2",
            subscriptionId: "sub-late-1",
            isRenewal: true,
            rawEventType: "payment.succeeded",
          },
          {
            kind: "cancel",
            eventId: "late-sub-cancel",
            cancelId: "cancel-late-sub-1",
            subscriptionId: "sub-late-1",
            source: "manual_admin",
          },
        ],
      }),
    );
    expect(outcomeFor(result, "late-sub-p1").status).toBe("applied");
    const lateDuplicate = outcomeFor(result, "late-sub-p2");
    expect(lateDuplicate.status).toBe("duplicate_ignored");
    expect(lateDuplicate.flags).not.toContain(
      "duplicate_purchase_subscription_mismatch",
    );
    expect(outcomeFor(result, "late-sub-renewal")).toMatchObject({
      status: "applied_no_change",
      simulatedPlatformAction: "would_skip_renewal",
    });
    expect(outcomeFor(result, "late-sub-renewal").flags).toContain(
      "subscription_renewal_collapsed",
    );
    expect(outcomeFor(result, "late-sub-cancel")).toMatchObject({
      status: "applied",
    });
    expect(outcomeFor(result, "late-sub-cancel").flags).toContain(
      "cancel_released_seat",
    );
    expect(
      result.ledger.purchaseRecords.find(
        (purchase) => purchase.transactionId === "tx-late-sub-1",
      )?.subscriptionId,
    ).toBe("sub-late-1");
    const target = targetFor(result, "instructor-a");
    expect(target.sold).toBe(0);
    expect(target.activeSubscriptionIds).toEqual([]);
  });

  it("flags oversold when a subscription purchase arrives without subscriptionId", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        instructors: [
          {
            slug: "instructor-a",
            storedLimit: 0,
            platformSpots: 0,
            platformVisible: true,
            publicOfferLinks: [
              {
                mentorshipType: "one-on-one",
                url: "https://home.huckleberry.art/offers/tokenAAA/checkout",
                billingModel: "subscription",
              },
            ],
          },
        ],
        crosswalks: [
          {
            kajabiOfferId: "9000000903",
            publicOfferToken: "tokenAAA",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            billingModel: "subscription",
            verification: "synthetic_fixture",
          },
        ],
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 0,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000903",
          },
        ],
        events: [
          {
            kind: "purchase",
            eventId: "oversold-missing-sub",
            offerRef: "tokenAAA",
            transactionId: "tx-oversold-missing-sub",
            rawEventType: "purchase.created",
          },
        ],
      }),
    );
    const outcome = outcomeFor(result, "oversold-missing-sub");
    expect(outcome).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_reject_insufficient",
      soldBefore: 0,
      soldAfter: 1,
      remainingAfter: -1,
    });
    expect(outcome.flags).toEqual(
      expect.arrayContaining([
        "subscription_missing_subscription_id",
        "oversold_beyond_limit",
        "webhook_would_reject_insufficient_inventory",
      ]),
    );
    const target = targetFor(result, "instructor-a");
    expect(target.sold).toBe(1);
    expect(target.storedLimit).toBe(0);
  });

  it("releases the active seat for renewal-linked cancellation but not renewal refund", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        crosswalks: [
          {
            kajabiOfferId: "9000000903",
            publicOfferToken: "tokenAAA",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            billingModel: "subscription",
            verification: "synthetic_fixture",
          },
        ],
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 2,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000903",
          },
        ],
        events: [
          {
            kind: "purchase",
            eventId: "renewal-cancel-p1",
            offerRef: "tokenAAA",
            transactionId: "tx-renewal-cancel-1",
            subscriptionId: "sub-renewal-cancel",
            rawEventType: "purchase.created",
          },
          {
            kind: "purchase",
            eventId: "renewal-cancel-p2",
            offerRef: "tokenAAA",
            transactionId: "tx-renewal-cancel-2",
            subscriptionId: "sub-renewal-cancel",
            isRenewal: true,
            rawEventType: "payment.succeeded",
          },
          {
            kind: "refund",
            eventId: "renewal-refund",
            refundId: "rf-renewal-1",
            offerRef: "tokenAAA",
            transactionId: "tx-renewal-cancel-2",
            subscriptionId: "sub-renewal-cancel",
            refundType: "full",
            quantity: 1,
          },
          {
            kind: "cancel",
            eventId: "renewal-cancel",
            cancelId: "cancel-renewal-1",
            offerRef: "tokenAAA",
            transactionId: "tx-renewal-cancel-2",
            subscriptionId: "sub-renewal-cancel",
            quantity: 1,
            source: "manual_admin",
          },
        ],
      }),
    );
    expect(outcomeFor(result, "renewal-cancel-p2").status).toBe(
      "applied_no_change",
    );
    const renewalRefund = outcomeFor(result, "renewal-refund");
    expect(renewalRefund).toMatchObject({
      status: "flagged_no_change",
      soldAfter: 1,
    });
    expect(renewalRefund.flags).toContain("refund_non_seat_transaction");

    const renewalCancel = outcomeFor(result, "renewal-cancel");
    expect(renewalCancel).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_increment",
      soldBefore: 1,
      soldAfter: 0,
    });
    expect(renewalCancel.flags).toContain("cancel_released_seat");
    const target = targetFor(result, "instructor-a");
    expect(target.sold).toBe(0);
    expect(target.activeSubscriptionIds).toEqual([]);
  });

  it("reconciles negative sold corrections so later refunds cannot make sold negative", () => {
    const zeroResult = runWebhookInventoryShadow(
      makeInput({
        events: [
          {
            kind: "purchase",
            eventId: "neg-corr-p1",
            offerRef: "tokenAAA",
            transactionId: "tx-neg-corr-1",
            quantity: 1,
          },
          {
            kind: "sold_correction",
            eventId: "neg-corr-c1",
            correctionId: "corr-neg-1",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            soldDelta: -1,
          },
          {
            kind: "refund",
            eventId: "neg-corr-r1",
            refundId: "rf-neg-corr-1",
            offerRef: "tokenAAA",
            transactionId: "tx-neg-corr-1",
            refundType: "full",
            quantity: 1,
          },
        ],
      }),
    );
    expect(outcomeFor(zeroResult, "neg-corr-c1").status).toBe("applied");
    const zeroRefund = outcomeFor(zeroResult, "neg-corr-r1");
    expect(zeroRefund).toMatchObject({
      status: "applied_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      soldBefore: 0,
      soldAfter: 0,
      quantity: 0,
    });
    expect(zeroRefund.flags).toEqual(
      expect.arrayContaining([
        "refund_matched_to_purchase",
        "manual_sold_correction_reconciled",
        "release_clamped_to_available_sold",
      ]),
    );
    const zeroTarget = targetFor(zeroResult, "instructor-a");
    expect(zeroTarget.sold).toBe(0);
    expect(zeroTarget.remaining).toBe(2);
    expect(
      zeroResult.ledger.purchaseRecords.find(
        (purchase) => purchase.transactionId === "tx-neg-corr-1",
      ),
    ).toMatchObject({ soldUnits: 0, status: "refunded" });

    const partialResult = runWebhookInventoryShadow(
      makeInput({
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 3,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
          },
        ],
        events: [
          {
            kind: "purchase",
            eventId: "neg-corr-p2",
            offerRef: "tokenAAA",
            transactionId: "tx-neg-corr-2",
            quantity: 2,
          },
          {
            kind: "sold_correction",
            eventId: "neg-corr-c2",
            correctionId: "corr-neg-2",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            soldDelta: -1,
          },
          {
            kind: "refund",
            eventId: "neg-corr-r2",
            refundId: "rf-neg-corr-2",
            offerRef: "tokenAAA",
            transactionId: "tx-neg-corr-2",
            refundType: "full",
            quantity: 2,
          },
        ],
      }),
    );
    const partialRefund = outcomeFor(partialResult, "neg-corr-r2");
    expect(partialRefund).toMatchObject({
      status: "applied",
      soldBefore: 1,
      soldAfter: 0,
      quantity: 1,
    });
    expect(partialRefund.flags).toEqual(
      expect.arrayContaining([
        "manual_sold_correction_reconciled",
        "release_clamped_to_available_sold",
      ]),
    );
    const partialTarget = targetFor(partialResult, "instructor-a");
    expect(partialTarget.sold).toBe(0);
    expect(partialTarget.remaining).toBe(3);
    expect(partialTarget.remaining).toBeLessThanOrEqual(3);
  });

  it("compares each distinct active offer checkout instead of hiding one", () => {
    const twoOfferInput = makeInput({
      asOf: "2026-12-18T13:00:00Z",
      crosswalks: [
        {
          kajabiOfferId: "9000000901",
          publicOfferToken: "tokenAAA",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
        {
          kajabiOfferId: "9000000902",
          publicOfferToken: "tokenBBB",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
      ],
      publicAvailability: [
        {
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          offerToken: "tokenAAA",
          checkedAt: "2026-12-18T12:00:00Z",
          status: "available",
          quantityRemaining: 1,
          priceType: "one_time",
          source: "fixture_synthetic",
        },
        {
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          offerToken: "tokenBBB",
          checkedAt: "2026-12-18T12:05:00Z",
          status: "available",
          quantityRemaining: 2,
          priceType: "one_time",
          source: "fixture_synthetic",
        },
      ],
    });
    const twoOfferResult = runWebhookInventoryShadow(twoOfferInput);
    const twoOfferRows = twoOfferResult.publicAvailability.rows.filter(
      (row) => row.instructorSlug === "instructor-a",
    );
    expect(twoOfferRows.map((row) => row.offerToken).sort()).toEqual([
      "tokenAAA",
      "tokenBBB",
    ]);
    expect(
      twoOfferRows.find((row) => row.offerToken === "tokenAAA")?.flags,
    ).toEqual(
      expect.arrayContaining(["public_checkout_remaining_drift"]),
    );
    expect(
      twoOfferRows.find((row) => row.offerToken === "tokenBBB")?.flags,
    ).not.toContain("public_checkout_remaining_drift");
    expect(twoOfferResult.publicAvailability.coverage).toMatchObject({
      expectedTargets: 1,
      matched: 1,
      drift: 1,
    });
    expect(
      twoOfferResult.alerts.some(
        (alert) =>
          alert.alertType === "kajabi_public_checkout_drift" &&
          alert.publicOfferToken === "tokenAAA",
      ),
    ).toBe(true);

    const sameOfferInput = makeInput({
      asOf: "2026-12-18T13:00:00Z",
      publicAvailability: [
        {
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          offerToken: "tokenAAA",
          checkedAt: "2026-12-18T12:00:00Z",
          status: "available",
          quantityRemaining: 1,
          priceType: "one_time",
          source: "fixture_synthetic",
        },
        {
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          offerToken: "tokenAAA",
          checkedAt: "2026-12-18T12:05:00Z",
          status: "available",
          quantityRemaining: 2,
          priceType: "one_time",
          source: "fixture_synthetic",
        },
      ],
    });
    const sameOfferResult = runWebhookInventoryShadow(sameOfferInput);
    const sameOfferRows = sameOfferResult.publicAvailability.rows.filter(
      (row) => row.instructorSlug === "instructor-a",
    );
    expect(sameOfferRows).toHaveLength(1);
    expect(sameOfferRows[0]?.flags).toContain(
      "public_checkout_superseded_snapshot",
    );
    expect(sameOfferRows[0]?.flags).not.toContain(
      "public_checkout_remaining_drift",
    );
  });

  it("warns when a stored-limit target is outside the instructor roster", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 2,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
          },
          {
            instructorSlug: "ghost-instructor",
            mentorshipType: "one-on-one",
            storedLimit: 2,
            source: "manual_config_snapshot",
            effectiveAt: "2026-12-10T00:00:00Z",
          },
        ],
      }),
    );
    expect(result.storedLimitCoverage.flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "ghost-instructor|one-on-one",
          flag: "stored_limit_target_not_in_roster",
        }),
      ]),
    );
  });

  it("keeps a late renewal-only subscription unresolved so a later purchase establishes the seat", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        crosswalks: [
          {
            kajabiOfferId: "9000000903",
            publicOfferToken: "tokenAAA",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            billingModel: "subscription",
            verification: "synthetic_fixture",
          },
        ],
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 2,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000903",
          },
        ],
        events: [
          {
            kind: "purchase",
            eventId: "late-renew-only",
            offerRef: "tokenAAA",
            transactionId: "tx-late-renew-only",
            isRenewal: true,
            rawEventType: "payment.succeeded",
          },
          {
            kind: "purchase",
            eventId: "late-renew-duplicate",
            offerRef: "tokenAAA",
            transactionId: "tx-late-renew-only",
            subscriptionId: "sub-late-renew",
            isRenewal: true,
            rawEventType: "payment.succeeded",
          },
          {
            kind: "purchase",
            eventId: "late-renew-initial",
            offerRef: "tokenAAA",
            transactionId: "tx-late-renew-initial",
            subscriptionId: "sub-late-renew",
            rawEventType: "purchase.created",
          },
          {
            kind: "purchase",
            eventId: "late-renew-next",
            offerRef: "tokenAAA",
            transactionId: "tx-late-renew-next",
            subscriptionId: "sub-late-renew",
            isRenewal: true,
            rawEventType: "payment.succeeded",
          },
        ],
      }),
    );
    expect(outcomeFor(result, "late-renew-only")).toMatchObject({
      status: "flagged_no_change",
      soldAfter: 0,
    });
    expect(outcomeFor(result, "late-renew-only").flags).toContain(
      "subscription_renewal_without_subscription_id",
    );
    expect(outcomeFor(result, "late-renew-duplicate").status).toBe(
      "duplicate_ignored",
    );
    const initial = outcomeFor(result, "late-renew-initial");
    expect(initial).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_decrement",
      soldBefore: 0,
      soldAfter: 1,
      quantity: 1,
    });
    expect(initial.flags).not.toContain(
      "subscription_after_cancel_requires_review",
    );
    const next = outcomeFor(result, "late-renew-next");
    expect(next).toMatchObject({
      status: "applied_no_change",
      simulatedPlatformAction: "would_skip_renewal",
      soldAfter: 1,
    });
    const target = targetFor(result, "instructor-a");
    expect(target.sold).toBe(1);
    expect(target.activeSubscriptionIds).toEqual(["sub-late-renew"]);
  });

  it("records cancellation of an unresolved subscription and blocks a later seat", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        crosswalks: [
          {
            kajabiOfferId: "9000000903",
            publicOfferToken: "tokenAAA",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            billingModel: "subscription",
            verification: "synthetic_fixture",
          },
        ],
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 2,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000903",
          },
        ],
        events: [
          {
            kind: "purchase",
            eventId: "cancel-unresolved-renewal",
            offerRef: "tokenAAA",
            transactionId: "tx-cancel-unresolved-renewal",
            isRenewal: true,
            rawEventType: "payment.succeeded",
          },
          {
            kind: "purchase",
            eventId: "cancel-unresolved-duplicate",
            offerRef: "tokenAAA",
            transactionId: "tx-cancel-unresolved-renewal",
            subscriptionId: "sub-cancel-unresolved",
            isRenewal: true,
            rawEventType: "payment.succeeded",
          },
          {
            kind: "cancel",
            eventId: "cancel-unresolved",
            cancelId: "cancel-unresolved-1",
            subscriptionId: "sub-cancel-unresolved",
            source: "manual_admin",
          },
          {
            kind: "purchase",
            eventId: "cancel-unresolved-later",
            offerRef: "tokenAAA",
            transactionId: "tx-cancel-unresolved-later",
            subscriptionId: "sub-cancel-unresolved",
            rawEventType: "purchase.created",
          },
        ],
      }),
    );
    expect(outcomeFor(result, "cancel-unresolved-renewal").status).toBe(
      "flagged_no_change",
    );
    expect(outcomeFor(result, "cancel-unresolved-duplicate").status).toBe(
      "duplicate_ignored",
    );
    const cancel = outcomeFor(result, "cancel-unresolved");
    expect(cancel).toMatchObject({
      status: "applied_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      soldAfter: 0,
    });
    expect(cancel.flags).toEqual(
      expect.arrayContaining([
        "cancel_matched_to_purchase",
        "subscription_canceled_without_active_seat",
      ]),
    );
    const later = outcomeFor(result, "cancel-unresolved-later");
    expect(later).toMatchObject({
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      soldBefore: 0,
      soldAfter: 0,
    });
    expect(later.flags).toContain(
      "subscription_after_cancel_requires_review",
    );
    const target = targetFor(result, "instructor-a");
    expect(target.sold).toBe(0);
    expect(target.activeSubscriptionIds).toEqual([]);
  });

  it("rejects cancellation when transaction and payment aliases point at different subscriptions", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        crosswalks: [
          {
            kajabiOfferId: "9000000903",
            publicOfferToken: "tokenAAA",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            billingModel: "subscription",
            verification: "synthetic_fixture",
          },
        ],
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 3,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000903",
          },
        ],
        events: [
          {
            kind: "purchase",
            eventId: "conflict-sub-a-initial",
            offerRef: "tokenAAA",
            transactionId: "tx-conflict-a-initial",
            subscriptionId: "sub-conflict-a",
            rawEventType: "purchase.created",
          },
          {
            kind: "purchase",
            eventId: "conflict-sub-a-renewal",
            offerRef: "tokenAAA",
            transactionId: "tx-conflict-a-renewal",
            subscriptionId: "sub-conflict-a",
            isRenewal: true,
            rawEventType: "payment.succeeded",
          },
          {
            kind: "purchase",
            eventId: "conflict-sub-b-initial",
            offerRef: "tokenAAA",
            transactionId: "tx-conflict-b-initial",
            subscriptionId: "sub-conflict-b",
            rawEventType: "purchase.created",
          },
          {
            kind: "purchase",
            eventId: "conflict-sub-b-renewal",
            offerRef: "tokenAAA",
            paymentTransactionId: "pay-conflict-b-renewal",
            subscriptionId: "sub-conflict-b",
            isRenewal: true,
            rawEventType: "payment.succeeded",
          },
          {
            kind: "cancel",
            eventId: "conflict-cancel",
            cancelId: "cancel-conflict-ids",
            transactionId: "tx-conflict-a-renewal",
            paymentTransactionId: "pay-conflict-b-renewal",
            quantity: 1,
            source: "manual_admin",
          },
        ],
      }),
    );
    const cancel = outcomeFor(result, "conflict-cancel");
    expect(cancel).toMatchObject({
      status: "conflict_ignored",
      simulatedPlatformAction: "would_skip_flagged",
    });
    expect(cancel.flags).toContain("ambiguous_purchase_identity");
    const target = targetFor(result, "instructor-a");
    expect(target.sold).toBe(2);
    expect(target.activeSubscriptionIds).toEqual([
      "sub-conflict-a",
      "sub-conflict-b",
    ]);
  });
});

describe("limit event effective-time guard", () => {
  it("ignores an older limit_set event when a newer snapshot is selected", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 5,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000901",
          },
        ],
        events: [
          {
            kind: "purchase",
            eventId: "p-old-limit",
            offerRef: "tokenAAA",
            transactionId: "tx-old-limit",
            quantity: 1,
            occurredAt: "2026-12-09T00:00:00Z",
          },
          {
            kind: "limit_set",
            eventId: "old-limit",
            adjustmentId: "adj-old-limit",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 2,
            occurredAt: "2026-12-01T00:00:00Z",
          },
          {
            kind: "limit_set",
            eventId: "old-limit-received",
            adjustmentId: "adj-old-limit-received",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 1,
            receivedAt: "2026-12-02T00:00:00Z",
          },
        ],
      }),
    );
    const target = targetFor(result, "instructor-a");
    expect(target).toMatchObject({
      storedLimit: 5,
      storedLimitSource: "fixture_synthetic",
      sold: 1,
      remaining: 4,
    });
    const old = outcomeFor(result, "old-limit");
    expect(old).toMatchObject({
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      remainingAfter: 4,
    });
    expect(old.flags).toContain("stale_limit_set_ignored");
    expect(old.flags).not.toContain("manual_limit_changed");
    const oldReceived = outcomeFor(result, "old-limit-received");
    expect(oldReceived).toMatchObject({
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      remainingAfter: 4,
    });
    expect(oldReceived.flags).toContain("stale_limit_set_ignored");
  });

  it("does not overwrite on equal effective timestamps regardless of source", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 5,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000901",
          },
        ],
        events: [
          {
            kind: "limit_set",
            eventId: "equal-limit-conflict",
            adjustmentId: "adj-equal-conflict",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 2,
            occurredAt: "2026-12-10T00:00:00Z",
          },
          {
            kind: "limit_set",
            eventId: "equal-limit-same",
            adjustmentId: "adj-equal-same",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 5,
            occurredAt: "2026-12-10T00:00:00Z",
          },
        ],
      }),
    );
    const conflict = outcomeFor(result, "equal-limit-conflict");
    expect(conflict).toMatchObject({
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      remainingAfter: 5,
    });
    expect(conflict.flags).toContain("limit_set_timestamp_conflict");
    const same = outcomeFor(result, "equal-limit-same");
    expect(same).toMatchObject({
      status: "applied_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      remainingAfter: 5,
    });
    expect(same.flags).toContain("limit_set_equal_timestamp_no_change");
    const target = targetFor(result, "instructor-a");
    expect(target).toMatchObject({
      storedLimit: 5,
      storedLimitSource: "fixture_synthetic",
      remaining: 5,
    });
  });

  it("orders by effective timestamp ahead of source and keeps events monotonic", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 4,
            source: "legacy_sql_snapshot",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000901",
          },
        ],
        events: [
          {
            kind: "limit_set",
            eventId: "older-manual-event",
            adjustmentId: "adj-older-manual",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 2,
            occurredAt: "2026-12-01T00:00:00Z",
          },
          {
            kind: "limit_set",
            eventId: "newer-manual-event",
            adjustmentId: "adj-newer-manual",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 7,
            occurredAt: "2026-12-11T00:00:00Z",
          },
          {
            kind: "limit_set",
            eventId: "out-of-order-stale-event",
            adjustmentId: "adj-out-of-order-stale",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 1,
            occurredAt: "2026-12-10T23:59:59Z",
          },
        ],
      }),
    );
    expect(outcomeFor(result, "older-manual-event")).toMatchObject({
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
    });
    expect(outcomeFor(result, "older-manual-event").flags).toContain(
      "stale_limit_set_ignored",
    );
    expect(outcomeFor(result, "newer-manual-event")).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_update_limit_state",
      remainingAfter: 7,
    });
    expect(outcomeFor(result, "out-of-order-stale-event")).toMatchObject({
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      remainingAfter: 7,
    });
    expect(outcomeFor(result, "out-of-order-stale-event").flags).toContain(
      "stale_limit_set_ignored",
    );
    const target = targetFor(result, "instructor-a");
    expect(target).toMatchObject({
      storedLimit: 7,
      storedLimitSource: "manual_config_snapshot",
      remaining: 7,
    });
  });

  it("accepts a dated limit event when the selected fallback limit has no timestamp", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        storedLimits: [],
        events: [
          {
            kind: "limit_set",
            eventId: "fallback-newer",
            adjustmentId: "adj-fallback-newer",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 4,
            occurredAt: "2026-12-10T00:00:00Z",
          },
          {
            kind: "limit_set",
            eventId: "fallback-older",
            adjustmentId: "adj-fallback-older",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 1,
            occurredAt: "2026-12-09T00:00:00Z",
          },
        ],
      }),
    );
    expect(outcomeFor(result, "fallback-newer")).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_update_limit_state",
      remainingAfter: 4,
    });
    expect(outcomeFor(result, "fallback-older")).toMatchObject({
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      remainingAfter: 4,
    });
    expect(outcomeFor(result, "fallback-older").flags).toContain(
      "stale_limit_set_ignored",
    );
    expect(targetFor(result, "instructor-a")).toMatchObject({
      storedLimit: 4,
      storedLimitSource: "manual_config_snapshot",
      remaining: 4,
    });
  });
});

describe("asOf event filtering", () => {
  it("excludes future dated events and preserves boundary and undated events", () => {
    const asOf = "2026-12-15T00:00:00Z";
    const result = runWebhookInventoryShadow(
      makeInput({
        asOf,
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 2,
            source: "fixture_synthetic",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000901",
          },
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 5,
            source: "manual_config_snapshot",
            effectiveAt: "2026-12-20T00:00:00Z",
            canonicalOfferId: "9000000901",
          },
        ],
        events: [
          {
            kind: "purchase",
            eventId: "boundary-purchase",
            offerRef: "tokenAAA",
            transactionId: "tx-boundary",
            quantity: 1,
            occurredAt: asOf,
          },
          {
            kind: "purchase",
            eventId: "undated-purchase",
            offerRef: "tokenAAA",
            transactionId: "tx-undated",
            quantity: 1,
          },
          {
            kind: "purchase",
            eventId: "future-purchase",
            offerRef: "tokenAAA",
            transactionId: "tx-future",
            quantity: 1,
            occurredAt: "2026-12-20T00:00:00Z",
          },
          {
            kind: "refund",
            eventId: "future-refund",
            refundId: "rf-future",
            offerRef: "tokenAAA",
            transactionId: "tx-boundary",
            refundType: "full",
            quantity: 1,
            receivedAt: "2026-12-20T00:00:00Z",
          },
          {
            kind: "limit_set",
            eventId: "future-limit",
            adjustmentId: "adj-future",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 5,
            occurredAt: "2026-12-20T00:00:00Z",
          },
        ],
      }),
    );
    const target = targetFor(result, "instructor-a");
    expect(target).toMatchObject({
      storedLimit: 2,
      storedLimitSource: "fixture_synthetic",
      sold: 2,
      remaining: 0,
    });
    expect(result.ledger.outcomes.map((o) => o.eventId)).toEqual([
      "boundary-purchase",
      "undated-purchase",
    ]);
    expect(result.ledger.auditTrailSummary.eventsProcessed).toBe(2);
    expect(outcomeFor(result, "boundary-purchase").status).toBe("applied");
    expect(outcomeFor(result, "undated-purchase").status).toBe("applied");
    expect(
      result.ledger.outcomes.some((o) => o.eventId === "future-purchase"),
    ).toBe(false);
    expect(
      result.ledger.outcomes.some((o) => o.eventId === "future-refund"),
    ).toBe(false);
    expect(
      result.ledger.outcomes.some((o) => o.eventId === "future-limit"),
    ).toBe(false);
    expect(
      result.ledger.purchaseRecords.some((r) => r.transactionId === "tx-future"),
    ).toBe(false);
    expect(result.storedLimitCoverage.flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "stored_limit_future_snapshot" }),
      ]),
    );
  });

  it("filters future emails by receivedAt against asOf and preserves boundary, undated and real unmatched emails", () => {
    const asOf = "2026-12-15T00:00:00Z";
    const baseEmail = {
      subject: "New purchase for 'Instructor A - 1-on-1'",
      parseOutcome: "parsed" as const,
      offerTitle: "Instructor A - 1-on-1",
      purchaseType: "one-on-one" as const,
      instructorName: "Instructor A",
    };
    const result = runWebhookInventoryShadow(
      makeInput({
        asOf,
        events: [
          {
            kind: "purchase",
            eventId: "boundary-email-purchase",
            offerRef: "tokenAAA",
            transactionId: "tx-boundary-email",
            kajabiPurchaseId: "PUR-BOUNDARY-EMAIL",
            quantity: 1,
            occurredAt: asOf,
          },
          {
            kind: "purchase",
            eventId: "undated-email-purchase",
            offerRef: "tokenAAA",
            transactionId: "tx-undated-email",
            kajabiPurchaseId: "PUR-UNDATED-EMAIL",
            quantity: 1,
          },
          {
            kind: "purchase",
            eventId: "future-email-purchase",
            offerRef: "tokenAAA",
            transactionId: "tx-future-email",
            kajabiPurchaseId: "PUR-FUTURE-EMAIL",
            quantity: 1,
            occurredAt: "2026-12-20T00:00:00Z",
          },
        ],
        purchaseEmails: [
          {
            ...baseEmail,
            resendEmailId: "email-boundary",
            receivedAt: asOf,
            kajabiPurchaseId: "PUR-BOUNDARY-EMAIL",
          },
          {
            ...baseEmail,
            resendEmailId: "email-undated",
            receivedAt: "",
            kajabiPurchaseId: "PUR-UNDATED-EMAIL",
          },
          {
            ...baseEmail,
            resendEmailId: "email-future",
            receivedAt: "2026-12-20T00:00:01Z",
            kajabiPurchaseId: "PUR-FUTURE-EMAIL",
          },
          {
            ...baseEmail,
            resendEmailId: "email-real-unmatched",
            receivedAt: "2026-12-14T00:00:00Z",
            kajabiPurchaseId: "PUR-REAL-UNMATCHED",
          },
        ],
      }),
    );
    expect(result.emailAudit.totalEmails).toBe(3);
    expect(result.emailAudit.rows.map((row) => row.resendEmailId)).toEqual([
      "email-boundary",
      "email-undated",
      "email-real-unmatched",
    ]);
    const boundaryRow = result.emailAudit.rows[0];
    expect(boundaryRow).toMatchObject({
      matchStatus: "matched",
      matchedTarget: "instructor-a|one-on-one",
      matchedPurchaseStatus: "active",
    });
    expect(boundaryRow.flags).not.toContain("email_unmatched_purchase_id");
    const undatedRow = result.emailAudit.rows[1];
    expect(undatedRow).toMatchObject({
      matchStatus: "matched",
      matchedTarget: "instructor-a|one-on-one",
      matchedPurchaseStatus: "active",
    });
    expect(undatedRow.flags).not.toContain("email_unmatched_purchase_id");
    const unmatchedRow = result.emailAudit.rows[2];
    expect(unmatchedRow).toMatchObject({
      matchStatus: "unmatched",
      matchedTarget: null,
    });
    expect(unmatchedRow.flags).toContain("email_unmatched_purchase_id");
    expect(
      result.emailAudit.rows.some((row) => row.resendEmailId === "email-future"),
    ).toBe(false);
    expect(
      result.alerts.some(
        (alert) =>
          alert.alertType === "kajabi_email_audit_exception" &&
          alert.evidenceRefs.includes("resend-email:email-future"),
      ),
    ).toBe(false);
    expect(
      result.alerts.some(
        (alert) =>
          alert.alertType === "kajabi_email_audit_exception" &&
          alert.evidenceRefs.includes("resend-email:email-real-unmatched"),
      ),
    ).toBe(true);
  });
});

describe("stored-limit A snapshot metadata and capacity adjustments", () => {
  it("validates strict ISO effectiveAt and approval metadata, and surfaces version/actor/approval", () => {
    const base = makeInput({});
    const resolution = resolveOfferMappings(base);
    const resolved = resolveStoredLimits(
      base.instructors,
      [
        {
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          storedLimit: 4,
          source: "manual_config_snapshot",
          effectiveAt: "2026-12-10T00:00:00Z",
          canonicalOfferId: "9000000901",
          version: "snapshot-v2",
          actorRef: "admin:operator-1",
          approvalRef: "approval-42",
          approvedBy: "approver:operator-2",
          approvedAt: "2026-12-09T23:00:00Z",
        },
        {
          instructorSlug: "instructor-a",
          mentorshipType: "group",
          storedLimit: 2,
          source: "fixture_synthetic",
          effectiveAt: "2026-12-10",
        },
        {
          instructorSlug: "ghost-instructor",
          mentorshipType: "one-on-one",
          storedLimit: 2,
          source: "manual_config_snapshot",
          effectiveAt: "2026-12-10T00:00:00Z",
          approvedAt: "not-a-date",
        },
      ],
      resolution,
    );
    expect(
      resolved.byTarget.get(targetKey("instructor-a", "one-on-one")),
    ).toMatchObject({
      storedLimit: 4,
      version: "snapshot-v2",
      actorRef: "admin:operator-1",
      approvalRef: "approval-42",
      effectiveAt: "2026-12-10T00:00:00Z",
    });
    expect(resolved.flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "instructor-a|group",
          flag: "stored_limit_invalid_effective_at",
        }),
        expect.objectContaining({
          target: "ghost-instructor|one-on-one",
          flag: "stored_limit_invalid_metadata",
        }),
      ]),
    );
  });

  it("fails closed on canonical offer mismatch or non-numeric canonicalOfferId", () => {
    const base = makeInput({});
    const resolution = resolveOfferMappings(base);
    const resolved = resolveStoredLimits(
      base.instructors,
      [
        {
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          storedLimit: 3,
          source: "manual_config_snapshot",
          effectiveAt: "2026-12-10T00:00:00Z",
          canonicalOfferId: "wrong-id",
        },
      ],
      resolution,
    );
    const entry = resolved.byTarget.get(targetKey("instructor-a", "one-on-one"));
    expect(entry?.storedLimit).toBeNull();
    expect(resolved.flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "stored_limit_invalid_canonical_offer_id" }),
        expect.objectContaining({ flag: "stored_limit_offer_mismatch" }),
      ]),
    );
    expect(resolved.resolvedCount).toBe(0);
    expect(resolved.missingCount).toBe(1);
  });

  it("applies effective-dated capacity adjustments for holds, releases and manual edits idempotently", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        events: [
          {
            kind: "purchase",
            eventId: "adj-purchase",
            offerRef: "tokenAAA",
            transactionId: "tx-adj-1",
            quantity: 1,
            occurredAt: "2026-12-11T00:00:00Z",
          },
          {
            kind: "capacity_adjustment",
            eventId: "adj-hold",
            capacityAdjustmentId: "cap-1",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: -1,
            adjustmentKind: "platform_hold",
            occurredAt: "2026-12-11T01:00:00Z",
          },
          {
            kind: "capacity_adjustment",
            eventId: "adj-hold-dup",
            capacityAdjustmentId: "cap-1",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: -1,
            adjustmentKind: "platform_hold",
            occurredAt: "2026-12-11T01:00:00Z",
          },
          {
            kind: "capacity_adjustment",
            eventId: "adj-hold-conflict",
            capacityAdjustmentId: "cap-1",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: -2,
            adjustmentKind: "platform_hold",
            occurredAt: "2026-12-11T01:00:00Z",
          },
          {
            kind: "capacity_adjustment",
            eventId: "adj-manual",
            capacityAdjustmentId: "cap-2",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: 2,
            adjustmentKind: "manual_edit",
            actorRef: "admin:test",
            reason: "fixture capacity correction",
            approvalRef: "fixture-approval",
            occurredAt: "2026-12-12T00:00:00Z",
          },
          {
            kind: "capacity_adjustment",
            eventId: "adj-seat-release",
            capacityAdjustmentId: "cap-3",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: 1,
            adjustmentKind: "seat_release",
            occurredAt: "2026-12-13T00:00:00Z",
          },
          {
            kind: "capacity_adjustment",
            eventId: "adj-stale",
            capacityAdjustmentId: "cap-stale",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: -1,
            adjustmentKind: "platform_hold",
            occurredAt: "2026-12-01T00:00:00Z",
          },
          {
            kind: "capacity_adjustment",
            eventId: "adj-zero",
            capacityAdjustmentId: "cap-zero",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: 0,
            adjustmentKind: "platform_hold",
            occurredAt: "2026-12-13T01:00:00Z",
          },
          {
            kind: "capacity_adjustment",
            eventId: "adj-manual-no-actor",
            capacityAdjustmentId: "cap-no-actor",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: -1,
            adjustmentKind: "manual_adjustment",
            reason: "missing actor",
            occurredAt: "2026-12-13T02:00:00Z",
          },
        ],
      }),
    );
    expect(outcomeFor(result, "adj-hold")).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_update_adjustment_state",
      soldAfter: 1,
      remainingAfter: 0,
    });
    expect(outcomeFor(result, "adj-hold-dup")).toMatchObject({
      status: "duplicate_ignored",
      simulatedPlatformAction: "would_skip_duplicate",
    });
    expect(outcomeFor(result, "adj-hold-dup").flags).toContain(
      "duplicate_capacity_adjustment_id_ignored",
    );
    expect(outcomeFor(result, "adj-hold-conflict").status).toBe(
      "conflict_ignored",
    );
    expect(outcomeFor(result, "adj-hold-conflict").flags).toContain(
      "capacity_adjustment_id_payload_conflict",
    );
    expect(outcomeFor(result, "adj-manual").remainingAfter).toBe(2);
    expect(outcomeFor(result, "adj-seat-release").remainingAfter).toBe(3);
    expect(outcomeFor(result, "adj-stale")).toMatchObject({
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
    });
    expect(outcomeFor(result, "adj-stale").flags).toContain(
      "stale_capacity_adjustment_ignored",
    );
    expect(outcomeFor(result, "adj-zero").status).toBe("rejected_invalid");
    expect(outcomeFor(result, "adj-zero").flags).toContain(
      "invalid_capacity_adjustment",
    );
    expect(outcomeFor(result, "adj-manual-no-actor").status).toBe(
      "rejected_invalid",
    );
    expect(outcomeFor(result, "adj-manual-no-actor").flags).toContain(
      "manual_capacity_adjustment_requires_actor_and_reason",
    );
    const target = targetFor(result, "instructor-a");
    expect(target).toMatchObject({
      storedLimit: 2,
      sold: 1,
      capacityAdjustment: 2,
      remaining: 3,
    });
  });

  it("filters future capacity adjustments by asOf and flags oversold when adjustments consume capacity", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        asOf: "2026-12-15T00:00:00Z",
        events: [
          {
            kind: "capacity_adjustment",
            eventId: "adj-available",
            capacityAdjustmentId: "cap-available",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: -3,
            adjustmentKind: "platform_native_checkout",
            occurredAt: "2026-12-12T00:00:00Z",
          },
          {
            kind: "capacity_adjustment",
            eventId: "adj-future",
            capacityAdjustmentId: "cap-future",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: 1,
            adjustmentKind: "hold_release",
            occurredAt: "2026-12-20T00:00:00Z",
          },
        ],
      }),
    );
    expect(outcomeFor(result, "adj-available").status).toBe("applied");
    expect(outcomeFor(result, "adj-available").flags).toContain(
      "oversold_beyond_limit",
    );
    expect(
      result.ledger.outcomes.some((outcome) => outcome.eventId === "adj-future"),
    ).toBe(false);
    expect(targetFor(result, "instructor-a")).toMatchObject({
      capacityAdjustment: -3,
      remaining: -1,
    });
  });

  it("accepts a capacity snapshot naming any active offer in a multi-offer target pool", () => {
    const base = makeInput({
      crosswalks: [
        {
          kajabiOfferId: "9000000901",
          publicOfferToken: "tokenAAA",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
        {
          kajabiOfferId: "9000000902",
          publicOfferToken: "tokenBBB",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
      ],
    });
    const resolution = resolveOfferMappings(base);
    const resolved = resolveStoredLimits(
      base.instructors,
      [
        {
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          storedLimit: 2,
          source: "manual_config_snapshot",
          effectiveAt: "2026-12-10T00:00:00Z",
          canonicalOfferId: "9000000902",
        },
      ],
      resolution,
    );
    expect(
      resolved.byTarget.get(targetKey("instructor-a", "one-on-one"))
        ?.storedLimit,
    ).toBe(2);
    expect(
      resolved.flags.some((flag) => flag.flag === "stored_limit_offer_mismatch"),
    ).toBe(false);
  });

  it("keeps outstanding holds independent of replay order and clears superseded approval metadata", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        storedLimits: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            storedLimit: 2,
            source: "manual_config_snapshot",
            effectiveAt: "2026-12-10T00:00:00Z",
            canonicalOfferId: "9000000901",
            version: "snapshot-v1",
            actorRef: "admin:old",
            approvalRef: "approval-old",
          },
        ],
        events: [
          {
            kind: "limit_set",
            eventId: "limit-before-hold-replay",
            adjustmentId: "adj-limit-new",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            newLimit: 4,
            actorRef: "admin:new",
            occurredAt: "2026-12-12T00:00:00Z",
          },
          {
            kind: "capacity_adjustment",
            eventId: "hold-out-of-order",
            capacityAdjustmentId: "hold-out-of-order",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: -1,
            adjustmentKind: "platform_hold",
            occurredAt: "2026-12-11T00:00:00Z",
          },
        ],
      }),
    );
    expect(outcomeFor(result, "limit-before-hold-replay").status).toBe("applied");
    expect(outcomeFor(result, "hold-out-of-order")).toMatchObject({
      status: "applied",
      remainingAfter: 3,
    });
    expect(targetFor(result, "instructor-a")).toMatchObject({
      storedLimit: 4,
      capacityAdjustment: -1,
      remaining: 3,
      storedLimitActorRef: "admin:new",
      storedLimitVersion: null,
      storedLimitApprovalRef: null,
    });
  });
});

describe("public availability asOf cutoff", () => {
  it("filters future checkout snapshots before selecting the latest snapshot", () => {
    const result = runWebhookInventoryShadow(
      makeInput({
        asOf: "2026-12-15T00:00:00Z",
        publicAvailability: [
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            offerToken: "tokenAAA",
            checkedAt: "2026-12-14T00:00:00Z",
            status: "available",
            quantityRemaining: 1,
            priceType: "one_time",
            source: "fixture_synthetic",
          },
          {
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            offerToken: "tokenAAA",
            checkedAt: "2026-12-20T00:00:00Z",
            status: "sold_out",
            quantityRemaining: 0,
            priceType: "one_time",
            source: "fixture_synthetic",
          },
        ],
      }),
    );
    const row = result.publicAvailability.rows[0];
    expect(row.checkedAt).toBe("2026-12-14T00:00:00Z");
    expect(row.publicRemaining).toBe(1);
    expect(row.flags).not.toContain("public_checkout_future_timestamp");
    expect(
      result.publicAvailability.rows.some(
        (candidate) => candidate.checkedAt === "2026-12-20T00:00:00Z",
      ),
    ).toBe(false);
  });
});

describe("capacity adjustment oversold checks", () => {
  it("uses adjusted remaining spots rather than raw sold vs storedLimit", (): void => {
    const result = runWebhookInventoryShadow(
      makeInput({
        events: [
          {
            kind: "capacity_adjustment",
            eventId: "adj-plus-2",
            capacityAdjustmentId: "adj-plus-2",
            instructorSlug: "instructor-a",
            mentorshipType: "one-on-one",
            delta: 2,
            adjustmentKind: "hold_release",
            occurredAt: "2026-12-11T00:00:00Z",
          },
          ...[1, 2, 3, 4, 5].map((n) => ({
            kind: "purchase" as const,
            eventId: `adj-p-${n}`,
            offerRef: "tokenAAA",
            transactionId: `tx-adj-${n}`,
            quantity: 1,
            occurredAt: `2026-12-12T0${n}:00:00Z`,
          })),
        ],
      }),
    );
    expect(outcomeFor(result, "adj-p-3")).toMatchObject({
      status: "applied",
      simulatedPlatformAction: "would_decrement",
      soldAfter: 3,
      remainingAfter: 1,
    });
    expect(outcomeFor(result, "adj-p-3").flags).not.toContain(
      "oversold_beyond_limit",
    );
    expect(outcomeFor(result, "adj-p-4")).toMatchObject({
      remainingAfter: 0,
    });
    expect(outcomeFor(result, "adj-p-5")).toMatchObject({
      simulatedPlatformAction: "would_reject_insufficient",
      soldAfter: 5,
      remainingAfter: -1,
    });
    expect(outcomeFor(result, "adj-p-5").flags).toContain(
      "oversold_beyond_limit",
    );
  });
});
