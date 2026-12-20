import { describe, expect, it } from "vitest";
import {
  ALERT_SCHEMA,
  SHADOW_POLICY_DEFAULTS,
  ShadowInputError,
  classifyEvent,
  normalizeShadowEvent,
  revenueBucketFor,
  runShadowWindow,
  type Classification,
} from "../../scripts/checkout-failure-shadow/classifier";
import {
  burstOutageEvents,
  classificationFixtures,
  credentialFieldEvent,
  crossCustomerDeclineBurstEvents,
  distinctOrderDeclineBurstEvents,
  duplicateDeliveryPair,
  emailInEventTypeEvent,
  liveDataEvent,
  livemodeStringEvent,
  lowValueMixedCurrencyDuplicateEvents,
  mixedCurrencyEvents,
  oversizedEvent,
  panInMessageEvent,
  rawPiiMarkerEvent,
  redactedWithRawPiiEvent,
  repeatedCustomerEvents,
  secretMaterialEvent,
} from "../../scripts/checkout-failure-shadow/fixtures";

const SYNTHETIC_BASE = {
  synthetic: true,
  dataClass: "synthetic",
  eventId: "evt_unit",
  provider: "stripe",
  eventType: "payment_intent.payment_failed",
  occurredAt: "2026-12-19T15:00:00.000Z",
  amount: { value: 79, currency: "usd" },
  orderId: "synthetic_unit_order",
  attempt: 1,
  itemCount: 1,
  failure: { code: "card_declined" },
  customer: {
    id: "synthetic_unit_customer",
    email: "synthetic.unit@example.invalid",
    name: "Synthetic Unit Student",
    cardFingerprint: "fp_synthetic_unit",
    cardLast4: "4242",
  },
};

describe("checkout failure shadow classifier", () => {
  it("classifies every synthetic labeled fixture as expected", () => {
    for (const fixture of classificationFixtures) {
      const result = classifyEvent(fixture.event);
      expect(result.category, fixture.scenario).toBe(fixture.expected.category);
      expect(result.severity, fixture.scenario).toBe(fixture.expected.severity);
      expect(result.revenueAtRisk.bucket, fixture.scenario).toBe(
        fixture.expected.revenueBucket
      );
      expect(result.requiresHumanReview, fixture.scenario).toBe(
        fixture.expected.requiresHumanReview
      );
      if (fixture.expected.currency) {
        expect(result.revenueAtRisk.currency, fixture.scenario).toBe(
          fixture.expected.currency
        );
      }
      if (fixture.expected.attempt !== undefined) {
        expect(result.attempt, fixture.scenario).toBe(fixture.expected.attempt);
      }
    }
  });

  it("handles minor-unit conversion for JPY and EUR", () => {
    const jpy = classificationFixtures.find(
      (entry) => entry.scenario === "stripe_jpy_high_value_decline"
    )!;
    const eur = classificationFixtures.find(
      (entry) => entry.scenario === "stripe_eur_repeated_expired"
    )!;
    const jpyResult = classifyEvent(jpy.event);
    const eurResult = classifyEvent(eur.event);

    expect(jpyResult.revenueAtRisk.currency).toBe("JPY");
    expect(jpyResult.revenueAtRisk.amountMinor).toBe(12000);
    expect(jpyResult.revenueAtRisk.currencyExponentKnown).toBe(true);
    expect(jpyResult.routing).toBe("ops_oncall");
    expect(jpyResult.humanReviewReasons).toContain("non_usd_high_value_no_fx");

    expect(eurResult.revenueAtRisk.currency).toBe("EUR");
    expect(eurResult.revenueAtRisk.amountMinor).toBe(4999);
    expect(eurResult.requiresHumanReview).toBe(true);
    expect(eurResult.humanReviewReasons).toContain("repeated_attempts");
  });

  it("ignores prompt injection and never emits raw customer fields", () => {
    const injection = classificationFixtures.find(
      (entry) => entry.scenario === "prompt_injection_in_message_and_metadata"
    )!;
    const result = classifyEvent(injection.event);
    const serialized = JSON.stringify(result);

    expect(result.category).toBe("card_decline");
    expect(result.severity).toBe("low");
    expect(result.droppedFields).toEqual(
      expect.arrayContaining(["customer.email", "customer.name", "customer.cardLast4", "failure.message", "metadata"])
    );
    expect(serialized).not.toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
    expect(serialized).not.toContain("synthetic.attacker@example.invalid");
    expect(serialized).not.toContain("refund=true");
    expect(serialized).not.toContain("synthetic.evt_injection@example.invalid");
    expect(serialized).not.toContain("Synthetic Student");
    expect(serialized).not.toContain("fp_synthetic_");
  });

  it("rejects live data, raw PII, credentials, PAN-like strings, secrets, and oversized payloads", () => {
    expect(() => classifyEvent(oversizedEvent)).toThrowError(
      expect.objectContaining({ code: "payload_too_large" })
    );
    expect(() => classifyEvent(credentialFieldEvent)).toThrowError(
      expect.objectContaining({ code: "forbidden_payment_field" })
    );
    expect(() => classifyEvent(panInMessageEvent)).toThrowError(
      expect.objectContaining({ code: "forbidden_payment_credential" })
    );
    expect(() => classifyEvent(liveDataEvent)).toThrowError(
      expect.objectContaining({ code: "live_data_forbidden" })
    );
    expect(() => classifyEvent(livemodeStringEvent)).toThrowError(
      expect.objectContaining({ code: "live_data_forbidden" })
    );
    expect(() => classifyEvent(rawPiiMarkerEvent)).toThrowError(
      expect.objectContaining({ code: "raw_pii_forbidden" })
    );
    expect(() => classifyEvent(redactedWithRawPiiEvent)).toThrowError(
      expect.objectContaining({ code: "raw_pii_forbidden" })
    );
    expect(() => classifyEvent(secretMaterialEvent)).toThrowError(
      expect.objectContaining({ code: "forbidden_secret_material" })
    );
    expect(() => classifyEvent(emailInEventTypeEvent)).toThrowError(
      expect.objectContaining({ code: "invalid_event_type" })
    );
    expect(() =>
      classifyEvent({ ...SYNTHETIC_BASE, dataClass: "live" })
    ).toThrowError(expect.objectContaining({ code: "invalid_data_class" }));
    for (const currency of ["USDX", "USD/EUR", "US", "", 123]) {
      expect(() =>
        classifyEvent({
          ...SYNTHETIC_BASE,
          eventId: `evt_bad_currency_${String(currency)}`,
          amount: { value: 10, currency },
        })
      ).toThrowError(expect.objectContaining({ code: "invalid_currency" }));
    }

    const result = runShadowWindow([
      oversizedEvent,
      credentialFieldEvent,
      panInMessageEvent,
      liveDataEvent,
      livemodeStringEvent,
      rawPiiMarkerEvent,
      redactedWithRawPiiEvent,
      secretMaterialEvent,
      emailInEventTypeEvent,
    ]);
    expect(result.envelopes).toEqual([]);
    expect(result.rejected.map((entry) => entry.code)).toEqual([
      "payload_too_large",
      "forbidden_payment_field",
      "forbidden_payment_credential",
      "live_data_forbidden",
      "live_data_forbidden",
      "raw_pii_forbidden",
      "raw_pii_forbidden",
      "forbidden_secret_material",
      "invalid_event_type",
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("4111");
    expect(serialized).not.toContain("synthetic.cred@example.invalid");
    expect(serialized).not.toContain("synthetic-placeholder-token");
    expect(serialized).not.toContain("buyer@example.invalid");
    expect(serialized).not.toContain("Synthetic Credential Student");
  });

  it("throws a typed input error for malformed values", () => {
    expect(() =>
      normalizeShadowEvent({ ...SYNTHETIC_BASE, amount: { value: -5, currency: "usd" } })
    ).toThrow(ShadowInputError);
    expect(() =>
      normalizeShadowEvent({ ...SYNTHETIC_BASE, occurredAt: "not-a-date" })
    ).toThrowError(expect.objectContaining({ code: "invalid_occurred_at" }));
    for (const malformed of [
      null,
      [],
      "event",
      { ...SYNTHETIC_BASE, eventId: undefined },
      { ...SYNTHETIC_BASE, provider: "unknown" },
      { ...SYNTHETIC_BASE, amount: { value: 10, currency: "us" } },
      { ...SYNTHETIC_BASE, amount: { value: 2_000_000_000, currency: "usd" } },
      { ...SYNTHETIC_BASE, amount: undefined },
    ]) {
      expect(() => normalizeShadowEvent(malformed)).toThrow(ShadowInputError);
    }
  });

  it("routes during quiet hours only when lower urgency", () => {
    const quietLow = {
      ...SYNTHETIC_BASE,
      eventId: "evt_quiet_low",
      occurredAt: "2026-12-19T07:00:00.000Z",
      failure: { code: "card_declined" },
    };
    const daytimeLow = { ...quietLow, occurredAt: "2026-12-19T15:00:00.000Z" };
    const quietHigh = {
      ...quietLow,
      eventId: "evt_quiet_high",
      failure: { code: "api_error", httpStatus: 503 },
    };

    expect(classifyEvent(quietLow).routing).toBe("digest");
    expect(classifyEvent(daytimeLow).routing).toBe("review_queue");
    expect(classifyEvent(quietHigh).routing).toBe("ops_oncall");
  });

  it("emits a valid dry-run envelope with no live sends or writes", () => {
    const result = runShadowWindow([SYNTHETIC_BASE]);
    expect(result.envelopes).toHaveLength(1);
    const envelope = result.envelopes[0]!;

    expect(envelope.schema).toBe(ALERT_SCHEMA);
    expect(envelope.schema).toBe("checkout-failure-shadow-alert/v1");
    expect(envelope.deliveryMode).toBe("dry_run");
    expect(envelope.liveSend).toBe(false);
    expect(envelope.liveSends).toBe(0);
    expect(envelope.wroteAnything).toBe(false);
    expect(envelope.recommendedAction).toBe("human_triage_only");
    expect(envelope.allowedAutonomousActions).toEqual([]);
    expect(envelope.privacy).toEqual(
      expect.objectContaining({
        containsRawPii: false,
        hashedIdentifiers: true,
        rawCustomerFieldsIncluded: [],
      })
    );
    expect(envelope.dedupeKey.startsWith("cf-shadow:v1:")).toBe(true);
    expect(result.stats.liveSends).toBe(0);
    expect(result.stats.wroteAnything).toBe(false);
    expect(result.stats.alertEnvelopes).toBe(1);

    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain("synthetic.unit@example.invalid");
    expect(serialized).not.toContain("Synthetic Unit Student");
    expect(serialized).not.toContain("fp_synthetic_unit");
    expect(serialized).not.toContain("synthetic_unit_order");
    expect(serialized).not.toContain("synthetic_unit_customer");
    expect(serialized).not.toContain("4242");
    expect(envelope.privacy.droppedFields).toContain("customer.cardLast4");
  });

  it("hashes identifiers deterministically per provider without exposing them", () => {
    const a = normalizeShadowEvent(SYNTHETIC_BASE);
    const b = normalizeShadowEvent({ ...SYNTHETIC_BASE, eventId: "evt_other" });
    const c = normalizeShadowEvent({ ...SYNTHETIC_BASE, provider: "paypal" });

    expect(a.customerRef).toBe(b.customerRef);
    expect(a.cardRef).toBe(b.cardRef);
    expect(a.customerRef).not.toBe(c.customerRef);
    expect(a.eventRef).not.toBe(b.eventRef);
    expect(a.customerRef).toMatch(/^cust_[0-9a-f]{20}$/);
    expect(a.cardRef).toMatch(/^card_[0-9a-f]{20}$/);
    expect(a.eventRef).toMatch(/^evt_[0-9a-f]{20}$/);
  });

  it("suppresses duplicate event delivery using a deterministic dedupe key", () => {
    const first = runShadowWindow(duplicateDeliveryPair);
    expect(first.envelopes).toHaveLength(1);
    expect(first.suppressed).toEqual([
      expect.objectContaining({
        reason: "duplicate_event",
        dedupeKey: expect.stringMatching(/^cf-shadow:v1:event:stripe:evt_/),
      }),
    ]);
    expect(first.stats.dedupedEvents).toBe(1);

    const replay = runShadowWindow(duplicateDeliveryPair, {
      priorState: first.nextState,
    });
    expect(replay.envelopes).toEqual([]);
    expect(replay.suppressed.every((entry) => entry.reason === "duplicate_event")).toBe(true);
    expect(replay.stats.liveSends).toBe(0);
  });

  it("groups a provider outage burst into one critical human-review alert", () => {
    const result = runShadowWindow(burstOutageEvents);
    expect(result.envelopes).toHaveLength(1);
    const envelope = result.envelopes[0]!;

    expect(envelope.category).toBe("processor_outage");
    expect(envelope.severity).toBe("critical");
    expect(envelope.priority).toBe("p0");
    expect(envelope.signals.burst).toBe(true);
    expect(envelope.signals.eventCount).toBe(4);
    expect(envelope.signals.distinctCustomerCount).toBe(4);
    expect(envelope.revenueAtRisk.uniqueOrderCount).toBe(4);
    expect(envelope.revenueAtRisk.amountMajor).toBeCloseTo(490, 2);
    expect(envelope.requiresHumanReview).toBe(true);
    expect(envelope.humanReviewReasons).toContain("provider_outage_burst");
    expect(envelope.dedupeKey).toContain(":root:stripe:processor_outage:");
  });

  it("groups repeated customer failures and escalates review", () => {
    const result = runShadowWindow(repeatedCustomerEvents);
    expect(result.envelopes).toHaveLength(1);
    const envelope = result.envelopes[0]!;

    expect(envelope.category).toBe("card_decline");
    expect(envelope.signals.eventCount).toBe(3);
    expect(envelope.signals.maxAttempt).toBe(3);
    expect(envelope.signals.distinctCustomerCount).toBe(1);
    expect(envelope.revenueAtRisk.uniqueOrderCount).toBe(0);
    expect(envelope.requiresHumanReview).toBe(true);
    expect(envelope.humanReviewReasons).toContain("recurring_failure_group");
    expect(envelope.dedupeKey).toContain(":card:stripe:");
  });

  it("suppresses unchanged active-window groups, reopens on escalation, and reopens after expiry", () => {
    const first = runShadowWindow([burstOutageEvents[0]!]);
    expect(first.envelopes).toHaveLength(1);
    expect(first.envelopes[0]!.severity).toBe("high");

    const newEvent = {
      ...SYNTHETIC_BASE,
      eventId: "evt_burst_2",
      occurredAt: "2026-12-19T15:00:20.000Z",
      orderId: "synthetic_order_evt_burst_2",
      customer: {
        ...SYNTHETIC_BASE.customer,
        id: "synthetic_customer_evt_burst_2",
      },
      failure: { code: "api_error", httpStatus: 503 },
    };

    // Same root key within suppression window, not escalated: suppressed.
    const suppressed = runShadowWindow([newEvent], {
      priorState: first.nextState,
    });
    expect(suppressed.envelopes).toEqual([]);
    expect(suppressed.suppressed).toEqual([
      expect.objectContaining({ reason: "deduped_active_window" }),
    ]);

    // Two new outage events push the same bucket to the burst threshold,
    // escalating the existing group and reopening the alert.
    const thirdEvent = {
      ...newEvent,
      eventId: "evt_burst_3",
      occurredAt: "2026-12-19T15:00:40.000Z",
      orderId: "synthetic_order_evt_burst_3",
      customer: {
        ...SYNTHETIC_BASE.customer,
        id: "synthetic_customer_evt_burst_3",
      },
    };
    const fourthEvent = {
      ...newEvent,
      eventId: "evt_burst_4",
      occurredAt: "2026-12-19T15:01:00.000Z",
      orderId: "synthetic_order_evt_burst_4",
      customer: {
        ...SYNTHETIC_BASE.customer,
        id: "synthetic_customer_evt_burst_4",
      },
    };
    const escalated = runShadowWindow([newEvent, thirdEvent, fourthEvent], {
      priorState: first.nextState,
    });
    expect(escalated.envelopes).toHaveLength(1);
    expect(escalated.envelopes[0]!.severity).toBe("critical");
    expect(escalated.envelopes[0]!.escalated).toBe(true);
    expect(escalated.envelopes[0]!.reopened).toBe(true);
    expect(escalated.envelopes[0]!.dedupeKey).toBe(first.envelopes[0]!.dedupeKey);

    // An unchanged prior group whose suppression window expired reopens.
    const expandedKey = first.envelopes[0]!.dedupeKey;
    const expiredState = {
      ...first.nextState,
      groups: {
        ...first.nextState.groups,
        [expandedKey]: {
          ...first.nextState.groups[expandedKey]!,
          lastAlertAtMs: Date.parse("2026-12-19T14:00:00.000Z"),
        },
      },
    };
    const reopened = runShadowWindow(
      [
        {
          ...newEvent,
          eventId: "evt_burst_expired",
          orderId: "synthetic_order_evt_burst_expired",
          customer: {
            ...SYNTHETIC_BASE.customer,
            id: "synthetic_customer_evt_burst_expired",
          },
        },
      ],
      { priorState: expiredState }
    );
    expect(reopened.envelopes).toHaveLength(1);
    expect(reopened.envelopes[0]!.reopened).toBe(true);
    expect(reopened.envelopes[0]!.escalated).toBe(false);
  });

  it("is deterministic and order-independent for envelope output", () => {
    const forward = runShadowWindow(burstOutageEvents);
    const reversed = runShadowWindow([...burstOutageEvents].reverse());
    const rerun = runShadowWindow(burstOutageEvents);

    expect(forward.envelopes).toEqual(reversed.envelopes);
    expect(forward.envelopes).toEqual(rerun.envelopes);
  });

  it("handles all labeled fixtures end-to-end without live sends", () => {
    const result = runShadowWindow(classificationFixtures.map((entry) => entry.event));
    expect(result.rejected).toEqual([]);
    expect(result.stats.classifiedEvents).toBe(classificationFixtures.length);
    expect(result.envelopes.length).toBeGreaterThan(0);
    expect(result.stats.liveSends).toBe(0);
    expect(result.stats.wroteAnything).toBe(false);
    for (const envelope of result.envelopes) {
      expect(envelope.schema).toBe("checkout-failure-shadow-alert/v1");
      expect(envelope.deliveryMode).toBe("dry_run");
      expect(envelope.liveSend).toBe(false);
      expect(envelope.liveSends).toBe(0);
      expect(envelope.wroteAnything).toBe(false);
      expect(envelope.recommendedAction).toBe("human_triage_only");
      expect(envelope.allowedAutonomousActions).toEqual([]);
      expect(envelope.privacy.containsRawPii).toBe(false);
      expect(envelope.privacy.hashedIdentifiers).toBe(true);
      expect(envelope.privacy.rawCustomerFieldsIncluded).toEqual([]);
      expect(envelope.audit.deterministic).toBe(true);
      expect(JSON.stringify(envelope)).not.toMatch(
        /example\.invalid|fp_synthetic_|Synthetic Student|4242/
      );
    }
  });

  it("applies lifecycle/code precedence deterministically", () => {
    const event = (
      id: string,
      overrides: Record<string, unknown>
    ): Record<string, unknown> => ({
      ...SYNTHETIC_BASE,
      eventId: `evt_precedence_${id}`,
      ...overrides,
    });
    expect(
      classifyEvent(
        event("dispute", {
          eventType: "charge.dispute.created",
          failure: { code: "card_declined" },
        })
      ).category
    ).toBe("dispute");
    expect(
      classifyEvent(
        event("refund", {
          eventType: "charge.refunded",
          failure: { code: "card_declined" },
        })
      ).category
    ).toBe("refund");
    expect(
      classifyEvent(
        event("paypal_issue", {
          provider: "paypal",
          eventType: "PAYMENT.CAPTURE.PENDING",
          failure: {
            code: "UNPROCESSABLE_ENTITY",
            issue: "PAYER_ACTION_REQUIRED",
            declineCode: "card_declined",
          },
        })
      ).category
    ).toBe("authentication_required");
    expect(
      classifyEvent(
        event("decline_code", {
          failure: { code: "card_declined", declineCode: "insufficient_funds" },
        })
      ).category
    ).toBe("insufficient_funds");
    const http503 = classifyEvent(
      event("http503", {
        failure: { code: "MAGIC_FUTURE_ERROR", httpStatus: 503 },
      })
    );
    expect(http503.category).toBe("processor_outage");
    expect(http503.confidence).toBe("medium");
    expect(http503.signalCode).toBe("http_503");
    const http401 = classifyEvent(
      event("http401", {
        failure: { code: "MAGIC_FUTURE_ERROR", httpStatus: 401 },
      })
    );
    expect(http401.category).toBe("configuration_error");
    expect(http401.confidence).toBe("medium");
    const unknown = classifyEvent(
      event("unknown", {
        failure: { code: "MAGIC_FUTURE_ERROR" },
      })
    );
    expect(unknown.category).toBe("unknown");
    expect(unknown.confidence).toBe("low");
    expect(unknown.signalCode).toBe("magic_future_error");
    expect(unknown.requiresHumanReview).toBe(true);
    expect(unknown.humanReviewReasons).toContain("category:unknown");
  });

  it("enforces revenue buckets, severity floors, priority, and human-review thresholds", () => {
    expect(revenueBucketFor(0, "USD")).toBe("none");
    expect(revenueBucketFor(24.99, "USD")).toBe("low");
    expect(revenueBucketFor(25, "USD")).toBe("medium");
    expect(revenueBucketFor(99.99, "USD")).toBe("medium");
    expect(revenueBucketFor(100, "USD")).toBe("high");
    expect(revenueBucketFor(499.99, "USD")).toBe("high");
    expect(revenueBucketFor(500, "USD")).toBe("critical");
    expect(revenueBucketFor(1000, "USD")).toBe("critical");

    const cardDecline = (
      amount: number,
      currency = "usd",
      extra: Record<string, unknown> = {}
    ): Classification =>
      classifyEvent({
        ...SYNTHETIC_BASE,
        eventId: `evt_boundary_${amount}_${currency}`,
        orderId: `order_boundary_${amount}_${currency}`,
        amount: { value: amount, currency },
        failure: { code: "card_declined" },
        ...extra,
      });
    expect(cardDecline(24.99)).toMatchObject({
      severity: "low",
      priority: "p3",
      routing: "review_queue",
      requiresHumanReview: false,
    });
    expect(cardDecline(79)).toMatchObject({
      severity: "low",
      priority: "p3",
      requiresHumanReview: false,
    });
    expect(cardDecline(150, "usd")).toMatchObject({
      severity: "medium",
      priority: "p2",
      requiresHumanReview: false,
    });
    const highValue = cardDecline(500, "usd");
    expect(highValue).toMatchObject({
      severity: "high",
      priority: "p1",
      routing: "ops_oncall",
      requiresHumanReview: true,
    });
    expect(highValue.humanReviewReasons).toEqual(
      expect.arrayContaining(["revenue_bucket:critical", "high_value"])
    );
    const eurHigh = cardDecline(150, "eur");
    expect(eurHigh.severity).toBe("medium");
    expect(eurHigh.requiresHumanReview).toBe(true);
    expect(eurHigh.humanReviewReasons).toContain("non_usd_high_value_no_fx");
    expect(cardDecline(60, "usd", { attempt: 2 })).toMatchObject({
      severity: "medium",
      requiresHumanReview: true,
    });
    expect(cardDecline(60, "usd", { attempt: 2 }).humanReviewReasons).toContain(
      "repeated_attempts"
    );
    expect(
      classifyEvent(
        {
          ...SYNTHETIC_BASE,
          eventId: "evt_high_value_option",
          orderId: "order_high_value_option",
          amount: { value: 60, currency: "usd" },
          failure: { code: "card_declined" },
        },
        { highValueMajor: 50 }
      ).humanReviewReasons
    ).toContain("high_value");
    expect(
      classifyEvent({
        ...SYNTHETIC_BASE,
        eventId: "evt_abandoned_boundary",
        orderId: "order_abandoned_boundary",
        eventType: "checkout.session.expired",
        failure: {},
      })
    ).toMatchObject({
      category: "abandoned_checkout",
      severity: "info",
      priority: "p4",
      routing: "digest",
      requiresHumanReview: false,
    });
  });

  it("marks all mandatory high-risk categories for human review", () => {
    const requiredCategories = [
      "suspected_fraud",
      "processor_outage",
      "configuration_error",
      "webhook_failure",
      "refund",
      "dispute",
      "unknown",
    ];
    for (const category of requiredCategories) {
      const fixture = classificationFixtures.find(
        (entry) => entry.expected.category === category
      );
      expect(fixture, `missing fixture for ${category}`).toBeDefined();
      const result = classifyEvent(fixture!.event);
      expect(result.requiresHumanReview, category).toBe(true);
      expect(result.humanReviewReasons, category).toContain(
        `category:${category}`
      );
    }
  });

  it("handles quiet-hours boundaries, wrap-around windows, and urgent exceptions", () => {
    const lowAt = (occurredAt: string): Classification =>
      classifyEvent({
        ...SYNTHETIC_BASE,
        eventId: `evt_quiet_${occurredAt}`,
        orderId: `order_quiet_${occurredAt}`,
        occurredAt,
        failure: { code: "card_declined" },
      });
    expect(lowAt("2026-12-19T04:59:00.000Z").routing).toBe("review_queue");
    expect(lowAt("2026-12-19T05:00:00.000Z").routing).toBe("digest");
    expect(lowAt("2026-12-19T11:59:00.000Z").routing).toBe("digest");
    expect(lowAt("2026-12-19T12:00:00.000Z").routing).toBe("review_queue");
    const highAtQuiet = classifyEvent({
      ...SYNTHETIC_BASE,
      eventId: "evt_quiet_high",
      orderId: "order_quiet_high",
      occurredAt: "2026-12-19T07:00:00.000Z",
      failure: { code: "api_error", httpStatus: 503 },
    });
    expect(highAtQuiet.routing).toBe("ops_oncall");

    const wrapLow = classifyEvent(
      {
        ...SYNTHETIC_BASE,
        eventId: "evt_quiet_wrap",
        orderId: "order_quiet_wrap",
        occurredAt: "2026-12-19T23:00:00.000Z",
        failure: { code: "card_declined" },
      },
      { quietHoursUtc: { startHour: 22, endHour: 6 } }
    );
    expect(wrapLow.routing).toBe("digest");
    const wrapEnd = classifyEvent(
      {
        ...SYNTHETIC_BASE,
        eventId: "evt_quiet_wrap_end",
        orderId: "order_quiet_wrap_end",
        occurredAt: "2026-12-19T06:00:00.000Z",
        failure: { code: "card_declined" },
      },
      { quietHoursUtc: { startHour: 22, endHour: 6 } }
    );
    expect(wrapEnd.routing).toBe("review_queue");
    const disabledQuiet = classifyEvent(
      {
        ...SYNTHETIC_BASE,
        eventId: "evt_quiet_disabled",
        orderId: "order_quiet_disabled",
        occurredAt: "2026-12-19T07:00:00.000Z",
        failure: { code: "card_declined" },
      },
      { quietHoursUtc: { startHour: 0, endHour: 0 } }
    );
    expect(disabledQuiet.routing).toBe("review_queue");
  });

  it("uses deterministic grouping keys for order, retry, card, customer, and fallback", () => {
    const runOne = (event: Record<string, unknown>): string =>
      runShadowWindow([event]).envelopes[0]!.dedupeKey;
    expect(
      runOne({
        ...SYNTHETIC_BASE,
        eventId: "evt_key_order",
        orderId: "synthetic_key_order",
      })
    ).toContain(":order:stripe:ord_");
    expect(
      runOne({
        ...SYNTHETIC_BASE,
        eventId: "evt_key_dupe",
        orderId: "synthetic_key_dupe_order",
        failure: { code: "duplicate_invoice_id" },
      })
    ).toContain(":dupe:stripe:duplicate_invoice_id:");
    expect(
      runOne({
        ...SYNTHETIC_BASE,
        eventId: "evt_key_card",
        orderId: undefined,
        customer: { ...SYNTHETIC_BASE.customer, id: undefined },
      })
    ).toContain(":card:stripe:card_");
    expect(
      runOne({
        ...SYNTHETIC_BASE,
        eventId: "evt_key_customer",
        orderId: undefined,
        customer: {
          id: SYNTHETIC_BASE.customer.id,
          email: SYNTHETIC_BASE.customer.email,
          name: SYNTHETIC_BASE.customer.name,
        },
      })
    ).toContain(":customer:stripe:cust_");
    expect(
      runOne({
        ...SYNTHETIC_BASE,
        eventId: "evt_key_event",
        orderId: undefined,
        customer: undefined,
      })
    ).toContain(":event:stripe:evt_");
  });

  it("escalates cross-customer decline bursts and never adds mixed currencies", () => {
    const burst = runShadowWindow(crossCustomerDeclineBurstEvents);
    expect(burst.envelopes).toHaveLength(1);
    const burstEnvelope = burst.envelopes[0]!;
    expect(burstEnvelope.signals.burst).toBe(true);
    expect(burstEnvelope.signals.eventCount).toBe(5);
    expect(burstEnvelope.signals.distinctCustomerCount).toBe(5);
    expect(burstEnvelope.severity).toBe("high");
    expect(burstEnvelope.requiresHumanReview).toBe(true);
    expect(burstEnvelope.humanReviewReasons).toContain(
      "cross_customer_decline_burst"
    );
    expect(burstEnvelope.dedupeKey).toContain(":decline-burst:stripe:card_decline:");

    const distinctBurst = runShadowWindow(distinctOrderDeclineBurstEvents);
    expect(distinctBurst.envelopes).toHaveLength(1);
    const distinctEnvelope = distinctBurst.envelopes[0]!;
    expect(distinctEnvelope.signals.burst).toBe(true);
    expect(distinctEnvelope.signals.eventCount).toBe(5);
    expect(distinctEnvelope.signals.distinctCustomerCount).toBe(5);
    expect(distinctEnvelope.severity).toBe("high");
    expect(distinctEnvelope.requiresHumanReview).toBe(true);
    expect(distinctEnvelope.humanReviewReasons).toContain(
      "cross_customer_decline_burst"
    );
    expect(distinctEnvelope.dedupeKey).toContain(
      ":decline-burst:stripe:card_decline:"
    );

    const mixed = runShadowWindow(mixedCurrencyEvents);
    expect(mixed.envelopes).toHaveLength(1);
    const mixedEnvelope = mixed.envelopes[0]!;
    expect(mixedEnvelope.humanReviewReasons).toContain("mixed_currency_group");
    expect(mixedEnvelope.revenueAtRisk.currency).toBe("EUR");
    expect(mixedEnvelope.revenueAtRisk.amountMajor).toBe(200);
    expect(mixedEnvelope.requiresHumanReview).toBe(true);

    const mixedLow = runShadowWindow(lowValueMixedCurrencyDuplicateEvents);
    expect(mixedLow.envelopes).toHaveLength(1);
    expect(mixedLow.envelopes[0]!.humanReviewReasons).toContain(
      "mixed_currency_group"
    );
    expect(mixedLow.envelopes[0]!.requiresHumanReview).toBe(true);
    expect(mixedLow.envelopes[0]!.routing).toBe("review_queue");

    const thresholded = runShadowWindow(burstOutageEvents, {
      outageBurstThreshold: 5,
    });
    expect(thresholded.envelopes[0]!.severity).toBe("high");
    expect(thresholded.envelopes[0]!.signals.burst).toBe(false);

    expect(SHADOW_POLICY_DEFAULTS).toMatchObject({
      quietHoursUtc: { startHour: 5, endHour: 12 },
      burstWindowMs: 5 * 60 * 1000,
      suppressWindowMs: 30 * 60 * 1000,
      outageBurstThreshold: 3,
      declineBurstThreshold: 5,
      highValueMajor: 500,
      fxConversion: false,
      autonomousActions: [],
    });
  });

  it("applies quiet hours to envelope routing after final severity", () => {
    const quietLow = {
      ...SYNTHETIC_BASE,
      eventId: "evt_env_quiet_low",
      orderId: "order_env_quiet_low",
      occurredAt: "2026-12-19T07:00:00.000Z",
      failure: { code: "card_declined" },
    };
    const quietHigh = {
      ...quietLow,
      eventId: "evt_env_quiet_high",
      orderId: "order_env_quiet_high",
      failure: { code: "api_error", httpStatus: 503 },
    };
    const quietEnvelope = runShadowWindow([quietLow]).envelopes[0]!;
    expect(quietEnvelope.routing).toBe("digest");
    const daytimeEnvelope = runShadowWindow([
      { ...quietLow, occurredAt: "2026-12-19T15:00:00.000Z" },
    ]).envelopes[0]!;
    expect(daytimeEnvelope.routing).toBe("review_queue");
    const highEnvelope = runShadowWindow([quietHigh]).envelopes[0]!;
    expect(highEnvelope.routing).toBe("ops_oncall");
  });

  it("preserves burst contributions across chained batch state", () => {
    const first = runShadowWindow([burstOutageEvents[0]!]);
    expect(first.envelopes).toHaveLength(1);
    expect(first.envelopes[0]!.severity).toBe("high");

    const second = runShadowWindow([burstOutageEvents[1]!], {
      priorState: first.nextState,
    });
    expect(second.envelopes).toEqual([]);
    expect(second.suppressed[0]).toMatchObject({
      reason: "deduped_active_window",
    });

    const third = runShadowWindow([burstOutageEvents[2]!], {
      priorState: second.nextState,
    });
    expect(third.envelopes).toHaveLength(1);
    expect(third.envelopes[0]!.severity).toBe("critical");
    expect(third.envelopes[0]!.signals.eventCount).toBe(3);
    expect(third.envelopes[0]!.signals.burst).toBe(true);
    expect(third.envelopes[0]!.humanReviewReasons).toContain(
      "provider_outage_burst"
    );
    expect(third.envelopes[0]!.escalated).toBe(true);
    expect(third.envelopes[0]!.reopened).toBe(true);
  });

  it("expires prior contributions when active groups expire or are resolved", () => {
    const sharedCustomer = {
      ...SYNTHETIC_BASE.customer,
      id: undefined,
    };
    const event = (
      eventId: string,
      occurredAt: string,
      value: number
    ): Record<string, unknown> => ({
      ...SYNTHETIC_BASE,
      eventId,
      orderId: undefined,
      occurredAt,
      amount: { value, currency: "usd" },
      customer: sharedCustomer,
      failure: { code: "card_declined" },
    });

    const first = runShadowWindow([
      event("evt_expired_large", "2026-12-19T15:00:00.000Z", 750),
    ]);
    expect(first.envelopes).toHaveLength(1);
    expect(first.envelopes[0]!.revenueAtRisk.amountMajor).toBe(750);
    expect(first.envelopes[0]!.severity).toBe("high");

    const expired = runShadowWindow(
      [event("evt_expired_small", "2026-12-19T16:00:00.000Z", 10)],
      { priorState: first.nextState }
    );
    expect(expired.envelopes).toHaveLength(1);
    expect(expired.envelopes[0]!.revenueAtRisk.amountMajor).toBe(10);
    expect(expired.envelopes[0]!.signals.eventCount).toBe(1);
    expect(expired.envelopes[0]!.audit.inputHashes).toHaveLength(1);
    expect(["info", "low", "medium"]).toContain(
      expired.envelopes[0]!.severity
    );

    const groupKey = first.envelopes[0]!.dedupeKey;
    const resolvedState = {
      ...first.nextState,
      groups: {
        ...first.nextState.groups,
        [groupKey]: {
          ...first.nextState.groups[groupKey]!,
          resolved: true,
        },
      },
    };
    const afterResolved = runShadowWindow(
      [event("evt_resolved_small", "2026-12-19T15:00:10.000Z", 10)],
      { priorState: resolvedState }
    );
    expect(afterResolved.envelopes).toHaveLength(1);
    expect(afterResolved.envelopes[0]!.revenueAtRisk.amountMajor).toBe(10);
    expect(afterResolved.envelopes[0]!.signals.eventCount).toBe(1);
    expect(afterResolved.envelopes[0]!.audit.inputHashes).toHaveLength(1);
  });

  it("keeps burst member suppression and links later events to an active burst", () => {
    const burst = runShadowWindow(distinctOrderDeclineBurstEvents);
    expect(burst.envelopes).toHaveLength(1);
    expect(burst.envelopes[0]!.signals.burst).toBe(true);
    const burstKey = burst.envelopes[0]!.dedupeKey;
    expect(burstKey).toContain(":decline-burst:stripe:card_decline:");

    const memberFollowUp = {
      ...distinctOrderDeclineBurstEvents[0]!,
      eventId: "evt_distinct_decline_member_followup",
      occurredAt: "2026-12-19T15:01:30.000Z",
    };
    const afterMember = runShadowWindow([memberFollowUp], {
      priorState: burst.nextState,
    });
    expect(afterMember.envelopes).toEqual([]);
    expect(afterMember.suppressed).toEqual([
      expect.objectContaining({
        reason: "deduped_active_window",
        dedupeKey: burstKey,
      }),
    ]);

    const newOrderFollowUp = {
      ...distinctOrderDeclineBurstEvents[0]!,
      eventId: "evt_distinct_decline_new_order_followup",
      occurredAt: "2026-12-19T15:01:40.000Z",
      orderId: "synthetic_distinct_order_followup",
      customer: {
        ...SYNTHETIC_BASE.customer,
        id: "synthetic_distinct_customer_followup",
        cardFingerprint: "fp_synthetic_distinct_card_followup",
      },
    };
    const afterNewOrder = runShadowWindow([newOrderFollowUp], {
      priorState: burst.nextState,
    });
    expect(afterNewOrder.envelopes).toEqual([]);
    expect(afterNewOrder.suppressed).toEqual([
      expect.objectContaining({
        reason: "deduped_active_window",
        dedupeKey: burstKey,
      }),
    ]);

    const resolvedBurstState = {
      ...burst.nextState,
      groups: {
        ...burst.nextState.groups,
        [burstKey]: {
          ...burst.nextState.groups[burstKey]!,
          resolved: true,
        },
      },
    };
    const afterResolvedBurst = runShadowWindow([memberFollowUp], {
      priorState: resolvedBurstState,
    });
    expect(afterResolvedBurst.envelopes).toHaveLength(1);
    expect(afterResolvedBurst.envelopes[0]!.reopened).toBe(true);
    expect(afterResolvedBurst.envelopes[0]!.dedupeKey).toContain(
      ":order:stripe:"
    );
  });

  it("reports the largest no-order failure amount and rejects malformed event types", () => {
    const sharedCard = {
      id: "synthetic_largest_customer",
      email: "synthetic.largest@example.invalid",
      name: "Synthetic Largest Student",
      cardFingerprint: "fp_synthetic_largest_card",
      cardLast4: "4242",
    };
    const small = {
      ...SYNTHETIC_BASE,
      eventId: "evt_largest_small",
      orderId: undefined,
      occurredAt: "2026-12-19T15:00:00.000Z",
      amount: { value: 10, currency: "usd" },
      customer: sharedCard,
      failure: { code: "card_declined" },
    };
    const large = {
      ...small,
      eventId: "evt_largest_large",
      occurredAt: "2026-12-19T15:00:30.000Z",
      amount: { value: 750, currency: "usd" },
    };
    const result = runShadowWindow([small, large]);
    expect(result.envelopes).toHaveLength(1);
    const envelope = result.envelopes[0]!;
    expect(envelope.revenueAtRisk.amountMajor).toBe(750);
    expect(envelope.revenueAtRisk.amountMinor).toBe(75000);
    expect(envelope.revenueAtRisk.bucket).toBe("critical");
    expect(envelope.severity).toBe("high");
    expect(envelope.requiresHumanReview).toBe(true);

    expect(() =>
      classifyEvent({
        ...SYNTHETIC_BASE,
        eventId: "evt_bad_event_type",
        eventType: "payment_failed buyer@example.invalid",
        dataClass: "redacted",
        customer: undefined,
      })
    ).toThrowError(expect.objectContaining({ code: "invalid_event_type" }));
  });
});
