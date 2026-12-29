import { describe, expect, it } from "vitest";
import {
  classifyOfferId,
  compareKajabiInventoryShadow,
  computePurchaseLedger,
  extractPublicOfferToken,
  resolveOfferMappings,
  validateOfferCrosswalkRow,
  type OfferCrosswalkRow,
  type ShadowInstructorRow,
  type ShadowSnapshot,
} from "./kajabiInventoryShadow";
import fixtureJson from "./fixtures/kajabiInventoryShadow.fixture.json";

const fixture = fixtureJson as unknown as ShadowSnapshot;

function rowFor(
  report: ReturnType<typeof compareKajabiInventoryShadow>,
  slug: string,
): ShadowInstructorRow {
  const row = report.rows.find((r) => r.slug === slug);
  if (!row) throw new Error(`Missing row for ${slug}`);
  return row;
}

describe("Kajabi inventory shadow comparator (fixture sample)", () => {
  const report = compareKajabiInventoryShadow(fixture);

  it("labels fixture data and compares all 15 instructors", () => {
    expect(report.fixtureOnly).toBe(true);
    expect(report.rosterCount).toBe(15);
    expect(report.rows).toHaveLength(15);
    expect(report.coverage).toMatchObject({
      compared: 14,
      match: 11,
      drift: 3,
      unknown: 1,
      canonicalNumericResolved: 12,
      tokenOnlyMapped: 2,
      missingOrAmbiguousMapping: 1,
    });
    expect(report.coverage.confidence).toEqual({
      high: 11,
      medium: 1,
      low: 2,
      none: 1,
    });
    expect(report.purchaseStats.duplicatesCollapsed).toBe(2);
    expect(report.purchaseStats.subscriptionsCollapsed).toBe(2);
  });

  it("matches stored limit minus eligible purchases for a normal row", () => {
    const row = rowFor(report, "amanda-kiefer");
    expect(row).toMatchObject({
      canonicalOfferId: "9000000001",
      publicOfferToken: "caWkx6z7",
      storedLimit: 3,
      cumulativePurchases: 1,
      expectedSpots: 2,
      platformSpots: 2,
      delta: 0,
      status: "match",
      mappingConfidence: "high",
    });
  });

  it("reports the three fixture drift cases with attributed flags", () => {
    expect(report.differences.map((d) => d.slug).sort()).toEqual([
      "cameron-nissen",
      "jordan-jardine",
      "nino-vecia",
    ]);

    const cameron = rowFor(report, "cameron-nissen");
    expect(cameron).toMatchObject({
      canonicalOfferId: null,
      publicOfferToken: "xGKxSVJL",
      storedLimit: 1,
      cumulativePurchases: 1,
      expectedSpots: 0,
      platformSpots: 1,
      delta: 1,
      status: "drift",
      mappingConfidence: "low",
    });
    expect(cameron.flags).toEqual(
      expect.arrayContaining([
        "legacy_token_only_mapping",
        "mapping_key_not_canonical",
      ]),
    );

    const jordan = rowFor(report, "jordan-jardine");
    expect(jordan).toMatchObject({
      storedLimit: 5,
      cumulativePurchases: 2,
      expectedSpots: 3,
      platformSpots: 2,
      delta: -1,
      status: "drift",
    });
    expect(jordan.flags).toEqual(
      expect.arrayContaining(["duplicate_purchase_event_collapsed"]),
    );

    const nino = rowFor(report, "nino-vecia");
    expect(nino).toMatchObject({
      storedLimit: 2,
      cumulativePurchases: 1,
      expectedSpots: 1,
      platformSpots: 2,
      delta: 1,
      status: "drift",
    });
    expect(nino.flags).toEqual(
      expect.arrayContaining(["duplicate_transaction_row_collapsed"]),
    );
  });

  it("collapses subscription renewals and refunds instead of counting every transaction", () => {
    const keven = rowFor(report, "keven-mallqui");
    expect(keven).toMatchObject({
      storedLimit: 4,
      cumulativePurchases: 1,
      expectedSpots: 3,
      platformSpots: 3,
      status: "match",
    });
    expect(keven.flags).toEqual(
      expect.arrayContaining(["subscription_renewal_collapsed"]),
    );

    const kim = rowFor(report, "kim-myatt");
    expect(kim).toMatchObject({
      storedLimit: 2,
      cumulativePurchases: 0,
      expectedSpots: 2,
      platformSpots: 2,
      status: "match",
    });
    expect(kim.flags).toEqual(
      expect.arrayContaining(["refund_matched_to_purchase"]),
    );
  });

  it("keeps quantity and excludes pending/failed/orphan-refund rows", () => {
    const kimea = rowFor(report, "kimea-zizzari");
    expect(kimea).toMatchObject({
      cumulativePurchases: 2,
      expectedSpots: 1,
      platformSpots: 1,
      status: "match",
    });

    const malina = rowFor(report, "malina-dowling");
    expect(malina).toMatchObject({
      cumulativePurchases: 0,
      expectedSpots: 2,
      platformSpots: 2,
      status: "match",
    });
    expect(malina.flags).toEqual(
      expect.arrayContaining(["orphan_refund", "excluded_pending_or_failed"]),
    );
  });

  it("resolves documented numeric offer ID while flagging legacy/token aliases", () => {
    const neil = rowFor(report, "neil-gray");
    expect(neil).toMatchObject({
      canonicalOfferId: "2149759054",
      publicOfferToken: "ADNkiMXF",
      cumulativePurchases: 3,
      expectedSpots: 1,
      platformSpots: 1,
      status: "match",
    });
    expect(neil.flags).toEqual(
      expect.arrayContaining([
        "legacy_mapping_alias",
        "legacy_mapping_purchase",
        "purchase_used_public_token_alias",
      ]),
    );
  });

  it("flags checkout-URL-only, stale roster row, and multiple active mappings", () => {
    const jeszika = rowFor(report, "jeszika-le-vye");
    expect(jeszika).toMatchObject({
      canonicalOfferId: null,
      publicOfferToken: "2jdobcAD",
      mappingConfidence: "low",
      status: "match",
    });
    expect(jeszika.flags).toContain("checkout_url_only_mapping");

    const lily = rowFor(report, "lily-ghost");
    expect(lily).toMatchObject({
      canonicalOfferId: null,
      platformSpots: null,
      status: "unknown",
      mappingConfidence: "none",
    });
    expect(lily.flags).toEqual(
      expect.arrayContaining([
        "stale_instructor_no_platform_row",
        "missing_offer_mapping",
      ]),
    );

    const oliver = rowFor(report, "oliver-titley");
    expect(oliver.mappingConfidence).toBe("medium");
    expect(oliver.flags).toContain("multiple_active_offer_mappings");
  });

  it("reports unmatched purchases and placeholder/group edge cases without guessing", () => {
    expect(report.globalFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "purchase",
          flag: "unmatched_purchase_offer",
          reference: "unknown-ash-offer",
        }),
        expect.objectContaining({
          kind: "mapping",
          flag: "legacy_placeholder_ignored",
          reference: "jordan-1on1",
        }),
        expect.objectContaining({
          kind: "mapping",
          flag: "legacy_placeholder_ignored",
          reference: "rakasa-group",
        }),
      ]),
    );
    expect(report.propertyEdgeCases.groupOffers).toEqual([
      {
        slug: "rakasa",
        mentorshipType: "group",
        resolved: false,
        flags: ["missing_offer_mapping"],
      },
    ]);
  });
});

describe("offer id parsing and canonical resolution", () => {
  it("extracts tokens from checkout URLs and classifies ids", () => {
    expect(
      extractPublicOfferToken("https://home.huckleberry.art/offers/ADNkiMXF/checkout"),
    ).toBe("ADNkiMXF");
    expect(extractPublicOfferToken("not-a-url")).toBeNull();
    expect(classifyOfferId("2149759054")).toBe("numeric_id");
    expect(classifyOfferId("ADNkiMXF")).toBe("public_token");
    expect(classifyOfferId("jordan-1on1")).toBe("legacy_placeholder");
    expect(classifyOfferId("REPLACE_ME")).toBe("legacy_placeholder");
  });

  it("flags a conflicting mapping instead of picking one instructor", () => {
    const snapshot: ShadowSnapshot = {
      instructors: [
        { slug: "a", storedLimit: 2, platformSpots: 2, platformVisible: true },
        { slug: "b", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [
        {
          kajabiOfferId: "123456",
          publicOfferToken: "tokenA",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
      ],
      mappings: [
        {
          rawOfferId: "tokenA",
          instructorSlug: "b",
          mentorshipType: "one-on-one",
          status: "active",
          source: "legacy_sql",
        },
      ],
      purchases: [],
    };
    const resolution = resolveOfferMappings(snapshot);
    expect(resolution.globalFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "mapping_conflict", reference: "tokenA" }),
      ]),
    );
    const locked = resolution.byAlias.get("tokenA") ?? [];
    expect(locked.every((o) => o.flags.has("mapping_conflict"))).toBe(true);
    expect(locked.every((o) => o.confidence === "low")).toBe(true);
  });

  it("preserves all public aliases when merging crosswalk rows for one canonical offer", () => {
    const snapshot: ShadowSnapshot = {
      instructors: [
        { slug: "a", storedLimit: 2, platformSpots: 1, platformVisible: true },
      ],
      crosswalks: [
        {
          kajabiOfferId: "123456",
          publicOfferToken: "tokenA",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
        {
          kajabiOfferId: "123456",
          publicOfferToken: "tokenB",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
      ],
      mappings: [],
      purchases: [
        { transactionId: "tx1", offerRef: "tokenB", status: "paid", quantity: 1 },
      ],
    };
    const resolution = resolveOfferMappings(snapshot);
    const aliasB = resolution.byAlias.get("tokenB") ?? [];
    expect(aliasB).toHaveLength(1);
    expect(aliasB[0].aliases).toEqual(["123456", "tokenA", "tokenB"]);
    expect(aliasB[0].flags instanceof Set).toBe(true);
    const report = compareKajabiInventoryShadow(snapshot);
    expect(rowFor(report, "a")).toMatchObject({
      cumulativePurchases: 1,
      expectedSpots: 1,
      status: "match",
    });
  });

  it("rejects conflicting canonical identities sharing an alias", () => {
    const snapshot: ShadowSnapshot = {
      instructors: [
        { slug: "a", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [
        {
          kajabiOfferId: "111111",
          publicOfferToken: "sharedToken",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
        {
          kajabiOfferId: "222222",
          publicOfferToken: "sharedToken",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
      ],
      mappings: [],
      purchases: [],
    };
    const resolution = resolveOfferMappings(snapshot);
    expect(resolution.globalFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          flag: "mapping_conflict",
          reference: "sharedToken",
        }),
      ]),
    );
    for (const offer of resolution.byAlias.get("sharedToken") ?? []) {
      expect(offer.flags.has("mapping_conflict")).toBe(true);
      expect(offer.confidence).toBe("low");
    }
    const report = compareKajabiInventoryShadow(snapshot);
    expect(rowFor(report, "a").status).toBe("unknown");
  });

  it("marks a row unknown when any offer for the target has a mapping conflict", () => {
    const snapshot: ShadowSnapshot = {
      instructors: [
        { slug: "a", storedLimit: 2, platformSpots: 2, platformVisible: true },
        { slug: "b", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [
        {
          kajabiOfferId: "111111",
          publicOfferToken: "cleanToken",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
        {
          kajabiOfferId: "333333",
          publicOfferToken: "sharedToken",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
        {
          kajabiOfferId: "333333",
          publicOfferToken: "sharedToken",
          instructorSlug: "b",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
      ],
      mappings: [],
      purchases: [],
    };
    const report = compareKajabiInventoryShadow(snapshot);
    const row = rowFor(report, "a");
    expect(row.flags).toContain("mapping_conflict");
    expect(row.status).toBe("unknown");
  });

  it("refuses to attribute a purchase when one alias maps to multiple targets", () => {
    const snapshot: ShadowSnapshot = {
      instructors: [
        { slug: "a", storedLimit: 2, platformSpots: 2, platformVisible: true },
        { slug: "b", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [
        {
          kajabiOfferId: "123456",
          publicOfferToken: "tokenA",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
        {
          kajabiOfferId: "123456",
          publicOfferToken: "tokenA",
          instructorSlug: "b",
          mentorshipType: "one-on-one",
          billingModel: "one_time",
          verification: "synthetic_fixture",
        },
      ],
      mappings: [],
      purchases: [
        { transactionId: "tx1", offerRef: "123456", status: "paid", quantity: 1 },
      ],
    };
    const resolution = resolveOfferMappings(snapshot);
    const ledger = computePurchaseLedger(
      snapshot.purchases,
      resolution,
      new Set(["a", "b"]),
    );
    expect(ledger.consumedByTarget.size).toBe(0);
    expect(ledger.globalFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "ambiguous_purchase_offer" }),
      ]),
    );
  });
});

describe("purchase ledger edge cases", () => {
  const baseSnapshot = (purchases: ShadowSnapshot["purchases"]): ShadowSnapshot => ({
    instructors: [
      { slug: "a", storedLimit: 2, platformSpots: 2, platformVisible: true },
    ],
    crosswalks: [
      {
        kajabiOfferId: "9000000101",
        publicOfferToken: "tokenA",
        instructorSlug: "a",
        mentorshipType: "one-on-one",
        billingModel: "one_time",
        verification: "synthetic_fixture",
      },
    ],
    mappings: [],
    purchases,
  });

  it("flags negative expected spots rather than clamping to zero", () => {
    const report = compareKajabiInventoryShadow({
      ...baseSnapshot([
        { transactionId: "t1", offerRef: "9000000101", status: "paid", quantity: 3 },
      ]),
      instructors: [
        { slug: "a", storedLimit: 2, platformSpots: 0, platformVisible: true },
      ],
    });
    const row = rowFor(report, "a");
    expect(row.expectedSpots).toBe(-1);
    expect(row.flags).toContain("negative_expected_spots");
    expect(row.status).toBe("drift");
  });

  it("flags duplicate quantity conflicts and uses the max quantity", () => {
    const snapshot = baseSnapshot([
      { transactionId: "t1", offerRef: "tokenA", status: "paid", quantity: 1 },
      { transactionId: "t1", offerRef: "tokenA", status: "paid", quantity: 2 },
    ]);
    const resolution = resolveOfferMappings(snapshot);
    const ledger = computePurchaseLedger(
      snapshot.purchases,
      resolution,
      new Set(["a"]),
    );
    expect(ledger.consumedByTarget.get("a|one-on-one")).toBe(2);
    expect(Array.from(ledger.flagsByTarget.get("a|one-on-one") ?? [])).toContain(
      "duplicate_quantity_conflict",
    );
  });

  it("keeps partially refunded seats conservatively consumed and flags them", () => {
    const snapshot = baseSnapshot([
      {
        transactionId: "t1",
        offerRef: "tokenA",
        status: "paid",
        quantity: 1,
        eventType: "purchase.created",
      },
      {
        transactionId: "t1",
        offerRef: "tokenA",
        status: "partially_refunded",
        quantity: 1,
        eventType: "refund.created",
      },
    ]);
    const resolution = resolveOfferMappings(snapshot);
    const ledger = computePurchaseLedger(
      snapshot.purchases,
      resolution,
      new Set(["a"]),
    );
    expect(ledger.consumedByTarget.get("a|one-on-one")).toBe(1);
    expect(Array.from(ledger.flagsByTarget.get("a|one-on-one") ?? [])).toContain(
      "partial_refund_conservative_consumed",
    );
  });

  it("releases a canceled paid seat", () => {
    const snapshot = baseSnapshot([
      { transactionId: "t1", offerRef: "tokenA", status: "paid", quantity: 1 },
      { transactionId: "t1", offerRef: "tokenA", status: "canceled", quantity: 1 },
    ]);
    const resolution = resolveOfferMappings(snapshot);
    const ledger = computePurchaseLedger(
      snapshot.purchases,
      resolution,
      new Set(["a"]),
    );
    expect(ledger.consumedByTarget.get("a|one-on-one") ?? 0).toBe(0);
    expect(Array.from(ledger.flagsByTarget.get("a|one-on-one") ?? [])).toContain(
      "canceled_released",
    );
  });

  it("does not let refunded subscription transactions reduce active seat count", () => {
    const snapshot: ShadowSnapshot = {
      instructors: [
        { slug: "a", storedLimit: 2, platformSpots: 1, platformVisible: true },
      ],
      crosswalks: [
        {
          kajabiOfferId: "9000000103",
          publicOfferToken: "tokenSubRefund",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "subscription",
          verification: "synthetic_fixture",
        },
      ],
      mappings: [],
      purchases: [
        {
          transactionId: "t1",
          offerRef: "9000000103",
          status: "paid",
          quantity: 1,
          subscriptionId: "sub1",
        },
        {
          transactionId: "t2",
          offerRef: "9000000103",
          status: "paid",
          quantity: 1,
          subscriptionId: "sub1",
        },
        {
          transactionId: "t2",
          offerRef: "9000000103",
          status: "refunded",
          quantity: 1,
          subscriptionId: "sub1",
        },
      ],
    };
    const resolution = resolveOfferMappings(snapshot);
    const ledger = computePurchaseLedger(
      snapshot.purchases,
      resolution,
      new Set(["a"]),
    );
    expect(ledger.consumedByTarget.get("a|one-on-one")).toBe(1);

    const allRefunded: ShadowSnapshot = {
      ...snapshot,
      purchases: [
        ...snapshot.purchases,
        {
          transactionId: "t1",
          offerRef: "9000000103",
          status: "refunded",
          quantity: 1,
          subscriptionId: "sub1",
        },
      ],
    };
    const ledgerAllRefunded = computePurchaseLedger(
      allRefunded.purchases,
      resolveOfferMappings(allRefunded),
      new Set(["a"]),
    );
    expect(ledgerAllRefunded.consumedByTarget.get("a|one-on-one") ?? 0).toBe(0);
  });

  it("flags subscription renewals without a subscription id and does not double-count", () => {
    const snapshot: ShadowSnapshot = {
      instructors: [
        { slug: "a", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [
        {
          kajabiOfferId: "9000000102",
          publicOfferToken: "tokenSub",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "subscription",
          verification: "synthetic_fixture",
        },
      ],
      mappings: [],
      purchases: [
        {
          transactionId: "t1",
          offerRef: "9000000102",
          status: "paid",
          quantity: 1,
          isRenewal: true,
        },
      ],
    };
    const resolution = resolveOfferMappings(snapshot);
    const ledger = computePurchaseLedger(
      snapshot.purchases,
      resolution,
      new Set(["a"]),
    );
    expect(ledger.consumedByTarget.get("a|one-on-one")).toBe(1);
    expect(Array.from(ledger.flagsByTarget.get("a|one-on-one") ?? [])).toEqual(
      expect.arrayContaining([
        "subscription_renewal_without_subscription_id",
        "subscription_renewal_collapsed",
      ]),
    );
  });

  it("excludes a canceled subscription seat even when another paid renewal remains", () => {
    const snapshot: ShadowSnapshot = {
      instructors: [
        { slug: "a", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [
        {
          kajabiOfferId: "9000000104",
          publicOfferToken: "tokenSubCancel",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "subscription",
          verification: "synthetic_fixture",
        },
      ],
      mappings: [],
      purchases: [
        {
          transactionId: "t1",
          offerRef: "9000000104",
          status: "paid",
          quantity: 1,
          subscriptionId: "sub-cancel",
        },
        {
          transactionId: "t2",
          offerRef: "9000000104",
          status: "paid",
          quantity: 1,
          subscriptionId: "sub-cancel",
          isRenewal: true,
        },
        {
          transactionId: "t1",
          offerRef: "9000000104",
          status: "canceled",
          quantity: 1,
          subscriptionId: "sub-cancel",
        },
      ],
    };
    const resolution = resolveOfferMappings(snapshot);
    const ledger = computePurchaseLedger(
      snapshot.purchases,
      resolution,
      new Set(["a"]),
    );
    expect(ledger.consumedByTarget.get("a|one-on-one") ?? 0).toBe(0);
    expect(Array.from(ledger.flagsByTarget.get("a|one-on-one") ?? [])).toContain(
      "canceled_released",
    );

    const report = compareKajabiInventoryShadow(snapshot);
    const row = rowFor(report, "a");
    expect(row).toMatchObject({
      cumulativePurchases: 0,
      expectedSpots: 2,
      platformSpots: 2,
      status: "match",
    });
  });

  it("tracks subscription cancellation separately from transaction refunds", () => {
    const base: ShadowSnapshot = {
      instructors: [
        { slug: "a", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [
        {
          kajabiOfferId: "9000000105",
          publicOfferToken: "tokenSubRefundCancel",
          instructorSlug: "a",
          mentorshipType: "one-on-one",
          billingModel: "subscription",
          verification: "synthetic_fixture",
        },
      ],
      mappings: [],
      purchases: [
        {
          transactionId: "t1",
          offerRef: "9000000105",
          status: "paid",
          quantity: 1,
          subscriptionId: "sub-refund-cancel",
        },
        {
          transactionId: "t2",
          offerRef: "9000000105",
          status: "paid",
          quantity: 1,
          subscriptionId: "sub-refund-cancel",
          isRenewal: true,
        },
        {
          transactionId: "t2",
          offerRef: "9000000105",
          status: "refunded",
          quantity: 1,
          subscriptionId: "sub-refund-cancel",
        },
      ],
    };
    const refundOnlyLedger = computePurchaseLedger(
      base.purchases,
      resolveOfferMappings(base),
      new Set(["a"]),
    );
    expect(refundOnlyLedger.consumedByTarget.get("a|one-on-one")).toBe(1);

    const withCancellation: ShadowSnapshot = {
      ...base,
      purchases: [
        ...base.purchases,
        {
          transactionId: "cancel-event-1",
          offerRef: "9000000105",
          status: "canceled",
          quantity: 1,
          subscriptionId: "sub-refund-cancel",
          eventType: "subscription.cancelled",
        },
      ],
    };
    const canceledLedger = computePurchaseLedger(
      withCancellation.purchases,
      resolveOfferMappings(withCancellation),
      new Set(["a"]),
    );
    expect(canceledLedger.consumedByTarget.get("a|one-on-one") ?? 0).toBe(0);
    expect(
      Array.from(canceledLedger.flagsByTarget.get("a|one-on-one") ?? []),
    ).toContain("canceled_released");
  });
});

describe("crosswalk A verification and fail-closed validation", () => {
  const validRow: OfferCrosswalkRow = {
    kajabiOfferId: "9000000501",
    publicOfferToken: "tokenV1",
    instructorSlug: "instructor-a",
    mentorshipType: "one-on-one",
    billingModel: "one_time",
    verification: "verified_export",
    source: "synthetic_approval_export",
    verifiedAt: "2026-12-15T00:00:00Z",
    verifierRef: "operator:synthetic",
  };

  it("accepts a complete verified_export crosswalk row and rejects invalid shapes", () => {
    expect(validateOfferCrosswalkRow(validRow)).toEqual({
      valid: true,
      issues: [],
    });

    const cases: Array<[Partial<OfferCrosswalkRow>, string]> = [
      [{ kajabiOfferId: "tokenV1" }, "invalid_numeric_offer_id"],
      [{ kajabiOfferId: "REPLACE_ME" }, "placeholder_rejected"],
      [{ publicOfferToken: "jordan-1on1" }, "placeholder_rejected"],
      [{ publicOfferToken: "9000000501" }, "invalid_public_offer_token"],
      [{ billingModel: "unknown" }, "billing_model_unknown"],
      [{ status: "stale" }, "stale_or_retired"],
      [{ status: "retired" }, "stale_or_retired"],
      [{ status: "unknown" }, "unknown_status"],
      [{ verifiedAt: "2026-12-15" }, "invalid_metadata"],
      [{ source: undefined, verifierRef: undefined }, "invalid_metadata"],
    ];
    for (const [override, expectedCode] of cases) {
      const result = validateOfferCrosswalkRow({ ...validRow, ...override });
      expect(result.valid).toBe(false);
      expect(result.issues.map((issue) => issue.code)).toContain(expectedCode);
    }
  });

  it("fails closed on stale and placeholder crosswalk rows even when a token mapping exists", () => {
    const snapshot: ShadowSnapshot = {
      instructors: [
        { slug: "instructor-a", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [
        { ...validRow, status: "stale" },
      ],
      mappings: [
        {
          rawOfferId: "tokenV1",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          status: "active",
          source: "legacy_sql",
        },
      ],
      purchases: [
        { transactionId: "tx-stale", offerRef: "tokenV1", status: "paid", quantity: 1 },
      ],
    };
    const resolution = resolveOfferMappings(snapshot);
    expect(resolution.byAlias.get("tokenV1")).toBeUndefined();
    expect(resolution.globalFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "crosswalk_stale_ignored", reference: "9000000501" }),
        expect.objectContaining({ flag: "crosswalk_rejected_mapping", reference: "tokenV1" }),
      ]),
    );
    const ledger = computePurchaseLedger(
      snapshot.purchases,
      resolution,
      new Set(["instructor-a"]),
    );
    expect(ledger.globalFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "unmatched_purchase_offer", reference: "tokenV1" }),
      ]),
    );
    const report = compareKajabiInventoryShadow(snapshot);
    expect(rowFor(report, "instructor-a").status).toBe("unknown");
  });

  it("fails closed on numeric mappings without a crosswalk and on conflicting canonical metadata", () => {
    const noCrosswalk: ShadowSnapshot = {
      instructors: [
        { slug: "instructor-a", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [],
      mappings: [
        {
          rawOfferId: "9000000501",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          status: "active",
          source: "legacy_sql",
        },
      ],
      purchases: [
        { transactionId: "tx-numeric", offerRef: "9000000501", status: "paid", quantity: 1 },
      ],
    };
    const noCrosswalkResolution = resolveOfferMappings(noCrosswalk);
    expect(noCrosswalkResolution.byAlias.size).toBe(0);
    expect(noCrosswalkResolution.globalFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "crosswalk_missing", reference: "9000000501" }),
      ]),
    );

    const conflict: ShadowSnapshot = {
      instructors: [
        { slug: "instructor-a", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [
        validRow,
        {
          ...validRow,
          publicOfferToken: "tokenV2",
          billingModel: "subscription",
        },
      ],
      mappings: [],
      purchases: [
        { transactionId: "tx-conflict", offerRef: "tokenV1", status: "paid", quantity: 1 },
      ],
    };
    const conflictResolution = resolveOfferMappings(conflict);
    expect(conflictResolution.globalFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "crosswalk_conflict", reference: "9000000501" }),
      ]),
    );
    const picked = conflictResolution.byAlias.get("tokenV1") ?? [];
    expect(picked).toHaveLength(1);
    expect(picked[0].flags.has("mapping_conflict")).toBe(true);
    const ledger = computePurchaseLedger(
      conflict.purchases,
      conflictResolution,
      new Set(["instructor-a"]),
    );
    expect(ledger.consumedByTarget.size).toBe(0);
    expect(ledger.globalFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "ambiguous_purchase_offer", reference: "tokenV1" }),
      ]),
    );
    expect(rowFor(compareKajabiInventoryShadow(conflict), "instructor-a").status).toBe(
      "unknown",
    );
  });

  it("flags a billing-model conflict between a mapping row and its crosswalk", () => {
    const snapshot: ShadowSnapshot = {
      instructors: [
        { slug: "instructor-a", storedLimit: 2, platformSpots: 2, platformVisible: true },
      ],
      crosswalks: [validRow],
      mappings: [
        {
          rawOfferId: "tokenV1",
          instructorSlug: "instructor-a",
          mentorshipType: "one-on-one",
          billingModel: "subscription",
          status: "active",
          source: "legacy_sql",
        },
      ],
      purchases: [],
    };
    const resolution = resolveOfferMappings(snapshot);
    expect(resolution.globalFlags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flag: "mapping_conflict", reference: "tokenV1" }),
      ]),
    );
    const offer = (resolution.byAlias.get("tokenV1") ?? [])[0];
    expect(offer.flags.has("billing_model_conflict")).toBe(true);
    expect(offer.flags.has("mapping_conflict")).toBe(true);
    expect(rowFor(compareKajabiInventoryShadow(snapshot), "instructor-a").status).toBe(
      "unknown",
    );
  });
});
