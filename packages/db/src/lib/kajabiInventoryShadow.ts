/**
 * Read-only shadow comparator for Kajabi inventory vs platform spots.
 *
 * Prototype scope (Tech Queue #59):
 * - pure functions only: no network, no database, no vendor calls, no writes;
 * - canonical Kajabi internal offer ID (numeric `offer.id`) is preferred, with
 *   public URL tokens mapped through an explicit crosswalk;
 * - expected platform spots = stored limit - net eligible purchases;
 * - reports differences, stale/missing/ambiguous mappings, and coverage.
 *
 * The fixture shipped next to this module is synthetic/read-only sample data.
 * Do not treat it as live inventory.
 */

export type MentorshipType = "one-on-one" | "group";
export type BillingModel = "one_time" | "subscription" | "unknown";
export type OfferIdKind =
  | "numeric_id"
  | "public_token"
  | "legacy_placeholder"
  | "unknown";

export type MappingSource =
  | "convex_kajabi_offer_mappings"
  | "legacy_sql"
  | "checkout_url_only";

export type MappingStatus = "active" | "legacy";

export type OfferCrosswalkRow = {
  /** Kajabi internal offer id from webhook `offer.id` / API. Canonical key. */
  kajabiOfferId: string;
  /** Public token embedded in `/offers/<token>/checkout`. Alias only. */
  publicOfferToken: string;
  instructorSlug: string;
  mentorshipType: MentorshipType;
  billingModel: BillingModel;
  verification: "documented" | "synthetic_fixture";
  notes?: string;
};

export type OfferMappingRow = {
  rawOfferId: string;
  instructorSlug: string;
  mentorshipType: MentorshipType;
  kajabiOfferUrl?: string;
  status?: MappingStatus;
  billingModel?: BillingModel;
  source: MappingSource;
  updatedAt?: string;
};

export type PublicOfferLink = {
  mentorshipType: MentorshipType;
  url: string;
  billingModel?: BillingModel;
};

export type InstructorSnapshot = {
  slug: string;
  /** Configured sellable limit, not remaining spots. Null = not available. */
  storedLimit: number | null;
  /** Current platform spots (`oneOnOneInventory` for the one-on-one row). */
  platformSpots: number | null;
  platformVisible: boolean;
  publicOfferLinks?: PublicOfferLink[];
};

export type PurchaseStatus =
  | "paid"
  | "refunded"
  | "partially_refunded"
  | "canceled"
  | "pending"
  | "failed";

export type PurchaseEvent = {
  transactionId: string;
  /** Raw numeric offer id, public token, or checkout URL from the source. */
  offerRef: string;
  status: PurchaseStatus;
  quantity?: number;
  eventType?: string;
  subscriptionId?: string;
  isRenewal?: boolean;
  occurredAt?: string;
  /** Synthetic/anonymized reference only. Never put real buyer PII here. */
  customerRef?: string;
};

export type ShadowSnapshot = {
  fixture?: {
    fixtureOnly: boolean;
    description: string;
    sources: string[];
  };
  instructors: InstructorSnapshot[];
  crosswalks: OfferCrosswalkRow[];
  mappings: OfferMappingRow[];
  purchases: PurchaseEvent[];
};

export type MappingConfidence = "high" | "medium" | "low" | "none";

export type MappingFlag =
  | "legacy_placeholder_mapping"
  | "legacy_placeholder_ignored"
  | "mapping_key_not_canonical"
  | "legacy_token_only_mapping"
  | "checkout_url_only_mapping"
  | "legacy_mapping_alias"
  | "multiple_active_offer_mappings"
  | "mapping_conflict"
  | "mapping_url_token_mismatch"
  | "billing_model_unknown"
  | "missing_offer_mapping";

export type PurchaseFlag =
  | "unmatched_purchase_offer"
  | "ambiguous_purchase_offer"
  | "purchase_for_unknown_instructor"
  | "duplicate_purchase_event_collapsed"
  | "duplicate_transaction_row_collapsed"
  | "duplicate_quantity_conflict"
  | "orphan_refund"
  | "refund_matched_to_purchase"
  | "canceled_released"
  | "partial_refund_conservative_consumed"
  | "subscription_renewal_collapsed"
  | "subscription_renewal_without_subscription_id"
  | "purchase_used_public_token_alias"
  | "legacy_mapping_purchase"
  | "excluded_pending_or_failed"
  | "missing_transaction_id";

export type ComparisonFlag =
  | "negative_expected_spots"
  | "stale_instructor_no_platform_row";

export type ResolvedOffer = {
  canonicalOfferId: string | null;
  publicOfferToken: string | null;
  instructorSlug: string;
  mentorshipType: MentorshipType;
  billingModel: BillingModel;
  confidence: MappingConfidence;
  aliases: string[];
  mappingSources: MappingSource[];
  flags: MappingFlag[];
  /** Legacy aliases that resolved but are not canonical for new writes. */
  legacyOnly: boolean;
};

export type MappingResolutionSummary = {
  byTarget: Map<string, ResolvedOffer[]>;
  byAlias: Map<string, ResolvedOffer[]>;
  globalFlags: Array<{ flag: MappingFlag; reference: string; detail: string }>;
};

export type PurchaseLedgerResult = {
  consumedByTarget: Map<string, number>;
  consumedByInstructor: Map<string, number>;
  stats: {
    inputRows: number;
    dedupedTransactions: number;
    eligiblePaidRows: number;
    excludedRows: number;
    unmatchedRows: number;
    refundsApplied: number;
    duplicatesCollapsed: number;
    subscriptionsCollapsed: number;
  };
  flagsByTarget: Map<string, Set<PurchaseFlag>>;
  globalFlags: Array<{ flag: PurchaseFlag; reference: string; detail: string }>;
};

export type ShadowInstructorRow = {
  slug: string;
  mentorshipType: MentorshipType;
  canonicalOfferId: string | null;
  publicOfferToken: string | null;
  mappingSources: MappingSource[];
  mappingConfidence: MappingConfidence;
  storedLimit: number | null;
  cumulativePurchases: number | null;
  expectedSpots: number | null;
  platformSpots: number | null;
  /** platformSpots - expectedSpots. Positive = platform shows more spots. */
  delta: number | null;
  status: "match" | "drift" | "unknown";
  flags: string[];
};

export type ShadowReport = {
  fixtureOnly: boolean;
  rosterCount: number;
  coverage: {
    compared: number;
    match: number;
    drift: number;
    unknown: number;
    confidence: Record<MappingConfidence, number>;
    canonicalNumericResolved: number;
    tokenOnlyMapped: number;
    legacyAliasPresent: number;
    missingOrAmbiguousMapping: number;
  };
  purchaseStats: PurchaseLedgerResult["stats"];
  rows: ShadowInstructorRow[];
  differences: Array<{
    slug: string;
    expectedSpots: number;
    platformSpots: number;
    delta: number;
    flags: string[];
  }>;
  propertyEdgeCases: {
    groupOffers: Array<{
      slug: string;
      mentorshipType: MentorshipType;
      resolved: boolean;
      flags: string[];
    }>;
  };
  globalFlags: Array<{ kind: "mapping" | "purchase"; flag: string; reference: string; detail: string }>;
};

const TARGET_SEPARATOR = "|";

export function targetKey(
  instructorSlug: string,
  mentorshipType: MentorshipType,
): string {
  return `${instructorSlug}${TARGET_SEPARATOR}${mentorshipType}`;
}

function splitTargetKey(key: string): { slug: string; type: MentorshipType } {
  const [slug, type] = key.split(TARGET_SEPARATOR);
  return { slug, type: type as MentorshipType };
}

export function extractPublicOfferToken(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  try {
    const url = new URL(trimmed);
    const parts = url.pathname.split("/").filter(Boolean);
    const offersIndex = parts.indexOf("offers");
    const token = offersIndex >= 0 ? parts[offersIndex + 1] : undefined;
    if (!token) return null;
    const decoded = decodeURIComponent(token).trim();
    if (decoded.length === 0) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function classifyOfferId(raw: string): OfferIdKind {
  const value = raw.trim();
  if (value.length === 0) return "unknown";
  if (/replace_me/i.test(value)) return "legacy_placeholder";
  if (/^\d+$/.test(value)) return "numeric_id";
  // Legacy/Supabase sample rows used slugs like `jordan-1on1` or
  // `rakasa-group`; real public tokens are short alphanumeric strings.
  if (/^[A-Za-z0-9_-]+$/.test(value) && /[-_]/.test(value)) {
    return "legacy_placeholder";
  }
  if (/^[A-Za-z0-9]+$/.test(value)) return "public_token";
  return "unknown";
}

function normalizeOfferRef(raw: string): string {
  const trimmed = raw.trim();
  const urlToken = extractPublicOfferToken(trimmed);
  return urlToken ?? trimmed;
}

function normalizeQuantity(quantity: number | undefined): number {
  if (quantity === undefined) return 1;
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new Error(`Invalid purchase quantity: ${String(quantity)}`);
  }
  return quantity;
}

function addFlag<T>(set: Set<T>, flag: T): void {
  set.add(flag);
}

function flagsToArray<T>(flags: Set<T>): T[] {
  return Array.from(flags).sort();
}

export function resolveOfferMappings(
  snapshot: Pick<ShadowSnapshot, "crosswalks" | "mappings" | "instructors">,
): MappingResolutionSummary {
  type Candidate = {
    canonicalOfferId: string | null;
    publicOfferToken: string | null;
    instructorSlug: string;
    mentorshipType: MentorshipType;
    billingModel: BillingModel;
    confidence: MappingConfidence;
    sources: Set<MappingSource>;
    flags: Set<MappingFlag>;
    legacyOnly: boolean;
  };

  const candidates: Candidate[] = [];
  const globalFlags: MappingResolutionSummary["globalFlags"] = [];

  const crosswalkByNumeric = new Map<string, OfferCrosswalkRow>();
  const crosswalkByToken = new Map<string, OfferCrosswalkRow>();

  for (const row of snapshot.crosswalks) {
    const numeric = row.kajabiOfferId.trim();
    const token = row.publicOfferToken.trim();
    crosswalkByNumeric.set(numeric, row);
    crosswalkByToken.set(token, row);
  }

  const addCandidate = (candidate: Candidate): void => {
    candidates.push(candidate);
  };

  // 1. Crosswalk rows are the canonical identity spine.
  for (const row of snapshot.crosswalks) {
    addCandidate({
      canonicalOfferId: row.kajabiOfferId.trim(),
      publicOfferToken: row.publicOfferToken.trim(),
      instructorSlug: row.instructorSlug,
      mentorshipType: row.mentorshipType,
      billingModel: row.billingModel,
      confidence: "high",
      sources: new Set<MappingSource>(),
      flags: new Set<MappingFlag>(
        row.billingModel === "unknown" ? ["billing_model_unknown"] : [],
      ),
      legacyOnly: false,
    });
  }

  // 2. Runtime/legacy mapping rows. These are the rows actually stored in
  // `kajabiOfferMappings` (or historical SQL fixtures).
  for (const row of snapshot.mappings) {
    const status: MappingStatus = row.status ?? "active";
    const kind = classifyOfferId(row.rawOfferId);
    const flags = new Set<MappingFlag>();

    if (kind === "legacy_placeholder") {
      globalFlags.push({
        flag: "legacy_placeholder_ignored",
        reference: row.rawOfferId,
        detail: `Placeholder mapping for ${row.instructorSlug}/${row.mentorshipType} is not a usable offer id.`,
      });
      continue;
    }
    if (kind === "unknown") {
      globalFlags.push({
        flag: "legacy_placeholder_ignored",
        reference: row.rawOfferId,
        detail: `Unparseable offer id for ${row.instructorSlug}/${row.mentorshipType}.`,
      });
      continue;
    }

    const rawTrimmed = row.rawOfferId.trim();
    let crosswalk: OfferCrosswalkRow | undefined;
    let canonicalOfferId: string | null = null;
    let publicOfferToken: string | null = null;

    if (kind === "numeric_id") {
      crosswalk = crosswalkByNumeric.get(rawTrimmed);
      canonicalOfferId = crosswalk?.kajabiOfferId.trim() ?? rawTrimmed;
      publicOfferToken = crosswalk?.publicOfferToken.trim() ?? null;
      if (!crosswalk) {
        flags.add("legacy_token_only_mapping");
        flags.add("mapping_key_not_canonical");
      }
    } else {
      // A token stored in `offer_id` is an alias, not the canonical numeric id.
      crosswalk = crosswalkByToken.get(rawTrimmed);
      publicOfferToken = rawTrimmed;
      canonicalOfferId = crosswalk?.kajabiOfferId.trim() ?? null;
      flags.add("mapping_key_not_canonical");
      if (!crosswalk) flags.add("legacy_token_only_mapping");
    }

    if (row.kajabiOfferUrl) {
      const urlToken = extractPublicOfferToken(row.kajabiOfferUrl);
      if (urlToken && publicOfferToken && urlToken !== publicOfferToken) {
        flags.add("mapping_url_token_mismatch");
      }
      if (urlToken && !publicOfferToken) publicOfferToken = urlToken;
    }

    if (crosswalk) {
      if (
        crosswalk.instructorSlug !== row.instructorSlug ||
        crosswalk.mentorshipType !== row.mentorshipType
      ) {
        flags.add("mapping_conflict");
        globalFlags.push({
          flag: "mapping_conflict",
          reference: rawTrimmed,
          detail: `Mapping row targets ${row.instructorSlug}/${row.mentorshipType} but crosswalk targets ${crosswalk.instructorSlug}/${crosswalk.mentorshipType}.`,
        });
      }
    }

    const billingModel =
      row.billingModel ?? crosswalk?.billingModel ?? "unknown";
    if (billingModel === "unknown") flags.add("billing_model_unknown");
    if (status === "legacy") flags.add("legacy_mapping_alias");

    addCandidate({
      canonicalOfferId,
      publicOfferToken,
      instructorSlug: row.instructorSlug,
      mentorshipType: row.mentorshipType,
      billingModel,
      confidence:
        flags.has("mapping_conflict") || flags.has("legacy_token_only_mapping")
          ? "low"
          : status === "legacy"
            ? "low"
            : flags.has("mapping_key_not_canonical")
              ? "medium"
              : "high",
      sources: new Set<MappingSource>([row.source]),
      flags,
      legacyOnly: status === "legacy" || canonicalOfferId === null,
    });
  }

  // 3. Public checkout URLs on instructor rows are aliases even when absent
  // from the mapping table, but carry low confidence.
  for (const instructor of snapshot.instructors) {
    for (const link of instructor.publicOfferLinks ?? []) {
      const token = extractPublicOfferToken(link.url);
      if (!token) continue;
      if (classifyOfferId(token) === "legacy_placeholder") {
        globalFlags.push({
          flag: "legacy_placeholder_ignored",
          reference: link.url,
          detail: `Public offer URL for ${instructor.slug}/${link.mentorshipType} contains a placeholder token.`,
        });
        continue;
      }
      const crosswalk = crosswalkByToken.get(token);
      const existing = candidates.some(
        (c) =>
          c.instructorSlug === instructor.slug &&
          c.mentorshipType === link.mentorshipType &&
          c.publicOfferToken === token,
      );
      if (existing) continue;
      addCandidate({
        canonicalOfferId: crosswalk?.kajabiOfferId.trim() ?? null,
        publicOfferToken: token,
        instructorSlug: instructor.slug,
        mentorshipType: link.mentorshipType,
        billingModel: link.billingModel ?? crosswalk?.billingModel ?? "unknown",
        confidence: "low",
        sources: new Set<MappingSource>(["checkout_url_only"]),
        flags: new Set<MappingFlag>([
          "checkout_url_only_mapping",
          ...((link.billingModel ?? crosswalk?.billingModel ?? "unknown") === "unknown"
            ? (["billing_model_unknown"] as MappingFlag[])
            : []),
        ]),
        legacyOnly: crosswalk === undefined,
      });
    }
  }

  // Merge duplicate candidates that describe the same target + alias so an
  // identical mapping in multiple sources does not look like multiple offers.
  const merged: Candidate[] = [];
  const findMerge = (c: Candidate): Candidate | undefined =>
    merged.find(
      (m) =>
        m.instructorSlug === c.instructorSlug &&
        m.mentorshipType === c.mentorshipType &&
        ((c.canonicalOfferId !== null &&
          m.canonicalOfferId === c.canonicalOfferId) ||
          (c.publicOfferToken !== null &&
            m.publicOfferToken === c.publicOfferToken) ||
          (c.canonicalOfferId === null &&
            m.canonicalOfferId === null &&
            c.publicOfferToken === null &&
            m.publicOfferToken === null)),
    );
  for (const c of candidates) {
    const hit = findMerge(c);
    if (!hit) {
      merged.push(c);
      continue;
    }
    for (const source of c.sources) hit.sources.add(source);
    for (const flag of c.flags) hit.flags.add(flag);
    hit.legacyOnly = hit.legacyOnly && c.legacyOnly;
    if (hit.billingModel === "unknown" && c.billingModel !== "unknown") {
      hit.billingModel = c.billingModel;
      hit.flags.delete("billing_model_unknown");
    }
    if (
      (hit.canonicalOfferId === null && c.canonicalOfferId !== null) ||
      (hit.publicOfferToken === null && c.publicOfferToken !== null)
    ) {
      hit.canonicalOfferId = hit.canonicalOfferId ?? c.canonicalOfferId;
      hit.publicOfferToken = hit.publicOfferToken ?? c.publicOfferToken;
      hit.confidence = c.confidence;
    }
  }

  const byTarget = new Map<string, ResolvedOffer[]>();
  const byAlias = new Map<string, ResolvedOffer[]>();

  const toResolved = (c: Candidate): ResolvedOffer => {
    const aliasSet = new Set<string>();
    if (c.canonicalOfferId) aliasSet.add(c.canonicalOfferId);
    if (c.publicOfferToken) aliasSet.add(c.publicOfferToken);
    const flags = new Set(c.flags);
    return {
      canonicalOfferId: c.canonicalOfferId,
      publicOfferToken: c.publicOfferToken,
      instructorSlug: c.instructorSlug,
      mentorshipType: c.mentorshipType,
      billingModel: c.billingModel,
      confidence: c.confidence,
      aliases: Array.from(aliasSet).sort(),
      mappingSources: Array.from(c.sources).sort(),
      flags: flags,
      legacyOnly: c.legacyOnly,
    };
  };

  const resolved = merged.map(toResolved);

  for (const offer of resolved) {
    const key = targetKey(offer.instructorSlug, offer.mentorshipType);
    const list = byTarget.get(key) ?? [];
    list.push(offer);
    byTarget.set(key, list);
    for (const alias of offer.aliases) {
      const aliasList = byAlias.get(alias) ?? [];
      if (!aliasList.some((existing) => existing === offer)) aliasList.push(offer);
      byAlias.set(alias, aliasList);
    }
  }

  // Conflict / multiple-active flags live at target/alias level.
  for (const [alias, offers] of byAlias.entries()) {
    const distinctTargets = new Set(
      offers.map((o) => targetKey(o.instructorSlug, o.mentorshipType)),
    );
    if (distinctTargets.size > 1) {
      globalFlags.push({
        flag: "mapping_conflict",
        reference: alias,
        detail: `Offer alias ${alias} maps to multiple targets: ${Array.from(distinctTargets).sort().join(", ")}.`,
      });
      for (const offer of offers) {
        offer.flags.add("mapping_conflict");
        offer.confidence = "low";
      }
    }
  }

  for (const [key, offers] of byTarget.entries()) {
    const activeOffers = offers.filter((o) => !o.legacyOnly);
    if (activeOffers.length > 1) {
      for (const offer of activeOffers) {
        offer.flags.add("multiple_active_offer_mappings");
        if (offer.confidence === "high") offer.confidence = "medium";
      }
      globalFlags.push({
        flag: "multiple_active_offer_mappings",
        reference: key,
        detail: `${key} has ${activeOffers.length} active offer aliases; purchases on any alias combine into one pool.`,
      });
    }
    for (const offer of offers) {
      if (offer.flags.has("mapping_conflict")) {
        globalFlags.push({
          flag: "mapping_conflict",
          reference: key,
          detail: `Mapping conflict for ${key}.`,
        });
      }
    }
  }

  // Canonicalize flags into sorted arrays after all mutations.
  for (const offers of byTarget.values()) {
    for (const offer of offers) {
      offer.flags = new Set(flagsToArray(offer.flags));
    }
  }

  // Deduplicate global flags.
  const seenGlobal = new Set<string>();
  const dedupedGlobal = globalFlags.filter((f) => {
    const id = `${f.flag}|${f.reference}|${f.detail}`;
    if (seenGlobal.has(id)) return false;
    seenGlobal.add(id);
    return true;
  });

  return { byTarget, byAlias, globalFlags: dedupedGlobal };
}

function pickResolvedOffer(
  byAlias: Map<string, ResolvedOffer[]>,
  offerRef: string,
): { kind: "found"; offer: ResolvedOffer } | { kind: "missing" } | { kind: "ambiguous"; count: number } {
  const normalized = normalizeOfferRef(offerRef);
  const matches = byAlias.get(normalized) ?? [];
  if (matches.length === 0) return { kind: "missing" };
  // Prefer active canonical matches over legacy-only aliases.
  const active = matches.filter((m) => !m.legacyOnly);
  const pool = active.length > 0 ? active : matches;
  if (pool.length === 1) return { kind: "found", offer: pool[0] };

  // Multiple aliases for the same target are fine (one pool); multiple
  // distinct targets are ambiguous and must not be guessed.
  const targets = new Set(pool.map((p) => targetKey(p.instructorSlug, p.mentorshipType)));
  if (targets.size === 1) {
    // Choose the highest-confidence entry deterministically.
    const sorted = [...pool].sort((a, b) => {
      const rank: Record<MappingConfidence, number> = { high: 0, medium: 1, low: 2, none: 3 };
      return rank[a.confidence] - rank[b.confidence];
    });
    return { kind: "found", offer: sorted[0] };
  }
  return { kind: "ambiguous", count: targets.size };
}

export function computePurchaseLedger(
  purchases: PurchaseEvent[],
  resolution: MappingResolutionSummary,
  rosterSlugs?: Set<string>,
): PurchaseLedgerResult {
  const consumedByTarget = new Map<string, number>();
  const flagsByTarget = new Map<string, Set<PurchaseFlag>>();
  const globalFlags: PurchaseLedgerResult["globalFlags"] = [];

  const stats: PurchaseLedgerResult["stats"] = {
    inputRows: purchases.length,
    dedupedTransactions: 0,
    eligiblePaidRows: 0,
    excludedRows: 0,
    unmatchedRows: 0,
    refundsApplied: 0,
    duplicatesCollapsed: 0,
    subscriptionsCollapsed: 0,
  };

  type GroupedRow = {
    index: number;
    event: PurchaseEvent;
    resolved: ResolvedOffer | null;
  };
  const groups = new Map<string, GroupedRow[]>();

  purchases.forEach((event, index) => {
    const key =
      event.transactionId.trim().length > 0
        ? `txn:${event.transactionId.trim()}`
        : `row:${index}`;
    if (event.transactionId.trim().length === 0) {
      globalFlags.push({
        flag: "missing_transaction_id",
        reference: `row:${index}`,
        detail: "Purchase row has no transaction id; treated as ungrouped (not replay-safe).",
      });
    }
    const list = groups.get(key) ?? [];
    const picked = pickResolvedOffer(resolution.byAlias, event.offerRef);
    let resolved: ResolvedOffer | null = null;
    if (picked.kind === "found") {
      resolved = picked.offer;
    } else if (picked.kind === "missing") {
      stats.unmatchedRows += 1;
      globalFlags.push({
        flag: "unmatched_purchase_offer",
        reference: event.offerRef,
        detail: `Purchase ${event.transactionId || `row:${index}`} references an offer with no usable mapping.`,
      });
    } else {
      stats.unmatchedRows += 1;
      globalFlags.push({
        flag: "ambiguous_purchase_offer",
        reference: event.offerRef,
        detail: `Purchase ${event.transactionId || `row:${index}`} references an offer mapped to ${picked.count} targets.`,
      });
    }
    list.push({ index, event, resolved });
    groups.set(key, list);
  });

  stats.dedupedTransactions = groups.size;

  const addTargetFlag = (target: string, flag: PurchaseFlag): void => {
    const set = flagsByTarget.get(target) ?? new Set<PurchaseFlag>();
    set.add(flag);
    flagsByTarget.set(target, set);
  };

  const addConsumed = (target: string, units: number): void => {
    if (units === 0) return;
    consumedByTarget.set(target, (consumedByTarget.get(target) ?? 0) + units);
  };

  for (const [groupKey, rows] of groups.entries()) {
    const resolvedRows = rows.filter(
      (r): r is GroupedRow & { resolved: ResolvedOffer } => r.resolved !== null,
    );
    const unresolvedRows = rows.length - resolvedRows.length;

    // If identical transaction rows disagree on target, refuse to attribute.
    const targets = new Set(
      resolvedRows.map((r) =>
        targetKey(r.resolved.instructorSlug, r.resolved.mentorshipType),
      ),
    );
    if (targets.size > 1) {
      globalFlags.push({
        flag: "ambiguous_purchase_offer",
        reference: groupKey,
        detail: `Transaction ${groupKey} resolves to multiple targets: ${Array.from(targets).sort().join(", ")}.`,
      });
      continue;
    }
    if (resolvedRows.length === 0) continue;

    const target = Array.from(targets)[0];
    const { slug } = splitTargetKey(target);
    if (rosterSlugs && !rosterSlugs.has(slug)) {
      addTargetFlag(target, "purchase_for_unknown_instructor");
      globalFlags.push({
        flag: "purchase_for_unknown_instructor",
        reference: groupKey,
        detail: `Purchase target ${slug} is not in the 15-instructor roster.`,
      });
    }

    const baseOffer = resolvedRows[0].resolved;
    const qtySet = new Set<number>();
    for (const row of resolvedRows) {
      qtySet.add(normalizeQuantity(row.event.quantity));
    }
    if (qtySet.size > 1) {
      addTargetFlag(target, "duplicate_quantity_conflict");
      globalFlags.push({
        flag: "duplicate_quantity_conflict",
        reference: groupKey,
        detail: `Duplicate rows for ${groupKey} disagree on quantity: ${Array.from(qtySet).sort().join(", ")}. Using max.`,
      });
    }
    const quantity = Math.max(...qtySet);

    const statuses = new Set(resolvedRows.map((r) => r.event.status));
    const hasPaid = statuses.has("paid");
    const hasRefunded = statuses.has("refunded");
    const hasCanceled = statuses.has("canceled");
    const hasPartial = statuses.has("partially_refunded");
    const onlyNonBillable = resolvedRows.every(
      (r) => r.event.status === "pending" || r.event.status === "failed",
    );
    const isLifecycleTransition =
      (hasPaid && (hasRefunded || hasCanceled)) ||
      (!hasPaid && (hasRefunded || hasCanceled));

    // Collapse duplicate/replayed purchase events for the same transaction.
    // A paid + refunded/canceled pair is a lifecycle transition, not a replay.
    if (resolvedRows.length > 1 && !isLifecycleTransition) {
      const eventTypes = new Set(
        resolvedRows.map((r) => r.event.eventType ?? "").filter(Boolean),
      );
      if (eventTypes.size > 1) {
        addTargetFlag(target, "duplicate_purchase_event_collapsed");
        globalFlags.push({
          flag: "duplicate_purchase_event_collapsed",
          reference: groupKey,
          detail: `Transaction ${groupKey} arrived as multiple event types (${Array.from(eventTypes).sort().join(", ")}); counted once in shadow expected spots.`,
        });
      } else {
        addTargetFlag(target, "duplicate_transaction_row_collapsed");
      }
      stats.duplicatesCollapsed += resolvedRows.length - 1;
    }

    if (onlyNonBillable) {
      stats.excludedRows += resolvedRows.length;
      addTargetFlag(target, "excluded_pending_or_failed");
      continue;
    }

    if (hasPaid && hasRefunded) {
      stats.refundsApplied += 1;
      addTargetFlag(target, "refund_matched_to_purchase");
      continue;
    }
    if (!hasPaid && hasRefunded) {
      stats.refundsApplied += 1;
      addTargetFlag(target, "orphan_refund");
      globalFlags.push({
        flag: "orphan_refund",
        reference: groupKey,
        detail: `Refund for ${groupKey} has no matching paid row; consumed stays 0 and needs ledger review.`,
      });
      continue;
    }
    if (!hasPaid && hasCanceled) {
      stats.excludedRows += resolvedRows.length;
      addTargetFlag(target, "canceled_released");
      continue;
    }
    if (hasCanceled) {
      // paid + canceled: cancellation released the seat.
      stats.excludedRows += resolvedRows.length;
      addTargetFlag(target, "canceled_released");
      continue;
    }
    if (!hasPaid) {
      // e.g. partially_refunded without a paid row.
      stats.excludedRows += resolvedRows.length;
      addTargetFlag(target, "excluded_pending_or_failed");
      continue;
    }

    if (hasPartial) {
      addTargetFlag(target, "partial_refund_conservative_consumed");
    }

    const mappingFlags = baseOffer.flags;
    if (mappingFlags.has("legacy_mapping_alias") || baseOffer.legacyOnly) {
      addTargetFlag(target, "legacy_mapping_purchase");
    }
    if (
      resolvedRows.some(
        (r) =>
          classifyOfferId(r.event.offerRef) !== "numeric_id" ||
          extractPublicOfferToken(r.event.offerRef) !== null,
      )
    ) {
      addTargetFlag(target, "purchase_used_public_token_alias");
    }

    stats.eligiblePaidRows += resolvedRows.length;

    if (baseOffer.billingModel === "subscription") {
      const subscriptionGroups = new Map<string, GroupedRow[]>();
      for (const row of resolvedRows) {
        const subId = row.event.subscriptionId?.trim();
        const key = subId && subId.length > 0 ? `sub:${subId}` : `txn:${groupKey}`;
        const list = subscriptionGroups.get(key) ?? [];
        list.push(row);
        subscriptionGroups.set(key, list);
      }
      if (resolvedRows.length > 1 && subscriptionGroups.size === 1) {
        // Multiple rows for the same subscription transaction: count one seat.
        const first = subscriptionGroups.values().next().value as GroupedRow[];
        if (first.length > 1 && resolvedRows.some((r) => r.event.isRenewal)) {
          stats.subscriptionsCollapsed += first.length - 1;
          addTargetFlag(target, "subscription_renewal_collapsed");
        }
      }
      // Count one seat per subscription id; if no subscription id exists on a
      // renewal, flag and count as an ungrouped seat.
      let seats = 0;
      for (const rowsForSub of subscriptionGroups.values()) {
        const subIds = new Set(
          rowsForSub
            .map((r) => r.event.subscriptionId?.trim() ?? "")
            .filter(Boolean),
        );
        if (subIds.size === 0 && rowsForSub.some((r) => r.event.isRenewal)) {
          addTargetFlag(target, "subscription_renewal_without_subscription_id");
          addTargetFlag(target, "subscription_renewal_collapsed");
          seats += 1;
        } else {
          seats += 1;
        }
      }
      addConsumed(target, seats);
    } else {
      addConsumed(target, quantity);
    }
  }

  // Subscription renewals may arrive as separate transactions with the same
  // subscriptionId. Collapse those to one consumed seat as well.
  const subscriptionTransactions = new Map<
    string,
    { target: string; quantity: number; subscriptionId: string }
  >();
  for (const [groupKey, rows] of groups.entries()) {
    const paid = rows.find(
      (r) => r.event.status === "paid" && r.resolved !== null,
    );
    if (!paid || !paid.resolved) continue;
    if (paid.resolved.billingModel !== "subscription") continue;
    const subId = paid.event.subscriptionId?.trim();
    if (!subId) continue;
    const target = targetKey(
      paid.resolved.instructorSlug,
      paid.resolved.mentorshipType,
    );
    subscriptionTransactions.set(groupKey, {
      target,
      quantity: normalizeQuantity(paid.event.quantity),
      subscriptionId: subId,
    });
  }

  const seatsBySubscription = new Map<string, Set<string>>();
  for (const [groupKey, info] of subscriptionTransactions.entries()) {
    const seats = seatsBySubscription.get(info.subscriptionId) ?? new Set<string>();
    seats.add(groupKey);
    seatsBySubscription.set(info.subscriptionId, seats);
  }

  // Adjust: for any subscription with >1 paid transaction, remove duplicate
  // seats (keep 1) and flag the target.
  for (const [subId, txns] of seatsBySubscription.entries()) {
    if (txns.size <= 1) continue;
    const txnList = Array.from(txns);
    const firstInfo = subscriptionTransactions.get(txnList[0]);
    if (!firstInfo) continue;
    // Each txn was counted as 1 seat above; subtract (txns.size - 1).
    addConsumed(firstInfo.target, -(txns.size - 1));
    stats.subscriptionsCollapsed += txns.size - 1;
    addTargetFlag(firstInfo.target, "subscription_renewal_collapsed");
    globalFlags.push({
      flag: "subscription_renewal_collapsed",
      reference: subId,
      detail: `Subscription ${subId} has ${txns.size} paid transactions (renewals); collapsed to one seat.`,
    });
  }

  const consumedByInstructor = new Map<string, number>();
  for (const [target, units] of consumedByTarget.entries()) {
    const { slug } = splitTargetKey(target);
    consumedByInstructor.set(
      slug,
      (consumedByInstructor.get(slug) ?? 0) + units,
    );
  }

  // Normalize target flags to Sets (already Sets) and expose only consumed
  // non-zero targets in maps; consumers check default 0.
  return {
    consumedByTarget,
    consumedByInstructor,
    stats,
    flagsByTarget,
    globalFlags,
  };
}

function mappingFlagsForTarget(
  resolution: MappingResolutionSummary,
  slug: string,
  type: MentorshipType,
): { flags: Set<string>; primary: ResolvedOffer | null; resolved: ResolvedOffer[] } {
  const resolved = resolution.byTarget.get(targetKey(slug, type)) ?? [];
  const rank: Record<MappingConfidence, number> = {
    high: 0,
    medium: 1,
    low: 2,
    none: 3,
  };
  const primary =
    [...resolved].sort((a, b) => {
      if (a.legacyOnly !== b.legacyOnly) return a.legacyOnly ? 1 : -1;
      return rank[a.confidence] - rank[b.confidence];
    })[0] ?? null;
  const flags = new Set<string>();
  if (primary) {
    for (const flag of primary.flags) flags.add(flag);
    for (const offer of resolved) {
      if (offer === primary) continue;
      if (offer.legacyOnly) flags.add("legacy_mapping_alias");
      if (offer.flags.has("mapping_conflict")) flags.add("mapping_conflict");
    }
  } else {
    flags.add("missing_offer_mapping");
  }
  return { flags, primary, resolved };
}

export function compareKajabiInventoryShadow(
  snapshot: ShadowSnapshot,
): ShadowReport {
  const resolution = resolveOfferMappings(snapshot);
  const rosterSlugs = new Set(snapshot.instructors.map((i) => i.slug));
  const ledger = computePurchaseLedger(snapshot.purchases, resolution, rosterSlugs);

  const rows: ShadowInstructorRow[] = [];

  for (const instructor of snapshot.instructors) {
    const type: MentorshipType = "one-on-one";
    const key = targetKey(instructor.slug, type);
    const { flags: mappingFlags, primary, resolved } = mappingFlagsForTarget(
      resolution,
      instructor.slug,
      type,
    );
    const flags = new Set<string>(mappingFlags);
    for (const flag of ledger.flagsByTarget.get(key) ?? []) flags.add(flag);

    const consumed = ledger.consumedByTarget.get(key) ?? 0;
    const storedLimit = instructor.storedLimit;
    const platformSpots = instructor.platformSpots;
    const expectedSpots =
      storedLimit === null ? null : storedLimit - consumed;

    if (!instructor.platformVisible || platformSpots === null) {
      flags.add("stale_instructor_no_platform_row");
    }
    if (expectedSpots !== null && expectedSpots < 0) {
      flags.add("negative_expected_spots");
    }

    const hasCanonical = primary !== null && primary.confidence !== "none";
    const hasConflict = primary?.flags.has("mapping_conflict") ?? false;
    const mappingConfidence: MappingConfidence = !hasCanonical
      ? "none"
      : hasConflict
        ? "low"
        : primary.confidence;

    let status: ShadowInstructorRow["status"];
    let delta: number | null = null;
    if (
      storedLimit === null ||
      platformSpots === null ||
      expectedSpots === null ||
      !hasCanonical ||
      hasConflict
    ) {
      status = "unknown";
    } else {
      delta = platformSpots - expectedSpots;
      status = delta === 0 ? "match" : "drift";
    }
    // Do not add misleading missing_offer_mapping flag to resolved rows.
    if (hasCanonical) flags.delete("missing_offer_mapping");
    if (!instructor.platformVisible || platformSpots === null) {
      flags.add("stale_instructor_no_platform_row");
    }

    rows.push({
      slug: instructor.slug,
      mentorshipType: type,
      canonicalOfferId: primary?.canonicalOfferId ?? null,
      publicOfferToken: primary?.publicOfferToken ?? null,
      mappingSources: Array.from(
        new Set(resolved.flatMap((o) => o.mappingSources)),
      ).sort(),
      mappingConfidence,
      storedLimit,
      cumulativePurchases: consumed,
      expectedSpots,
      platformSpots,
      delta,
      status,
      flags: flagsToArray(flags),
    });
  }

  const confidence: Record<MappingConfidence, number> = {
    high: 0,
    medium: 0,
    low: 0,
    none: 0,
  };
  for (const row of rows) confidence[row.mappingConfidence] += 1;

  const differences = rows
    .filter(
      (row): row is ShadowInstructorRow & {
        expectedSpots: number;
        platformSpots: number;
        delta: number;
      } =>
        row.status === "drift" &&
        row.expectedSpots !== null &&
        row.platformSpots !== null &&
        row.delta !== null,
    )
    .map((row) => ({
      slug: row.slug,
      expectedSpots: row.expectedSpots,
      platformSpots: row.platformSpots,
      delta: row.delta,
      flags: row.flags,
    }));

  const groupRelevantSlugs = new Set<string>();
  for (const row of snapshot.crosswalks) {
    if (row.mentorshipType === "group") groupRelevantSlugs.add(row.instructorSlug);
  }
  for (const row of snapshot.mappings) {
    if (row.mentorshipType === "group") groupRelevantSlugs.add(row.instructorSlug);
  }
  for (const instructor of snapshot.instructors) {
    if ((instructor.publicOfferLinks ?? []).some((l) => l.mentorshipType === "group")) {
      groupRelevantSlugs.add(instructor.slug);
    }
  }
  const groupOffers = snapshot.instructors
    .filter((instructor) => groupRelevantSlugs.has(instructor.slug))
    .map((instructor) => {
      const groupMap = mappingFlagsForTarget(resolution, instructor.slug, "group");
      return {
        slug: instructor.slug,
        mentorshipType: "group" as MentorshipType,
        resolved: groupMap.primary !== null && !groupMap.primary.legacyOnly,
        flags: flagsToArray(groupMap.flags),
      };
    });

  const globalFlags: ShadowReport["globalFlags"] = [
    ...resolution.globalFlags.map((f) => ({
      kind: "mapping" as const,
      flag: f.flag,
      reference: f.reference,
      detail: f.detail,
    })),
    ...ledger.globalFlags.map((f) => ({
      kind: "purchase" as const,
      flag: f.flag,
      reference: f.reference,
      detail: f.detail,
    })),
  ];

  return {
    fixtureOnly: snapshot.fixture?.fixtureOnly ?? false,
    rosterCount: snapshot.instructors.length,
    coverage: {
      compared: rows.filter((r) => r.status !== "unknown").length,
      match: rows.filter((r) => r.status === "match").length,
      drift: rows.filter((r) => r.status === "drift").length,
      unknown: rows.filter((r) => r.status === "unknown").length,
      confidence,
      canonicalNumericResolved: rows.filter(
        (r) => r.canonicalOfferId !== null && /^\d+$/.test(r.canonicalOfferId),
      ).length,
      tokenOnlyMapped: rows.filter(
        (r) =>
          r.canonicalOfferId === null && r.publicOfferToken !== null,
      ).length,
      legacyAliasPresent: rows.filter((r) =>
        r.flags.includes("legacy_mapping_alias") ||
        r.flags.includes("legacy_token_only_mapping"),
      ).length,
      missingOrAmbiguousMapping: rows.filter(
        (r) =>
          r.mappingConfidence === "none" ||
          r.flags.includes("mapping_conflict"),
      ).length,
    },
    purchaseStats: ledger.stats,
    rows,
    differences,
    propertyEdgeCases: { groupOffers },
    globalFlags,
  };
}
