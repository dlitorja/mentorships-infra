/**
 * Webhook-led Kajabi inventory sync shadow / alert-only prototype (Tech Queue #59).
 *
 * Pure simulation only:
 * - no network, no database, no vendor calls, no platform/Kajabi writes;
 * - no live alerts/notifications (dry-run payload/log only);
 * - no Kajabi Public API add-on or plan dependency;
 * - synthetic fixtures carry all limits, events and availability samples.
 *
 * Canonicalization, crosswalk resolution and mapping flags are shared with
 * `kajabiInventoryShadow.ts`.
 */

import { createHash } from "node:crypto";
import {
  classifyOfferId,
  extractPublicOfferToken,
  isIsoUtcTimestamp,
  mappingFlagsForTarget,
  pickResolvedOffer,
  resolveOfferMappings,
  targetKey,
  type InstructorSnapshot,
  type MappingConfidence,
  type MappingResolutionSummary,
  type MentorshipType,
  type OfferCrosswalkRow,
  type OfferMappingRow,
  type ResolvedOffer,
} from "./kajabiInventoryShadow";

export type ShadowEventSource =
  | "kajabi_webhook"
  | "manual_admin"
  | "purchase_email_evidence";

export type StoredLimitSource =
  | "manual_config_snapshot"
  | "legacy_sql_snapshot"
  | "fixture_synthetic"
  | "instructor_snapshot";

export type StoredLimitSnapshot = {
  instructorSlug: string;
  mentorshipType: MentorshipType;
  storedLimit: number;
  source: StoredLimitSource;
  /** ISO timestamp; the latest snapshot at/before evaluation wins. */
  effectiveAt: string;
  canonicalOfferId?: string;
  /** Snapshot version/actor/approval metadata (required for audited manual capacity changes). */
  version?: string;
  actorRef?: string;
  approvalRef?: string;
  approvedBy?: string;
  approvedAt?: string;
  note?: string;
};

export type StoredLimitResolution = {
  byTarget: Map<
    string,
    {
      storedLimit: number | null;
      source: StoredLimitSource;
      effectiveAt: string | null;
      canonicalOfferId: string | null;
      confidence: MappingConfidence;
      version: string | null;
      actorRef: string | null;
      approvalRef: string | null;
    }
  >;
  flags: Array<{ target: string; flag: string; detail: string }>;
  resolvedCount: number;
  missingCount: number;
};

export type PurchaseShadowEvent = {
  kind: "purchase";
  eventId: string;
  offerRef: string;
  transactionId?: string;
  paymentTransactionId?: string;
  subscriptionId?: string;
  isRenewal?: boolean;
  quantity?: number;
  rawEventType?: string;
  source?: ShadowEventSource;
  memberEmailHash?: string;
  kajabiPurchaseId?: string;
  occurredAt?: string;
  receivedAt?: string;
};

export type RefundShadowEvent = {
  kind: "refund";
  eventId: string;
  refundId?: string;
  offerRef?: string;
  transactionId?: string;
  paymentTransactionId?: string;
  subscriptionId?: string;
  refundType: "full" | "partial";
  quantity?: number;
  source?: ShadowEventSource;
  evidenceRef?: string;
  occurredAt?: string;
  receivedAt?: string;
};

export type CancelShadowEvent = {
  kind: "cancel";
  eventId: string;
  cancelId?: string;
  offerRef?: string;
  transactionId?: string;
  paymentTransactionId?: string;
  subscriptionId?: string;
  quantity?: number;
  source?: ShadowEventSource;
  evidenceRef?: string;
  occurredAt?: string;
  receivedAt?: string;
};

export type LimitSetShadowEvent = {
  kind: "limit_set";
  eventId: string;
  adjustmentId?: string;
  instructorSlug: string;
  mentorshipType: MentorshipType;
  newLimit: number;
  actorRef?: string;
  approvalRef?: string;
  version?: string;
  reason?: string;
  occurredAt?: string;
  receivedAt?: string;
};

export type SoldCorrectionShadowEvent = {
  kind: "sold_correction";
  eventId: string;
  correctionId?: string;
  instructorSlug: string;
  mentorshipType: MentorshipType;
  soldDelta: number;
  actorRef?: string;
  reason?: string;
  evidenceRef?: string;
  occurredAt?: string;
  receivedAt?: string;
};

export type CapacityAdjustmentKind =
  | "platform_native_checkout"
  | "platform_hold"
  | "hold_release"
  | "seat_release"
  | "manual_edit"
  | "manual_adjustment";

export type CapacityAdjustmentShadowEvent = {
  kind: "capacity_adjustment";
  eventId: string;
  adjustmentId?: string;
  capacityAdjustmentId?: string;
  instructorSlug: string;
  mentorshipType: MentorshipType;
  /**
   * Signed integer added to expected remaining spots:
   * expectedRemaining = storedLimit - netEligiblePurchases + capacityAdjustment.
   * Positive releases capacity (hold/seat release); negative consumes capacity
   * (platform-native checkout/hold/manual reduction).
   */
  delta: number;
  adjustmentKind: CapacityAdjustmentKind;
  actorRef?: string;
  reason?: string;
  approvalRef?: string;
  evidenceRef?: string;
  occurredAt?: string;
  receivedAt?: string;
};

export type WebhookShadowEvent =
  | PurchaseShadowEvent
  | RefundShadowEvent
  | CancelShadowEvent
  | LimitSetShadowEvent
  | SoldCorrectionShadowEvent
  | CapacityAdjustmentShadowEvent;

export type SimulatedPlatformAction =
  | "would_decrement"
  | "would_increment"
  | "would_skip_duplicate"
  | "would_skip_renewal"
  | "would_reject_insufficient"
  | "would_reject_unmapped"
  | "would_skip_flagged"
  | "would_update_limit_state"
  | "would_update_sold_state"
  | "would_update_adjustment_state"
  | "would_reject_invalid";

export type ShadowOutcomeStatus =
  | "applied"
  | "applied_no_change"
  | "duplicate_ignored"
  | "conflict_ignored"
  | "flagged_no_change"
  | "orphan_flagged"
  | "unmapped_offer"
  | "rejected_invalid";

export type WebhookShadowEventOutcome = {
  eventId: string;
  kind: WebhookShadowEvent["kind"];
  source: ShadowEventSource;
  dryRun: true;
  status: ShadowOutcomeStatus;
  target: string | null;
  instructorSlug: string | null;
  mentorshipType: MentorshipType | null;
  canonicalOfferId: string | null;
  publicOfferToken: string | null;
  quantity: number | null;
  soldBefore: number | null;
  soldAfter: number | null;
  remainingBefore: number | null;
  remainingAfter: number | null;
  flags: string[];
  simulatedPlatformAction: SimulatedPlatformAction;
  wrotePlatform: false;
  wroteKajabi: false;
  evidenceRefs: string[];
  actorRef?: string;
  reason?: string;
  occurredAt?: string;
};

export type AuditPurchaseRecord = {
  identityKey: string;
  aliases: string[];
  target: string;
  instructorSlug: string;
  mentorshipType: MentorshipType;
  transactionId?: string;
  paymentTransactionId?: string;
  subscriptionId?: string;
  kajabiPurchaseId?: string;
  quantity: number;
  soldUnits: number;
  status:
    | "active"
    | "refunded"
    | "canceled"
    | "recorded_no_seat";
  appliedEventIds: string[];
  rawEventTypes: string[];
};

export type ShadowTargetState = {
  target: string;
  instructorSlug: string;
  mentorshipType: MentorshipType;
  canonicalOfferId: string | null;
  publicOfferToken: string | null;
  mappingConfidence: MappingConfidence;
  mappingFlags: string[];
  storedLimit: number | null;
  storedLimitSource: StoredLimitSource | null;
  storedLimitEffectiveAt: string | null;
  storedLimitVersion: string | null;
  storedLimitActorRef: string | null;
  storedLimitApprovalRef: string | null;
  capacityAdjustment: number;
  sold: number;
  remaining: number | null;
  platformSpots: number | null;
  platformVisible: boolean;
  drift: number | null;
  activeSubscriptionIds: string[];
  flags: string[];
};

export type PublicCheckoutAvailabilitySnapshot = {
  instructorSlug: string;
  mentorshipType: MentorshipType;
  offerToken: string;
  checkedAt: string;
  status: "available" | "sold_out" | "unavailable" | "unknown";
  quantityRemaining: number | null;
  priceType?: "one_time" | "subscription" | "unknown";
  source: "public_checkout_api" | "fixture_synthetic";
};

export type PublicCheckoutReadRequest = {
  instructorSlug: string;
  mentorshipType: MentorshipType;
  offerToken: string;
  method: "GET";
  url: string;
  credentialRequired: false;
  write: false;
};

export type PublicAvailabilityRow = {
  instructorSlug: string;
  mentorshipType: MentorshipType;
  offerToken: string;
  checkedAt: string;
  publicStatus: PublicCheckoutAvailabilitySnapshot["status"];
  publicRemaining: number | null;
  expectedRemaining: number | null;
  platformSpots: number | null;
  remainingDelta: number | null;
  statusConsistent: boolean | null;
  flags: string[];
};

export type PublicAvailabilityReport = {
  rows: PublicAvailabilityRow[];
  unmatched: Array<{
    instructorSlug: string;
    mentorshipType: MentorshipType;
    offerToken: string;
    flags: string[];
  }>;
  missing: Array<{
    instructorSlug: string;
    mentorshipType: MentorshipType;
    flags: string[];
  }>;
  coverage: {
    expectedTargets: number;
    matched: number;
    drift: number;
    statusMismatch: number;
    missing: number;
    unmatched: number;
  };
};

export type PurchaseEmailEvidence = {
  resendEmailId: string;
  receivedAt: string;
  fromAddressRef?: string;
  subject: string;
  forwarded?: boolean;
  parseOutcome: "parsed" | "skipped_no_match" | "skipped_bodyless" | "error";
  offerTitle?: string;
  purchaseType?: "one-on-one" | "group" | "unknown";
  instructorName?: string;
  studentEmailHash?: string;
  kajabiPurchaseId?: string;
  kajabiContactId?: string;
  conflictWithEmailId?: string;
  source?: "resend_inbox" | "fixture_synthetic";
};

export type PurchaseEmailAuditRow = {
  resendEmailId: string;
  receivedAt: string;
  parseOutcome: PurchaseEmailEvidence["parseOutcome"];
  kajabiPurchaseId: string | null;
  matchStatus:
    | "matched"
    | "unmatched"
    | "ambiguous"
    | "duplicate_non_seat"
    | "unparseable"
    | "skipped"
    | "conflict";
  matchedTarget: string | null;
  matchedPurchaseStatus: string | null;
  flags: string[];
};

export type PurchaseEmailAuditReport = {
  totalEmails: number;
  parsedEmails: number;
  skippedEmails: number;
  matchedEmails: number;
  unmatchedEmails: number;
  duplicatePurchaseIds: number;
  conflictEmails: number;
  rows: PurchaseEmailAuditRow[];
  fieldCoverage: Record<string, number>;
  availableData: string[];
  notAvailableFromEmail: string[];
  evidenceNeeded: string[];
};

export type ShadowAlertType =
  | "kajabi_inventory_drift"
  | "kajabi_public_checkout_drift"
  | "kajabi_ledger_event_anomaly"
  | "kajabi_mapping_exception"
  | "kajabi_email_audit_exception";

export type ShadowAlertSeverity = "warning" | "critical";

export type ShadowAlertEnvelope = {
  schemaVersion: "kajabi-inventory-shadow-alert/v1";
  alertType: ShadowAlertType;
  severity: ShadowAlertSeverity;
  dedupeKey: string;
  dryRun: true;
  deliveryMode: "dry_run";
  liveSend: false;
  generatedFor: string | null;
  source: "kajabi_webhook_ledger_shadow";
  instructorSlug?: string;
  mentorshipType?: MentorshipType;
  canonicalOfferId?: string | null;
  publicOfferToken?: string | null;
  expectedRemaining?: number | null;
  platformSpots?: number | null;
  publicRemaining?: number | null;
  driftAmount?: number | null;
  flags: string[];
  eventIds: string[];
  evidenceRefs: string[];
  recommendedAction: "review_only_no_write";
  message: string;
};

export type ShadowAlertLogEntry = {
  loggedAt: string | null;
  dedupeKey: string;
  alertType: ShadowAlertType;
  severity: ShadowAlertSeverity;
  instructorSlug?: string;
  summary: string;
  delivered: false;
  liveSend: false;
};

export type ShadowAlertLog = {
  mode: "dry_run_shadow_only";
  delivered: false;
  liveSends: 0;
  entries: ShadowAlertLogEntry[];
};

export type WebhookShadowInput = {
  fixture?: {
    fixtureOnly: boolean;
    description: string;
    sources: string[];
  };
  instructors: InstructorSnapshot[];
  crosswalks: OfferCrosswalkRow[];
  mappings: OfferMappingRow[];
  storedLimits?: StoredLimitSnapshot[];
  events: WebhookShadowEvent[];
  publicAvailability?: PublicCheckoutAvailabilitySnapshot[];
  purchaseEmails?: PurchaseEmailEvidence[];
  asOf?: string;
};

export type WebhookInventoryShadowResult = {
  fixtureOnly: boolean;
  dryRun: true;
  safety: {
    platformWrites: 0;
    kajabiWrites: 0;
    liveNotifications: 0;
    networkCalls: 0;
    dryRunOnly: true;
  };
  mappingCoverage: {
    targets: number;
    canonicalNumericResolved: number;
    highConfidence: number;
    mediumConfidence: number;
    lowConfidence: number;
    missingOrConflict: number;
  };
  storedLimitCoverage: {
    resolved: number;
    missing: number;
    flags: Array<{ target: string; flag: string; detail: string }>;
  };
  ledger: {
    targets: ShadowTargetState[];
    outcomes: WebhookShadowEventOutcome[];
    purchaseRecords: AuditPurchaseRecord[];
    auditTrailSummary: {
      eventsProcessed: number;
      applied: number;
      appliedNoChange: number;
      duplicatesIgnored: number;
      conflictsIgnored: number;
      flaggedNoChange: number;
      orphansFlagged: number;
      unmapped: number;
      rejectedInvalid: number;
      eventIds: string[];
      evidenceRefs: string[];
    };
  };
  publicAvailability: PublicAvailabilityReport;
  emailAudit: PurchaseEmailAuditReport;
  alerts: ShadowAlertEnvelope[];
  alertLog: ShadowAlertLog;
};

type TrackedPurchase = {
  identityKey: string;
  aliases: Set<string>;
  target: string;
  transactionId?: string;
  paymentTransactionId?: string;
  subscriptionId?: string;
  kajabiPurchaseId?: string;
  quantity: number;
  soldUnits: number;
  status: AuditPurchaseRecord["status"];
  appliedEventIds: string[];
  rawEventTypes: string[];
  partialRefundIds: string[];
};

type TrackedSubscription = {
  subscriptionId: string;
  target: string;
  active: boolean;
  initialPurchaseIdentityKey: string;
  activePurchaseIdentityKey: string | null;
  purchaseIdentityKeys: string[];
  transactionAliases: Set<string>;
  releasedReason?: string;
};

type InternalTargetState = {
  target: string;
  instructorSlug: string;
  mentorshipType: MentorshipType;
  canonicalOfferId: string | null;
  publicOfferToken: string | null;
  mappingConfidence: MappingConfidence;
  mappingFlags: Set<string>;
  storedLimit: number | null;
  storedLimitSource: StoredLimitSource | null;
  storedLimitEffectiveAt: string | null;
  /** Original capacity snapshot baseline effective time; limit_set events do not move it. */
  storedLimitBaselineEffectiveAt: string | null;
  storedLimitVersion: string | null;
  storedLimitActorRef: string | null;
  storedLimitApprovalRef: string | null;
  capacityAdjustment: number;
  sold: number;
  platformSpots: number | null;
  platformVisible: boolean;
  flags: Set<string>;
};

type InternalLedgerContext = {
  resolution: MappingResolutionSummary;
  states: Map<string, InternalTargetState>;
  limits: StoredLimitResolution;
  platformByTarget: Map<
    string,
    { platformSpots: number | null; platformVisible: boolean }
  >;
  processedEventIds: Map<string, string>;
  refundIds: Map<string, string>;
  cancelIds: Map<string, string>;
  adjustmentIds: Map<string, string>;
  correctionIds: Map<string, string>;
  capacityAdjustmentIds: Map<string, string>;
  purchasesByKey: Map<string, TrackedPurchase>;
  purchaseAliasIndex: Map<string, string>;
  subscriptions: Map<string, TrackedSubscription>;
  outcomes: WebhookShadowEventOutcome[];
};

const EMPTY_LIMIT_RESOLUTION: StoredLimitResolution = {
  byTarget: new Map(),
  flags: [],
  resolvedCount: 0,
  missingCount: 0,
};

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(",")}}`;
}

function sortedFlags(flags: Iterable<string>): string[] {
  return Array.from(new Set(flags)).sort();
}

function normalizeQuantity(quantity: number | undefined): number {
  if (quantity === undefined) return 1;
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new Error(`Invalid purchase quantity: ${String(quantity)}`);
  }
  return quantity;
}

function normalizeRef(raw: string): string {
  const trimmed = raw.trim();
  const token = extractPublicOfferToken(trimmed);
  return token ?? trimmed;
}

function remainingFor(
  state: Pick<
    InternalTargetState,
    "storedLimit" | "sold" | "capacityAdjustment"
  >,
): number | null {
  return state.storedLimit === null
    ? null
    : state.storedLimit - state.sold + state.capacityAdjustment;
}

function eventEffectiveTime(
  event: Pick<WebhookShadowEvent, "occurredAt" | "receivedAt">,
): string | null {
  // The event's occurrence time is the effective time; fall back to receipt
  // time only when occurrence time is unavailable/unparseable.
  for (const candidate of [event.occurredAt, event.receivedAt]) {
    const trimmed = candidate?.trim();
    if (trimmed && Number.isFinite(Date.parse(trimmed))) return trimmed;
  }
  return null;
}

function emailReceivedAtMs(
  email: Pick<PurchaseEmailEvidence, "receivedAt">,
): number | null {
  const trimmed = email.receivedAt?.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function resolveStoredLimits(
  instructors: InstructorSnapshot[],
  snapshots: StoredLimitSnapshot[] | undefined,
  resolution: MappingResolutionSummary,
  asOf?: string,
): StoredLimitResolution {
  const flags: StoredLimitResolution["flags"] = [];
  const grouped = new Map<string, StoredLimitSnapshot[]>();
  const asOfMs = asOf ? Date.parse(asOf) : NaN;
  const hasAsOf = Number.isFinite(asOfMs);

  for (const snapshot of snapshots ?? []) {
    const target = targetKey(snapshot.instructorSlug, snapshot.mentorshipType);
    if (
      !Number.isInteger(snapshot.storedLimit) ||
      snapshot.storedLimit < 0
    ) {
      flags.push({
        target,
        flag: "stored_limit_negative_or_non_integer",
        detail: `Ignored invalid storedLimit ${String(snapshot.storedLimit)} from ${snapshot.source}.`,
      });
      continue;
    }
    if (!isIsoUtcTimestamp(snapshot.effectiveAt)) {
      flags.push({
        target,
        flag: "stored_limit_invalid_effective_at",
        detail: `Ignored snapshot with non-ISO effectiveAt ${snapshot.effectiveAt}.`,
      });
      continue;
    }
    if (snapshot.approvedAt !== undefined && !isIsoUtcTimestamp(snapshot.approvedAt)) {
      flags.push({
        target,
        flag: "stored_limit_invalid_metadata",
        detail: `Ignored snapshot with invalid approval timestamp ${snapshot.approvedAt}.`,
      });
      continue;
    }
    const malformedMetadata = [
      ["version", snapshot.version],
      ["actorRef", snapshot.actorRef],
      ["approvalRef", snapshot.approvalRef],
      ["approvedBy", snapshot.approvedBy],
    ].filter(
      ([, value]) => value !== undefined && value.trim().length === 0,
    );
    if (malformedMetadata.length > 0) {
      flags.push({
        target,
        flag: "stored_limit_invalid_metadata",
        detail: `Ignored snapshot with empty metadata field(s): ${malformedMetadata
          .map(([field]) => field)
          .join(", ")}.`,
      });
      continue;
    }
    if (
      snapshot.canonicalOfferId !== undefined &&
      classifyOfferId(snapshot.canonicalOfferId) !== "numeric_id"
    ) {
      flags.push({
        target,
        flag: "stored_limit_invalid_canonical_offer_id",
        detail: `Limit snapshot canonicalOfferId ${snapshot.canonicalOfferId} must be a numeric Kajabi offer.id.`,
      });
    }
    const time = Date.parse(snapshot.effectiveAt);
    if (hasAsOf && time > asOfMs) {
      flags.push({
        target,
        flag: "stored_limit_future_snapshot",
        detail: `Ignored snapshot effective ${snapshot.effectiveAt} after evaluation asOf ${asOf}.`,
      });
      continue;
    }
    const list = grouped.get(target) ?? [];
    list.push(snapshot);
    grouped.set(target, list);
  }

  const resolved = new Map<
    string,
    {
      storedLimit: number | null;
      source: StoredLimitSource;
      effectiveAt: string | null;
      canonicalOfferId: string | null;
      confidence: MappingConfidence;
      version: string | null;
      actorRef: string | null;
      approvalRef: string | null;
    }
  >();

  const targetSlugs = new Set<string>();
  const rosterTargets = new Set<string>();
  for (const instructor of instructors) {
    const target = targetKey(instructor.slug, "one-on-one");
    targetSlugs.add(target);
    rosterTargets.add(target);
    if (!grouped.has(target)) {
      // Fallback to the instructor snapshot field when no explicit capacity
      // snapshot was supplied. This is lower confidence because platform
      // remaining spots are not a stored limit.
      if (instructor.storedLimit !== null && Number.isInteger(instructor.storedLimit) && instructor.storedLimit >= 0) {
        resolved.set(target, {
          storedLimit: instructor.storedLimit,
          source: "instructor_snapshot",
          effectiveAt: null,
          canonicalOfferId: null,
          confidence: "low",
          version: null,
          actorRef: null,
          approvalRef: null,
        });
      } else {
        flags.push({
          target,
          flag: "stored_limit_missing",
          detail: "No stored limit snapshot or instructor limit available.",
        });
      }
    }
  }

  for (const [target, list] of grouped.entries()) {
    targetSlugs.add(target);
    const sorted = [...list].sort(
      (a, b) => Date.parse(b.effectiveAt) - Date.parse(a.effectiveAt),
    );
    const latestTime = Date.parse(sorted[0].effectiveAt);
    const latest = sorted.filter(
      (s) => Date.parse(s.effectiveAt) === latestTime,
    );
    const distinctLimits = new Set(latest.map((s) => s.storedLimit));
    if (distinctLimits.size > 1) {
      flags.push({
        target,
        flag: "stored_limit_conflicting_snapshots",
        detail: `Conflicting stored limits at same effectiveAt: ${Array.from(distinctLimits).sort((a, b) => a - b).join(", ")}.`,
      });
      resolved.set(target, {
        storedLimit: null,
        source: latest[0].source,
        effectiveAt: latest[0].effectiveAt,
        canonicalOfferId: null,
        confidence: "low",
        version: latest[0].version?.trim() ?? null,
        actorRef: latest[0].actorRef?.trim() ?? null,
        approvalRef: latest[0].approvalRef?.trim() ?? null,
      });
      continue;
    }
    if (list.length > 1) {
      flags.push({
        target,
        flag: "stored_limit_superseded_snapshot",
        detail: `Used ${latest[0].source} snapshot effective ${latest[0].effectiveAt}; ${list.length - 1} older snapshot(s) ignored.`,
      });
    }
    const chosen = latest[0];
    const mapping = mappingFlagsForTarget(
      resolution,
      chosen.instructorSlug,
      chosen.mentorshipType,
    );
    const resolvedCanonicalIds = new Set(
      mapping.resolved
        .map((offer) => offer.canonicalOfferId)
        .filter((id): id is string => id !== null && id.length > 0),
    );
    const canonicalInvalid =
      chosen.canonicalOfferId !== undefined &&
      classifyOfferId(chosen.canonicalOfferId) !== "numeric_id";
    const chosenCanonical = chosen.canonicalOfferId?.trim();
    const canonicalMismatch =
      chosen.canonicalOfferId !== undefined &&
      resolvedCanonicalIds.size > 0 &&
      !resolvedCanonicalIds.has(chosenCanonical ?? "");
    if (canonicalMismatch) {
      flags.push({
        target,
        flag: "stored_limit_offer_mismatch",
        detail: `Limit snapshot canonicalOfferId ${chosen.canonicalOfferId} does not match any mapped canonical offer (${Array.from(resolvedCanonicalIds).sort().join(", ")}); capability fails closed.`,
      });
    }
    if (mapping.primary === null) {
      flags.push({
        target,
        flag: "stored_limit_without_mapping",
        detail: "Stored limit exists but no active offer mapping resolves for this target.",
      });
    }
    const sourceConfidence: MappingConfidence =
      chosen.source === "manual_config_snapshot"
        ? "high"
        : chosen.source === "fixture_synthetic"
          ? "medium"
          : "low";
    const usableLimit =
      canonicalInvalid || canonicalMismatch ? null : chosen.storedLimit;
    resolved.set(target, {
      storedLimit: usableLimit,
      source: chosen.source,
      effectiveAt: chosen.effectiveAt,
      canonicalOfferId:
        canonicalInvalid ? null : (chosen.canonicalOfferId?.trim() ?? null),
      confidence: sourceConfidence,
      version: chosen.version?.trim() ?? null,
      actorRef: chosen.actorRef?.trim() ?? null,
      approvalRef: chosen.approvalRef?.trim() ?? null,
    });
  }

  // Explicit snapshots for targets not in the instructor roster still resolve
  // and surface a flag so coverage is visible. Use a roster-only set here:
  // targetSlugs also includes snapshot targets for coverage counting.
  for (const target of resolved.keys()) {
    if (!rosterTargets.has(target)) {
      flags.push({
        target,
        flag: "stored_limit_target_not_in_roster",
        detail: "Stored limit target is not represented by an instructor snapshot row.",
      });
    }
  }

  let resolvedCount = 0;
  let missingCount = 0;
  for (const target of targetSlugs) {
    const entry = resolved.get(target);
    if (entry && entry.storedLimit !== null) resolvedCount += 1;
    else missingCount += 1;
  }

  return {
    byTarget: resolved,
    flags,
    resolvedCount,
    missingCount,
  };
}

function eventSemanticFingerprint(event: WebhookShadowEvent): string {
  const core: Record<string, unknown> = { kind: event.kind };
  switch (event.kind) {
    case "purchase":
      core.offerRef = normalizeRef(event.offerRef);
      core.transactionId = event.transactionId ?? null;
      core.paymentTransactionId = event.paymentTransactionId ?? null;
      core.subscriptionId = event.subscriptionId ?? null;
      core.isRenewal = event.isRenewal ?? false;
      core.quantity = normalizeQuantity(event.quantity);
      core.rawEventType = event.rawEventType ?? null;
      core.memberEmailHash = event.memberEmailHash ?? null;
      core.kajabiPurchaseId = event.kajabiPurchaseId ?? null;
      break;
    case "refund":
      core.offerRef = event.offerRef ? normalizeRef(event.offerRef) : null;
      core.refundId = event.refundId ?? null;
      core.transactionId = event.transactionId ?? null;
      core.paymentTransactionId = event.paymentTransactionId ?? null;
      core.subscriptionId = event.subscriptionId ?? null;
      core.refundType = event.refundType;
      core.quantity = event.quantity ?? null;
      break;
    case "cancel":
      core.offerRef = event.offerRef ? normalizeRef(event.offerRef) : null;
      core.cancelId = event.cancelId ?? null;
      core.transactionId = event.transactionId ?? null;
      core.paymentTransactionId = event.paymentTransactionId ?? null;
      core.subscriptionId = event.subscriptionId ?? null;
      core.quantity = event.quantity ?? null;
      break;
    case "limit_set":
      core.adjustmentId = event.adjustmentId ?? null;
      core.target = targetKey(event.instructorSlug, event.mentorshipType);
      core.newLimit = event.newLimit;
      core.actorRef = event.actorRef ?? null;
      core.approvalRef = event.approvalRef ?? null;
      core.version = event.version ?? null;
      break;
    case "sold_correction":
      core.correctionId = event.correctionId ?? null;
      core.target = targetKey(event.instructorSlug, event.mentorshipType);
      core.soldDelta = event.soldDelta;
      break;
    case "capacity_adjustment":
      core.adjustmentId =
        event.capacityAdjustmentId ?? event.adjustmentId ?? null;
      core.target = targetKey(event.instructorSlug, event.mentorshipType);
      core.delta = event.delta;
      core.adjustmentKind = event.adjustmentKind;
      core.approvalRef = event.approvalRef ?? null;
      break;
  }
  return sha256Hex(stableStringify(core));
}

function purchaseAliases(event: PurchaseShadowEvent): {
  aliases: string[];
  missingIdentity: boolean;
} {
  const aliases: string[] = [];
  const txn = event.transactionId?.trim();
  const pay = event.paymentTransactionId?.trim();
  if (txn) aliases.push(`txn:${txn}`);
  if (pay) aliases.push(`pay:${pay}`);
  if (aliases.length === 0) {
    const payload = {
      offerRef: normalizeRef(event.offerRef),
      quantity: normalizeQuantity(event.quantity),
      subscriptionId: event.subscriptionId?.trim() || null,
      kajabiPurchaseId: event.kajabiPurchaseId?.trim() || null,
      memberEmailHash: event.memberEmailHash ?? null,
    };
    aliases.push(`hash:${sha256Hex(stableStringify(payload)).slice(0, 32)}`);
    return { aliases, missingIdentity: true };
  }
  return { aliases, missingIdentity: false };
}

function outcomeBase(
  event: WebhookShadowEvent,
  state: InternalTargetState | null,
  partial: Partial<WebhookShadowEventOutcome> & {
    status: ShadowOutcomeStatus;
    simulatedPlatformAction: SimulatedPlatformAction;
  },
): WebhookShadowEventOutcome {
  const soldBefore = state?.sold ?? null;
  const soldAfter = partial.soldAfter ?? soldBefore;
  const remainingBefore = state ? remainingFor(state) : null;
  const remainingAfter =
    partial.remainingAfter !== undefined
      ? partial.remainingAfter
      : state
        ? remainingFor(state)
        : null;
  const source: ShadowEventSource =
    "source" in event && event.source
      ? event.source
      : event.kind === "limit_set" ||
          event.kind === "sold_correction" ||
          event.kind === "capacity_adjustment"
        ? "manual_admin"
        : "kajabi_webhook";
  return {
    eventId: event.eventId,
    kind: event.kind,
    source,
    dryRun: true,
    status: partial.status,
    target: state?.target ?? null,
    instructorSlug: state?.instructorSlug ?? null,
    mentorshipType: state?.mentorshipType ?? null,
    canonicalOfferId: state?.canonicalOfferId ?? null,
    publicOfferToken: state?.publicOfferToken ?? null,
    quantity: partial.quantity ?? null,
    soldBefore,
    soldAfter,
    remainingBefore,
    remainingAfter,
    flags: sortedFlags(partial.flags ?? []),
    simulatedPlatformAction: partial.simulatedPlatformAction,
    wrotePlatform: false,
    wroteKajabi: false,
    evidenceRefs: partial.evidenceRefs ?? [],
    actorRef: partial.actorRef,
    reason: partial.reason,
    occurredAt: partial.occurredAt ?? event.occurredAt,
  };
}

function buildInitialStates(
  input: WebhookShadowInput,
  resolution: MappingResolutionSummary,
  limits: StoredLimitResolution,
): {
  states: Map<string, InternalTargetState>;
  platformByTarget: Map<
    string,
    { platformSpots: number | null; platformVisible: boolean }
  >;
  ensure: (slug: string, type: MentorshipType) => InternalTargetState;
} {
  const states = new Map<string, InternalTargetState>();
  const platformByTarget = new Map<
    string,
    { platformSpots: number | null; platformVisible: boolean }
  >();

  const ensure = (
    slug: string,
    type: MentorshipType,
  ): InternalTargetState => {
    const target = targetKey(slug, type);
    const existing = states.get(target);
    if (existing) return existing;
    const mapping = mappingFlagsForTarget(resolution, slug, type);
    const primary = mapping.primary;
    const limitEntry = limits.byTarget.get(target);
    const platform = platformByTarget.get(target);
    const state: InternalTargetState = {
      target,
      instructorSlug: slug,
      mentorshipType: type,
      canonicalOfferId: primary?.canonicalOfferId ?? null,
      publicOfferToken: primary?.publicOfferToken ?? null,
      mappingConfidence:
        primary === null
          ? "none"
          : mapping.flags.has("mapping_conflict")
            ? "low"
            : primary.confidence,
      mappingFlags: new Set(mapping.flags),
      storedLimit: limitEntry?.storedLimit ?? null,
      storedLimitSource: limitEntry?.source ?? null,
      storedLimitEffectiveAt: limitEntry?.effectiveAt ?? null,
      storedLimitBaselineEffectiveAt: limitEntry?.effectiveAt ?? null,
      storedLimitVersion: limitEntry?.version ?? null,
      storedLimitActorRef: limitEntry?.actorRef ?? null,
      storedLimitApprovalRef: limitEntry?.approvalRef ?? null,
      capacityAdjustment: 0,
      sold: 0,
      platformSpots: platform?.platformSpots ?? null,
      platformVisible: platform?.platformVisible ?? false,
      flags: new Set<string>(),
    };
    states.set(target, state);
    return state;
  };

  for (const instructor of input.instructors) {
    const target = targetKey(instructor.slug, "one-on-one");
    platformByTarget.set(target, {
      platformSpots: instructor.platformSpots,
      platformVisible: instructor.platformVisible,
    });
    ensure(instructor.slug, "one-on-one");
  }

  for (const target of limits.byTarget.keys()) {
    const [slug, rawType] = target.split("|");
    if (
      slug &&
      (rawType === "one-on-one" || rawType === "group")
    ) {
      ensure(slug, rawType);
    }
  }

  return { states, platformByTarget, ensure };
}

function findPurchasesByAliases(
  ctx: InternalLedgerContext,
  aliases: Iterable<string>,
): Set<string> {
  const matches = new Set<string>();
  for (const alias of aliases) {
    const key = ctx.purchaseAliasIndex.get(alias);
    if (key) matches.add(key);
  }
  return matches;
}

function registerPurchase(
  ctx: InternalLedgerContext,
  purchase: TrackedPurchase,
): void {
  ctx.purchasesByKey.set(purchase.identityKey, purchase);
  for (const alias of purchase.aliases) {
    ctx.purchaseAliasIndex.set(alias, purchase.identityKey);
  }
}

function checkIdempotencyMap(
  map: Map<string, string>,
  id: string | undefined,
  fingerprint: string,
): { kind: "new" } | { kind: "duplicate"; fingerprint: string } | { kind: "conflict"; fingerprint: string } {
  const trimmed = id?.trim();
  if (!trimmed) return { kind: "new" };
  const prior = map.get(trimmed);
  if (prior === undefined) {
    map.set(trimmed, fingerprint);
    return { kind: "new" };
  }
  if (prior === fingerprint) return { kind: "duplicate", fingerprint: prior };
  return { kind: "conflict", fingerprint: prior };
}

function addStateFlag(state: InternalTargetState, flag: string): void {
  state.flags.add(flag);
}

type OutcomeFlagProbe = {
  status: ShadowOutcomeStatus;
  flags: string[];
  simulatedPlatformAction: SimulatedPlatformAction;
};

function applyOversoldFlags(
  state: InternalTargetState,
  outcome: OutcomeFlagProbe,
): void {
  const remaining = remainingFor(state);
  if (
    state.storedLimit !== null &&
    (state.sold > state.storedLimit || (remaining !== null && remaining < 0))
  ) {
    addStateFlag(state, "oversold_beyond_limit");
    outcome.flags.push("oversold_beyond_limit");
    outcome.flags.push("webhook_would_reject_insufficient_inventory");
    outcome.simulatedPlatformAction = "would_reject_insufficient";
  }
}

function resolveTargetForEvent(
  ctx: InternalLedgerContext,
  offerRef: string,
): { kind: "found"; target: string; offer: ResolvedOffer } | { kind: "unmapped" } | { kind: "ambiguous" } {
  const picked = pickResolvedOffer(ctx.resolution.byAlias, offerRef);
  if (picked.kind === "found") {
    return {
      kind: "found",
      target: targetKey(picked.offer.instructorSlug, picked.offer.mentorshipType),
      offer: picked.offer,
    };
  }
  return picked.kind === "missing" ? { kind: "unmapped" } : { kind: "ambiguous" };
}

function subscriptionAttachmentConflict(
  ctx: InternalLedgerContext,
  target: string,
  subId: string,
  purchaseIdentityKey: string,
): string | null {
  const existingSub = ctx.subscriptions.get(subId);
  if (!existingSub) return null;
  if (existingSub.target !== target) return "subscription_id_target_conflict";
  const alreadyLinked =
    existingSub.purchaseIdentityKeys.includes(purchaseIdentityKey) ||
    existingSub.activePurchaseIdentityKey === purchaseIdentityKey ||
    existingSub.initialPurchaseIdentityKey === purchaseIdentityKey;
  if (
    !alreadyLinked &&
    (existingSub.activePurchaseIdentityKey !== null || !existingSub.active)
  ) {
    return "subscription_id_duplicate_purchase_conflict";
  }
  return null;
}

function bindPurchaseToSubscription(
  ctx: InternalLedgerContext,
  purchase: TrackedPurchase,
  subId: string,
  target: string,
): void {
  const existingSub = ctx.subscriptions.get(subId);
  if (existingSub) {
    if (!existingSub.purchaseIdentityKeys.includes(purchase.identityKey)) {
      existingSub.purchaseIdentityKeys.push(purchase.identityKey);
    }
    for (const alias of purchase.aliases) {
      existingSub.transactionAliases.add(alias);
    }
    if (
      existingSub.active &&
      existingSub.activePurchaseIdentityKey === null &&
      purchase.status === "active" &&
      purchase.soldUnits > 0
    ) {
      existingSub.activePurchaseIdentityKey = purchase.identityKey;
    }
  } else {
    const hasSeat = purchase.status === "active" && purchase.soldUnits > 0;
    const released =
      purchase.status === "refunded" || purchase.status === "canceled";
    // A recorded_no_seat renewal is unresolved, not a released/canceled
    // subscription: keep it active with no active purchase so a later
    // purchase can establish the seat.
    ctx.subscriptions.set(subId, {
      subscriptionId: subId,
      target,
      active: !released,
      initialPurchaseIdentityKey: purchase.identityKey,
      activePurchaseIdentityKey: hasSeat ? purchase.identityKey : null,
      purchaseIdentityKeys: [purchase.identityKey],
      transactionAliases: new Set(purchase.aliases),
      ...(released
        ? {
            releasedReason:
              purchase.status === "refunded" ? "refund" : "canceled",
          }
        : {}),
    });
  }
  purchase.subscriptionId = subId;
}

function applyPurchase(
  ctx: InternalLedgerContext,
  event: PurchaseShadowEvent,
  _fingerprint: string,
): WebhookShadowEventOutcome {
  const refs = event.kajabiPurchaseId ? [`purchase-id:${event.kajabiPurchaseId}`] : [];
  const resolved = resolveTargetForEvent(ctx, event.offerRef);
  if (resolved.kind !== "found") {
    return outcomeBase(event, null, {
      status: "unmapped_offer",
      simulatedPlatformAction: "would_reject_unmapped",
      flags: [
        resolved.kind === "ambiguous"
          ? "ambiguous_offer_mapping"
          : "unmapped_offer_mapping",
      ],
      evidenceRefs: refs,
    });
  }
  const { target, offer } = resolved;
  const state = ctx.states.get(target);
  if (!state) {
    return outcomeBase(event, null, {
      status: "unmapped_offer",
      simulatedPlatformAction: "would_reject_unmapped",
      flags: ["target_not_in_shadow_roster"],
      evidenceRefs: refs,
    });
  }

  const aliasesInfo = purchaseAliases(event);
  const matchedKeys = findPurchasesByAliases(ctx, aliasesInfo.aliases);
  if (matchedKeys.size > 1) {
    return outcomeBase(event, state, {
      status: "conflict_ignored",
      simulatedPlatformAction: "would_skip_flagged",
      flags: ["ambiguous_purchase_identity"],
      evidenceRefs: refs,
    });
  }

  const incomingQuantity = normalizeQuantity(event.quantity);
  const existingKey = Array.from(matchedKeys)[0];
  const existing = existingKey ? ctx.purchasesByKey.get(existingKey) : undefined;

  const flags: string[] = [];
  if (aliasesInfo.missingIdentity) {
    flags.push("missing_transaction_identity_low_confidence");
  }
  if (
    event.rawEventType &&
    !["purchase.created", "payment.succeeded", "order.created"].includes(
      event.rawEventType,
    )
  ) {
    flags.push("purchase_event_type_assumption");
  }
  if (event.rawEventType === "order.created") {
    flags.push("order_created_treated_as_paid_assumption");
  }
  if (offer.flags.has("legacy_mapping_alias") || offer.legacyOnly) {
    flags.push("legacy_mapping_purchase");
  }
  if (
    classifyOfferId(event.offerRef) !== "numeric_id" ||
    extractPublicOfferToken(event.offerRef) !== null
  ) {
    flags.push("purchase_used_public_token_alias");
  }
  if (offer.billingModel === "unknown") {
    flags.push("billing_model_unknown");
  }

  if (existing) {
    if (existing.target !== target) {
      return outcomeBase(event, state, {
        status: "conflict_ignored",
        simulatedPlatformAction: "would_skip_flagged",
        flags: [...flags, "duplicate_purchase_target_mismatch"],
        evidenceRefs: refs,
      });
    }
    if (
      existing.quantity !==
      (offer.billingModel === "subscription" ? 1 : incomingQuantity)
    ) {
      return outcomeBase(event, state, {
        status: "conflict_ignored",
        simulatedPlatformAction: "would_skip_flagged",
        flags: [...flags, "duplicate_purchase_quantity_mismatch"],
        evidenceRefs: refs,
      });
    }
    const incomingSub = event.subscriptionId?.trim() || undefined;
    if (
      existing.subscriptionId &&
      incomingSub &&
      existing.subscriptionId !== incomingSub
    ) {
      return outcomeBase(event, state, {
        status: "conflict_ignored",
        simulatedPlatformAction: "would_skip_flagged",
        flags: [...flags, "duplicate_purchase_subscription_mismatch"],
        evidenceRefs: refs,
      });
    }
    const lateSubConflict =
      !existing.subscriptionId && incomingSub
        ? subscriptionAttachmentConflict(
            ctx,
            target,
            incomingSub,
            existing.identityKey,
          )
        : null;
    if (lateSubConflict) {
      return outcomeBase(event, state, {
        status: "conflict_ignored",
        simulatedPlatformAction: "would_skip_flagged",
        flags: [...flags, lateSubConflict],
        evidenceRefs: refs,
      });
    }

    // Link newly-seen identity aliases only after all mismatch checks pass;
    // rejected events must not leave alias state behind.
    for (const alias of aliasesInfo.aliases) {
      existing.aliases.add(alias);
      ctx.purchaseAliasIndex.set(alias, existing.identityKey);
    }
    if (!existing.subscriptionId && incomingSub) {
      bindPurchaseToSubscription(ctx, existing, incomingSub, target);
    }
    if (event.kajabiPurchaseId && !existing.kajabiPurchaseId) {
      existing.kajabiPurchaseId = event.kajabiPurchaseId;
    }
    existing.appliedEventIds.push(event.eventId);
    const rawType = event.rawEventType ?? "unknown";
    const differentEventType =
      existing.rawEventTypes.length > 0 &&
      !existing.rawEventTypes.includes(rawType);
    existing.rawEventTypes.push(rawType);
    const alreadyReleased =
      existing.status !== "active" || existing.soldUnits === 0;
    return outcomeBase(event, state, {
      status: "duplicate_ignored",
      simulatedPlatformAction: "would_skip_duplicate",
      flags: [
        ...flags,
        ...(alreadyReleased
          ? ["duplicate_purchase_after_release_ignored"]
          : []),
        ...(differentEventType && !alreadyReleased
          ? ["duplicate_purchase_event_collapsed"]
          : []),
      ],
      evidenceRefs: refs,
    });
  }

  // First time this purchase identity is seen.
  const identityKey =
    aliasesInfo.aliases.find((a) => a.startsWith("txn:")) ??
    aliasesInfo.aliases.find((a) => a.startsWith("pay:")) ??
    aliasesInfo.aliases[0];

  const basePurchase = (): TrackedPurchase => ({
    identityKey,
    aliases: new Set(aliasesInfo.aliases),
    target,
    transactionId: event.transactionId?.trim() || undefined,
    paymentTransactionId: event.paymentTransactionId?.trim() || undefined,
    subscriptionId: event.subscriptionId?.trim() || undefined,
    kajabiPurchaseId: event.kajabiPurchaseId?.trim() || undefined,
    quantity: incomingQuantity,
    soldUnits: 0,
    status: "recorded_no_seat",
    appliedEventIds: [event.eventId],
    rawEventTypes: event.rawEventType ? [event.rawEventType] : [],
    partialRefundIds: [],
  });

  if (offer.billingModel === "subscription") {
    if (incomingQuantity !== 1) {
      flags.push("subscription_quantity_non_unit");
    }
    const subId = event.subscriptionId?.trim();
    if (!subId) {
      if (event.isRenewal) {
        const purchase = basePurchase();
        registerPurchase(ctx, purchase);
        return outcomeBase(event, state, {
          status: "flagged_no_change",
          simulatedPlatformAction: "would_skip_flagged",
          flags: [
            ...flags,
            "subscription_renewal_without_subscription_id",
            "renewal_without_subscription_id_requires_review",
          ],
          evidenceRefs: refs,
        });
      }
      flags.push("subscription_missing_subscription_id");
      const soldBefore = state.sold;
      const remainingBefore = remainingFor(state);
      state.sold += 1;
      const purchase = basePurchase();
      purchase.quantity = 1;
      purchase.soldUnits = 1;
      purchase.status = "active";
      registerPurchase(ctx, purchase);
      const outcomeFlags = [...flags];
      const oversoldProbe: OutcomeFlagProbe = {
        status: "applied",
        flags: outcomeFlags,
        simulatedPlatformAction: "would_decrement",
      };
      applyOversoldFlags(state, oversoldProbe);
      return {
        ...outcomeBase(event, state, {
          status: "applied",
          simulatedPlatformAction: oversoldProbe.simulatedPlatformAction,
          quantity: 1,
          soldAfter: state.sold,
          remainingAfter: remainingFor(state),
          flags: oversoldProbe.flags,
          evidenceRefs: refs,
        }),
        soldBefore,
        remainingBefore,
      };
    }

    const existingSub = ctx.subscriptions.get(subId);
    if (existingSub && existingSub.target !== target) {
      return outcomeBase(event, state, {
        status: "conflict_ignored",
        simulatedPlatformAction: "would_skip_flagged",
        flags: [...flags, "subscription_id_target_conflict"],
        evidenceRefs: refs,
      });
    }
    if (existingSub) {
      const purchase = basePurchase();
      if (offer.billingModel === "subscription") purchase.quantity = 1;
      registerPurchase(ctx, purchase);
      for (const alias of purchase.aliases) {
        existingSub.transactionAliases.add(alias);
      }
      existingSub.purchaseIdentityKeys.push(identityKey);
      if (!existingSub.active) {
        return outcomeBase(event, state, {
          status: "flagged_no_change",
          simulatedPlatformAction: "would_skip_flagged",
          flags: [
            ...flags,
            "subscription_after_cancel_requires_review",
          ],
          evidenceRefs: refs,
        });
      }
      if (existingSub.activePurchaseIdentityKey === null) {
        // The subscription was previously seen only on an unresolved
        // renewal (or duplicate that supplied its id late). This purchase
        // establishes the active seat rather than being suppressed as a
        // post-cancel renewal.
        purchase.soldUnits = 1;
        purchase.status = "active";
        existingSub.initialPurchaseIdentityKey = identityKey;
        existingSub.activePurchaseIdentityKey = identityKey;
        if (event.isRenewal) {
          flags.push("renewal_without_prior_initial_purchase");
        }
        const soldBefore = state.sold;
        const remainingBefore = remainingFor(state);
        state.sold += 1;
        const outcomeFlags = [...flags];
        const oversoldProbe: OutcomeFlagProbe = {
          status: "applied",
          flags: outcomeFlags,
          simulatedPlatformAction: "would_decrement",
        };
        applyOversoldFlags(state, oversoldProbe);
        return {
          ...outcomeBase(event, state, {
            status: "applied",
            simulatedPlatformAction: oversoldProbe.simulatedPlatformAction,
            quantity: 1,
            soldAfter: state.sold,
            remainingAfter: remainingFor(state),
            flags: oversoldProbe.flags,
            evidenceRefs: refs,
          }),
          soldBefore,
          remainingBefore,
        };
      }
      return outcomeBase(event, state, {
        status: "applied_no_change",
        simulatedPlatformAction: "would_skip_renewal",
        flags: [
          ...flags,
          "subscription_renewal_collapsed",
          ...(event.isRenewal === false
            ? ["subscription_active_repeat_purchase_no_change"]
            : []),
        ],
        evidenceRefs: refs,
      });
    }

    // New subscription id: first observed transaction for this seat.
    if (event.isRenewal) flags.push("renewal_without_prior_initial_purchase");
    const purchase = basePurchase();
    purchase.quantity = 1;
    purchase.soldUnits = 1;
    purchase.status = "active";
    registerPurchase(ctx, purchase);
    ctx.subscriptions.set(subId, {
      subscriptionId: subId,
      target,
      active: true,
      initialPurchaseIdentityKey: identityKey,
      activePurchaseIdentityKey: identityKey,
      purchaseIdentityKeys: [identityKey],
      transactionAliases: new Set([identityKey]),
    });
    const soldBefore = state.sold;
    const remainingBefore = remainingFor(state);
    state.sold += 1;
    const outcomeFlags = [...flags];
    const oversoldProbe: OutcomeFlagProbe = {
      status: "applied",
      flags: outcomeFlags,
      simulatedPlatformAction: "would_decrement",
    };
    applyOversoldFlags(state, oversoldProbe);
    return {
      ...outcomeBase(event, state, {
        status: "applied",
        simulatedPlatformAction: oversoldProbe.simulatedPlatformAction,
        quantity: 1,
        soldAfter: state.sold,
        remainingAfter: remainingFor(state),
        flags: oversoldProbe.flags,
        evidenceRefs: refs,
      }),
      soldBefore,
      remainingBefore,
    };
  }

  // One-time / unknown billing model.
  const purchase = basePurchase();
  purchase.soldUnits = incomingQuantity;
  purchase.status = "active";
  registerPurchase(ctx, purchase);
  const soldBefore = state.sold;
  const remainingBefore = remainingFor(state);
  state.sold += incomingQuantity;
  const outcomeFlags = [...flags];
  const oversoldProbe: OutcomeFlagProbe = {
    status: "applied",
    flags: outcomeFlags,
    simulatedPlatformAction: "would_decrement",
  };
  applyOversoldFlags(state, oversoldProbe);
  return {
    ...outcomeBase(event, state, {
      status: "applied",
      simulatedPlatformAction: oversoldProbe.simulatedPlatformAction,
      quantity: incomingQuantity,
      soldAfter: state.sold,
      remainingAfter: remainingFor(state),
      flags: oversoldProbe.flags,
      evidenceRefs: refs,
    }),
    soldBefore,
    remainingBefore,
  };
}

function findPurchaseForRefundOrCancel(
  ctx: InternalLedgerContext,
  event: RefundShadowEvent | CancelShadowEvent,
): {
  matches: Set<string>;
  subscription: TrackedSubscription | undefined;
  subscriptionConflict: boolean;
} {
  const aliases: string[] = [];
  const txn = event.transactionId?.trim();
  const pay = event.paymentTransactionId?.trim();
  if (txn) aliases.push(`txn:${txn}`);
  if (pay) aliases.push(`pay:${pay}`);
  const matches = findPurchasesByAliases(ctx, aliases);
  let subscription: TrackedSubscription | undefined;
  let subscriptionConflict = false;
  const subId = event.subscriptionId?.trim();
  if (subId) {
    subscription = ctx.subscriptions.get(subId);
    if (subscription && matches.size === 0) {
      const purchaseKey =
        subscription.activePurchaseIdentityKey ??
        subscription.initialPurchaseIdentityKey;
      matches.add(purchaseKey);
    }
  }
  // If buyer gave only transaction/payment identity, try to resolve its
  // subscription record as well. Require all matched purchases to share one
  // subscription before treating them as a single subscription match.
  const matchedPurchases: TrackedPurchase[] = [];
  const matchedSubscriptionIds = new Set<string>();
  let matchedSubscription: TrackedSubscription | undefined;
  for (const key of matches) {
    const purchase = ctx.purchasesByKey.get(key);
    if (!purchase) continue;
    matchedPurchases.push(purchase);
    if (!purchase.subscriptionId) continue;
    const sub = ctx.subscriptions.get(purchase.subscriptionId);
    if (!sub) continue;
    if (subId && sub.subscriptionId !== subId) subscriptionConflict = true;
    matchedSubscriptionIds.add(sub.subscriptionId);
    if (!matchedSubscription) matchedSubscription = sub;
  }
  if (
    matchedSubscriptionIds.size === 1 &&
    matchedSubscription !== undefined &&
    (subId === undefined || matchedSubscription.subscriptionId === subId)
  ) {
    subscription = matchedSubscription;
  } else if (matchedSubscriptionIds.size > 1) {
    // Conflicting transaction/payment aliases point at different
    // subscriptions: leave multiple matches for ambiguous conflict handling.
    subscription = undefined;
    if (subId) subscriptionConflict = true;
  } else if (matches.size > 0 && subId) {
    // A matched purchase may have no subscription identity while an explicit
    // subscriptionId was supplied; keep the explicit subscription so any
    // mismatch is flagged rather than silently releasing another seat.
    subscription = ctx.subscriptions.get(subId);
  }
  if (event.kind === "cancel" && subscription && !subscriptionConflict) {
    // A cancellation may identify a renewal transaction rather than the
    // original active purchase. Resolve the subscription's active purchase
    // before checking whether the matched transaction owns a seat; keep
    // refunds of renewal transactions as no-release (handled below by kind).
    const subscriptionPurchaseKey =
      subscription.activePurchaseIdentityKey ??
      subscription.initialPurchaseIdentityKey;
    const allMatchedBelongToSubscription = matchedPurchases.every(
      (purchase) => purchase.subscriptionId === subscription.subscriptionId,
    );
    const conflictingMatchedPurchase =
      !allMatchedBelongToSubscription ||
      matchedPurchases.some(
        (purchase) =>
          purchase.identityKey !== subscriptionPurchaseKey &&
          purchase.status === "active" &&
          purchase.soldUnits > 0,
      );
    if (conflictingMatchedPurchase) {
      subscriptionConflict = true;
    } else {
      matches.clear();
      matches.add(subscriptionPurchaseKey);
    }
  }
  return { matches, subscription, subscriptionConflict };
}

function applyRefundOrCancel(
  ctx: InternalLedgerContext,
  event: RefundShadowEvent | CancelShadowEvent,
): WebhookShadowEventOutcome {
  const isRefund = event.kind === "refund";
  const evidenceRefs =
    "evidenceRef" in event && event.evidenceRef ? [event.evidenceRef] : [];
  const matched = findPurchaseForRefundOrCancel(ctx, event);

  if (matched.subscriptionConflict) {
    return outcomeBase(event, null, {
      status: "conflict_ignored",
      simulatedPlatformAction: "would_skip_flagged",
      flags: ["subscription_id_conflict"],
      evidenceRefs,
    });
  }
  if (matched.matches.size > 1) {
    return outcomeBase(event, null, {
      status: "conflict_ignored",
      simulatedPlatformAction: "would_skip_flagged",
      flags: ["ambiguous_purchase_identity"],
      evidenceRefs,
    });
  }
  if (matched.matches.size === 0) {
    return outcomeBase(event, null, {
      status: "orphan_flagged",
      simulatedPlatformAction: "would_skip_flagged",
      flags: [isRefund ? "orphan_refund" : "orphan_cancel"],
      evidenceRefs,
    });
  }
  const key = Array.from(matched.matches)[0];
  const purchase = ctx.purchasesByKey.get(key);
  if (!purchase) {
    return outcomeBase(event, null, {
      status: "orphan_flagged",
      simulatedPlatformAction: "would_skip_flagged",
      flags: [isRefund ? "orphan_refund" : "orphan_cancel"],
      evidenceRefs,
    });
  }
  const state = ctx.states.get(purchase.target) ?? null;
  if (!state) {
    return outcomeBase(event, state, {
      status: "unmapped_offer",
      simulatedPlatformAction: "would_reject_unmapped",
      flags: ["target_not_in_shadow_roster"],
      evidenceRefs,
    });
  }
  if (event.offerRef) {
    const resolved = resolveTargetForEvent(ctx, event.offerRef);
    if (resolved.kind !== "found" || resolved.target !== purchase.target) {
      return outcomeBase(event, state, {
        status: "conflict_ignored",
        simulatedPlatformAction: "would_skip_flagged",
        flags: [
          resolved.kind === "ambiguous"
            ? "ambiguous_offer_mapping"
            : "refund_offer_target_mismatch",
        ],
        evidenceRefs,
      });
    }
  }
  if (purchase.status === "recorded_no_seat" || purchase.soldUnits === 0) {
    if (purchase.status === "refunded" || purchase.status === "canceled") {
      return outcomeBase(event, state, {
        status: "duplicate_ignored",
        simulatedPlatformAction: "would_skip_duplicate",
        flags: [
          isRefund ? "refund_already_applied" : "cancel_already_applied",
        ],
        evidenceRefs,
      });
    }
    if (!isRefund) {
      const subscription =
        matched.subscription ??
        (purchase.subscriptionId
          ? ctx.subscriptions.get(purchase.subscriptionId)
          : undefined);
      if (subscription && subscription.active) {
        // Cancellation must be recorded even when this subscription has not
        // yet established a seat (e.g. unresolved renewal + late subscription
        // id). Otherwise a later purchase would establish a seat after cancel.
        subscription.active = false;
        subscription.activePurchaseIdentityKey = null;
        subscription.releasedReason = "canceled";
        purchase.status = "canceled";
        return outcomeBase(event, state, {
          status: "applied_no_change",
          simulatedPlatformAction: "would_skip_flagged",
          flags: [
            "cancel_matched_to_purchase",
            "subscription_canceled_without_active_seat",
          ],
          evidenceRefs,
        });
      }
    }
    return outcomeBase(event, state, {
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      flags: ["refund_non_seat_transaction"],
      evidenceRefs,
    });
  }

  if (isRefund && event.refundType === "partial") {
    const refundId = event.refundId?.trim();
    if (refundId && !purchase.partialRefundIds.includes(refundId)) {
      purchase.partialRefundIds.push(refundId);
    }
    return outcomeBase(event, state, {
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      flags: [
        "partial_refund_requires_manual_review",
        "partial_refund_no_inventory_change",
      ],
      evidenceRefs,
    });
  }

  // Full refund or cancellation releases sold units exactly once.
  let requestedRelease = purchase.soldUnits;
  const flags: string[] = [];
  if (event.quantity !== undefined) {
    const requested = normalizeQuantity(event.quantity);
    if (requested !== purchase.soldUnits) {
      flags.push(
        isRefund
          ? "refund_quantity_mismatch"
          : "cancel_quantity_mismatch",
      );
    }
    requestedRelease = Math.min(requested, purchase.soldUnits);
  }
  if (requestedRelease <= 0) {
    return outcomeBase(event, state, {
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      flags: ["release_quantity_zero_or_invalid"],
      evidenceRefs,
    });
  }

  const soldBefore = state.sold;
  const remainingBefore = remainingFor(state);
  // Negative manual sold corrections may have already reduced the target's
  // sold total below the saved purchase allocation. Clamp the ledger decrement
  // to available sold units and reconcile the correction so remaining can
  // never exceed the stored limit or drive sold negative.
  const releaseQuantity = Math.min(
    requestedRelease,
    Math.max(0, state.sold),
  );
  const reconciledRelease = requestedRelease - releaseQuantity;
  if (reconciledRelease > 0) {
    flags.push(
      "manual_sold_correction_reconciled",
      "release_clamped_to_available_sold",
    );
    addStateFlag(state, "manual_sold_correction_reconciled");
  }
  state.sold -= releaseQuantity;
  purchase.soldUnits -= requestedRelease;
  if (purchase.soldUnits === 0) {
    purchase.status = isRefund ? "refunded" : "canceled";
  }
  if (purchase.subscriptionId) {
    const sub = ctx.subscriptions.get(purchase.subscriptionId);
    if (sub && sub.activePurchaseIdentityKey === purchase.identityKey) {
      sub.active = false;
      sub.activePurchaseIdentityKey = null;
      sub.releasedReason = isRefund ? "refund" : "canceled";
    }
  }
  flags.push(
    isRefund ? "refund_matched_to_purchase" : "cancel_matched_to_purchase",
    isRefund ? "refund_released_seat" : "cancel_released_seat",
  );
  const status = releaseQuantity > 0 ? "applied" : "applied_no_change";
  return {
    ...outcomeBase(event, state, {
      status,
      simulatedPlatformAction:
        releaseQuantity > 0 ? "would_increment" : "would_skip_flagged",
      quantity: releaseQuantity,
      soldAfter: state.sold,
      remainingAfter: remainingFor(state),
      flags,
      evidenceRefs,
    }),
    soldBefore,
    remainingBefore,
  };
}

function applyLimitSet(
  ctx: InternalLedgerContext,
  event: LimitSetShadowEvent,
): WebhookShadowEventOutcome {
  const target = targetKey(event.instructorSlug, event.mentorshipType);
  let state = ctx.states.get(target);
  if (!state) {
    const mapping = mappingFlagsForTarget(
      ctx.resolution,
      event.instructorSlug,
      event.mentorshipType,
    );
    const limitEntry = ctx.limits.byTarget.get(target);
    state = {
      target,
      instructorSlug: event.instructorSlug,
      mentorshipType: event.mentorshipType,
      canonicalOfferId: mapping.primary?.canonicalOfferId ?? null,
      publicOfferToken: mapping.primary?.publicOfferToken ?? null,
      mappingConfidence:
        mapping.primary === null
          ? "none"
          : mapping.primary.confidence,
      mappingFlags: new Set(mapping.flags),
      storedLimit: limitEntry?.storedLimit ?? null,
      storedLimitSource: limitEntry?.source ?? null,
      storedLimitEffectiveAt: limitEntry?.effectiveAt ?? null,
      storedLimitBaselineEffectiveAt: limitEntry?.effectiveAt ?? null,
      storedLimitVersion: limitEntry?.version ?? null,
      storedLimitActorRef: limitEntry?.actorRef ?? null,
      storedLimitApprovalRef: limitEntry?.approvalRef ?? null,
      capacityAdjustment: 0,
      sold: 0,
      platformSpots: null,
      platformVisible: false,
      flags: new Set(),
    };
    ctx.states.set(target, state);
  }
  if (
    !Number.isInteger(event.newLimit) ||
    event.newLimit < 0
  ) {
    return outcomeBase(
      event,
      state,
      {
        status: "rejected_invalid",
        simulatedPlatformAction: "would_reject_invalid",
        flags: ["invalid_limit_value"],
        actorRef: event.actorRef,
        reason: event.reason,
      },
    );
  }
  // Enforce monotonic limit effective time: a limit event that is older than,
  // or tied with, the selected stored-limit snapshot/event cannot overwrite it.
  // Effective date ordering takes precedence over event source (even manual
  // limit events cannot resurrect an older limit).
  const eventEffectiveAt = eventEffectiveTime(event);
  const eventEffectiveMs = eventEffectiveAt
    ? Date.parse(eventEffectiveAt)
    : NaN;
  const selectedEffectiveMs = state.storedLimitEffectiveAt
    ? Date.parse(state.storedLimitEffectiveAt)
    : NaN;
  if (
    Number.isFinite(eventEffectiveMs) &&
    Number.isFinite(selectedEffectiveMs) &&
    eventEffectiveMs <= selectedEffectiveMs
  ) {
    const sameTimestamp = eventEffectiveMs === selectedEffectiveMs;
    const sameLimit = state.storedLimit === event.newLimit;
    if (sameTimestamp && sameLimit) {
      return outcomeBase(event, state, {
        status: "applied_no_change",
        simulatedPlatformAction: "would_skip_flagged",
        flags: ["limit_set_equal_timestamp_no_change"],
        actorRef: event.actorRef,
        reason: event.reason,
      });
    }
    return outcomeBase(event, state, {
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      flags: [
        sameTimestamp
          ? "limit_set_timestamp_conflict"
          : "stale_limit_set_ignored",
      ],
      actorRef: event.actorRef,
      reason: event.reason,
    });
  }
  // Undated events retain processing-order compatibility while preserving the
  // selected effective time; dated events advance the monotonic timestamp.
  const soldBefore = state.sold;
  const remainingBefore = remainingFor(state);
  state.storedLimit = event.newLimit;
  state.storedLimitSource = "manual_config_snapshot";
  state.storedLimitActorRef = event.actorRef?.trim() || null;
  state.storedLimitVersion = event.version?.trim() || null;
  state.storedLimitApprovalRef = event.approvalRef?.trim() || null;
  if (eventEffectiveAt !== null) {
    state.storedLimitEffectiveAt = eventEffectiveAt;
  }
  const flags = ["manual_limit_changed"];
  if (event.newLimit < state.sold) {
    flags.push("limit_below_sold_units");
    flags.push("oversold_beyond_limit");
    addStateFlag(state, "oversold_beyond_limit");
    addStateFlag(state, "limit_below_sold_units");
  }
  return {
    ...outcomeBase(event, state, {
      status: "applied",
      simulatedPlatformAction: "would_update_limit_state",
      soldAfter: state.sold,
      remainingAfter: remainingFor(state),
      flags,
      actorRef: event.actorRef,
      reason: event.reason,
    }),
    soldBefore,
    remainingBefore,
  };
}

function applySoldCorrection(
  ctx: InternalLedgerContext,
  event: SoldCorrectionShadowEvent,
): WebhookShadowEventOutcome {
  const target = targetKey(event.instructorSlug, event.mentorshipType);
  let state = ctx.states.get(target);
  if (!state) {
    const mapping = mappingFlagsForTarget(
      ctx.resolution,
      event.instructorSlug,
      event.mentorshipType,
    );
    const limitEntry = ctx.limits.byTarget.get(target);
    state = {
      target,
      instructorSlug: event.instructorSlug,
      mentorshipType: event.mentorshipType,
      canonicalOfferId: mapping.primary?.canonicalOfferId ?? null,
      publicOfferToken: mapping.primary?.publicOfferToken ?? null,
      mappingConfidence:
        mapping.primary === null ? "none" : mapping.primary.confidence,
      mappingFlags: new Set(mapping.flags),
      storedLimit: limitEntry?.storedLimit ?? null,
      storedLimitSource: limitEntry?.source ?? null,
      storedLimitEffectiveAt: limitEntry?.effectiveAt ?? null,
      storedLimitBaselineEffectiveAt: limitEntry?.effectiveAt ?? null,
      storedLimitVersion: limitEntry?.version ?? null,
      storedLimitActorRef: limitEntry?.actorRef ?? null,
      storedLimitApprovalRef: limitEntry?.approvalRef ?? null,
      capacityAdjustment: 0,
      sold: 0,
      platformSpots: null,
      platformVisible: false,
      flags: new Set(),
    };
    ctx.states.set(target, state);
  }
  if (!Number.isInteger(event.soldDelta) || event.soldDelta === 0) {
    return outcomeBase(event, state, {
      status: "rejected_invalid",
      simulatedPlatformAction: "would_reject_invalid",
      flags: ["invalid_sold_correction_delta"],
      actorRef: event.actorRef,
      reason: event.reason,
      evidenceRefs: event.evidenceRef ? [event.evidenceRef] : [],
    });
  }
  const soldBefore = state.sold;
  const remainingBefore = remainingFor(state);
  const newSold = state.sold + event.soldDelta;
  if (newSold < 0) {
    return outcomeBase(event, state, {
      status: "rejected_invalid",
      simulatedPlatformAction: "would_reject_invalid",
      flags: ["correction_would_make_sold_negative"],
      actorRef: event.actorRef,
      reason: event.reason,
      evidenceRefs: event.evidenceRef ? [event.evidenceRef] : [],
    });
  }
  state.sold = newSold;
  const flags = ["manual_sold_correction"];
  if (
    state.storedLimit !== null &&
    (state.sold > state.storedLimit || (remainingFor(state) ?? 0) < 0)
  ) {
    flags.push("oversold_beyond_limit");
    addStateFlag(state, "oversold_beyond_limit");
  }
  return {
    ...outcomeBase(event, state, {
      status: "applied",
      simulatedPlatformAction: "would_update_sold_state",
      soldAfter: state.sold,
      remainingAfter: remainingFor(state),
      flags,
      actorRef: event.actorRef,
      reason: event.reason,
      evidenceRefs: event.evidenceRef ? [event.evidenceRef] : [],
    }),
    soldBefore,
    remainingBefore,
  };
}

const CAPACITY_ADJUSTMENT_KINDS = new Set<CapacityAdjustmentKind>([
  "platform_native_checkout",
  "platform_hold",
  "hold_release",
  "seat_release",
  "manual_edit",
  "manual_adjustment",
]);

function applyCapacityAdjustment(
  ctx: InternalLedgerContext,
  event: CapacityAdjustmentShadowEvent,
): WebhookShadowEventOutcome {
  const target = targetKey(event.instructorSlug, event.mentorshipType);
  let state = ctx.states.get(target);
  if (!state) {
    const mapping = mappingFlagsForTarget(
      ctx.resolution,
      event.instructorSlug,
      event.mentorshipType,
    );
    const limitEntry = ctx.limits.byTarget.get(target);
    state = {
      target,
      instructorSlug: event.instructorSlug,
      mentorshipType: event.mentorshipType,
      canonicalOfferId: mapping.primary?.canonicalOfferId ?? null,
      publicOfferToken: mapping.primary?.publicOfferToken ?? null,
      mappingConfidence:
        mapping.primary === null ? "none" : mapping.primary.confidence,
      mappingFlags: new Set(mapping.flags),
      storedLimit: limitEntry?.storedLimit ?? null,
      storedLimitSource: limitEntry?.source ?? null,
      storedLimitEffectiveAt: limitEntry?.effectiveAt ?? null,
      storedLimitBaselineEffectiveAt: limitEntry?.effectiveAt ?? null,
      storedLimitVersion: limitEntry?.version ?? null,
      storedLimitActorRef: limitEntry?.actorRef ?? null,
      storedLimitApprovalRef: limitEntry?.approvalRef ?? null,
      capacityAdjustment: 0,
      sold: 0,
      platformSpots: null,
      platformVisible: false,
      flags: new Set(),
    };
    ctx.states.set(target, state);
  }
  const evidenceRefs = event.evidenceRef ? [event.evidenceRef] : [];
  if (
    !Number.isInteger(event.delta) ||
    event.delta === 0 ||
    !CAPACITY_ADJUSTMENT_KINDS.has(event.adjustmentKind)
  ) {
    return outcomeBase(event, state, {
      status: "rejected_invalid",
      simulatedPlatformAction: "would_reject_invalid",
      flags: ["invalid_capacity_adjustment"],
      actorRef: event.actorRef,
      reason: event.reason,
      evidenceRefs,
    });
  }
  const isManual =
    event.adjustmentKind === "manual_edit" ||
    event.adjustmentKind === "manual_adjustment";
  if (isManual && (!event.actorRef?.trim() || !event.reason?.trim())) {
    return outcomeBase(event, state, {
      status: "rejected_invalid",
      simulatedPlatformAction: "would_reject_invalid",
      flags: ["manual_capacity_adjustment_requires_actor_and_reason"],
      actorRef: event.actorRef,
      reason: event.reason,
      evidenceRefs,
    });
  }
  const eventEffectiveAt = eventEffectiveTime(event);
  const eventEffectiveMs = eventEffectiveAt
    ? Date.parse(eventEffectiveAt)
    : NaN;
  const snapshotEffectiveMs = state.storedLimitBaselineEffectiveAt
    ? Date.parse(state.storedLimitBaselineEffectiveAt)
    : NaN;
  if (
    Number.isFinite(eventEffectiveMs) &&
    Number.isFinite(snapshotEffectiveMs) &&
    eventEffectiveMs < snapshotEffectiveMs
  ) {
    return outcomeBase(event, state, {
      status: "flagged_no_change",
      simulatedPlatformAction: "would_skip_flagged",
      flags: ["stale_capacity_adjustment_ignored"],
      actorRef: event.actorRef,
      reason: event.reason,
      evidenceRefs,
    });
  }
  const soldBefore = state.sold;
  const remainingBefore = remainingFor(state);
  state.capacityAdjustment += event.delta;
  const flags = ["capacity_adjustment_applied"];
  if (remainingFor(state) !== null && (remainingFor(state) ?? 0) < 0) {
    flags.push("oversold_beyond_limit");
    addStateFlag(state, "oversold_beyond_limit");
  }
  return {
    ...outcomeBase(event, state, {
      status: "applied",
      simulatedPlatformAction: "would_update_adjustment_state",
      soldAfter: state.sold,
      remainingAfter: remainingFor(state),
      flags,
      actorRef: event.actorRef,
      reason: event.reason,
      evidenceRefs,
    }),
    soldBefore,
    remainingBefore,
  };
}

function processEvent(
  ctx: InternalLedgerContext,
  event: WebhookShadowEvent,
): WebhookShadowEventOutcome {
  const fingerprint = eventSemanticFingerprint(event);
  const priorEvent = ctx.processedEventIds.get(event.eventId);
  if (priorEvent !== undefined) {
    const state =
      event.kind === "limit_set" ||
      event.kind === "sold_correction" ||
      event.kind === "capacity_adjustment"
        ? ctx.states.get(
            targetKey(event.instructorSlug, event.mentorshipType),
          ) ?? null
        : null;
    const duplicate = priorEvent === fingerprint;
    return outcomeBase(event, state, {
      status: duplicate ? "duplicate_ignored" : "conflict_ignored",
      simulatedPlatformAction: "would_skip_duplicate",
      flags: [
        duplicate
          ? "duplicate_event_delivery"
          : "event_id_payload_conflict",
      ],
    });
  }
  ctx.processedEventIds.set(event.eventId, fingerprint);

  if (event.kind === "purchase") {
    return applyPurchase(ctx, event, fingerprint);
  }
  if (event.kind === "refund" || event.kind === "cancel") {
    const isRefund = event.kind === "refund";
    const specificId = isRefund ? event.refundId : event.cancelId;
    const idMap = isRefund ? ctx.refundIds : ctx.cancelIds;
    const idem = checkIdempotencyMap(idMap, specificId, fingerprint);
    if (idem.kind !== "new") {
      const matched = findPurchaseForRefundOrCancel(ctx, event);
      const key = Array.from(matched.matches)[0];
      const purchase = key ? ctx.purchasesByKey.get(key) : undefined;
      const state = purchase ? ctx.states.get(purchase.target) ?? null : null;
      return outcomeBase(event, state, {
        status:
          idem.kind === "duplicate" ? "duplicate_ignored" : "conflict_ignored",
        simulatedPlatformAction:
          idem.kind === "duplicate"
            ? "would_skip_duplicate"
            : "would_skip_flagged",
        flags: [
          idem.kind === "duplicate"
            ? isRefund
              ? "duplicate_refund_id_ignored"
              : "duplicate_cancel_id_ignored"
            : isRefund
              ? "refund_id_payload_conflict"
              : "cancel_id_payload_conflict",
        ],
        evidenceRefs:
          "evidenceRef" in event && event.evidenceRef
            ? [event.evidenceRef]
            : [],
      });
    }
    return applyRefundOrCancel(ctx, event);
  }
  if (event.kind === "limit_set") {
    const idem = checkIdempotencyMap(
      ctx.adjustmentIds,
      event.adjustmentId,
      fingerprint,
    );
    if (idem.kind !== "new") {
      const state =
        ctx.states.get(targetKey(event.instructorSlug, event.mentorshipType)) ??
        null;
      return outcomeBase(event, state, {
        status:
          idem.kind === "duplicate" ? "duplicate_ignored" : "conflict_ignored",
        simulatedPlatformAction:
          idem.kind === "duplicate"
            ? "would_skip_duplicate"
            : "would_skip_flagged",
        flags: [
          idem.kind === "duplicate"
            ? "duplicate_limit_adjustment_id_ignored"
            : "limit_adjustment_id_payload_conflict",
        ],
        actorRef: event.actorRef,
        reason: event.reason,
      });
    }
    return applyLimitSet(ctx, event);
  }
  if (event.kind === "capacity_adjustment") {
    const capacityId = event.capacityAdjustmentId ?? event.adjustmentId;
    const idem = checkIdempotencyMap(
      ctx.capacityAdjustmentIds,
      capacityId,
      fingerprint,
    );
    if (idem.kind !== "new") {
      const state =
        ctx.states.get(targetKey(event.instructorSlug, event.mentorshipType)) ??
        null;
      return outcomeBase(event, state, {
        status:
          idem.kind === "duplicate" ? "duplicate_ignored" : "conflict_ignored",
        simulatedPlatformAction:
          idem.kind === "duplicate"
            ? "would_skip_duplicate"
            : "would_skip_flagged",
        flags: [
          idem.kind === "duplicate"
            ? "duplicate_capacity_adjustment_id_ignored"
            : "capacity_adjustment_id_payload_conflict",
        ],
        actorRef: event.actorRef,
        reason: event.reason,
        evidenceRefs: event.evidenceRef ? [event.evidenceRef] : [],
      });
    }
    return applyCapacityAdjustment(ctx, event);
  }
  const idem = checkIdempotencyMap(
    ctx.correctionIds,
    event.correctionId,
    fingerprint,
  );
  if (idem.kind !== "new") {
    const state =
      ctx.states.get(targetKey(event.instructorSlug, event.mentorshipType)) ??
      null;
    return outcomeBase(event, state, {
      status:
        idem.kind === "duplicate" ? "duplicate_ignored" : "conflict_ignored",
      simulatedPlatformAction:
        idem.kind === "duplicate" ? "would_skip_duplicate" : "would_skip_flagged",
      flags: [
        idem.kind === "duplicate"
          ? "duplicate_correction_id_ignored"
          : "correction_id_payload_conflict",
      ],
      actorRef: event.actorRef,
      reason: event.reason,
      evidenceRefs: event.evidenceRef ? [event.evidenceRef] : [],
    });
  }
  return applySoldCorrection(ctx, event);
}

export function buildPublicCheckoutReadPlan(
  targets: Array<{
    instructorSlug: string;
    mentorshipType: MentorshipType;
    offerToken: string;
  }>,
): {
  requests: PublicCheckoutReadRequest[];
  skipped: Array<{
    instructorSlug: string;
    mentorshipType: MentorshipType;
    offerToken: string;
    reason: string;
  }>;
} {
  const requests: PublicCheckoutReadRequest[] = [];
  const skipped: Array<{
    instructorSlug: string;
    mentorshipType: MentorshipType;
    offerToken: string;
    reason: string;
  }> = [];
  for (const target of targets) {
    const token = target.offerToken.trim();
    if (classifyOfferId(token) !== "public_token") {
      skipped.push({
        ...target,
        reason: "non_public_or_placeholder_offer_token",
      });
      continue;
    }
    requests.push({
      instructorSlug: target.instructorSlug,
      mentorshipType: target.mentorshipType,
      offerToken: token,
      method: "GET",
      url: `https://home.huckleberry.art/api/offers/${encodeURIComponent(token)}/checkout?source=embedded`,
      credentialRequired: false,
      write: false,
    });
  }
  return { requests, skipped };
}

export function parsePublicCheckoutAvailabilityResponse(input: {
  instructorSlug: string;
  mentorshipType: MentorshipType;
  offerToken: string;
  checkedAt: string;
  source?: "public_checkout_api" | "fixture_synthetic";
  payload: unknown;
}): PublicCheckoutAvailabilitySnapshot {
  if (!input.payload || typeof input.payload !== "object") {
    throw new Error("Public checkout payload must be an object");
  }
  const payload = input.payload as Record<string, unknown>;
  const offer =
    payload.offer && typeof payload.offer === "object"
      ? (payload.offer as Record<string, unknown>)
      : payload;
  const rawStatus =
    typeof offer.status === "string" ? offer.status.toLowerCase() : "unknown";
  const status: PublicCheckoutAvailabilitySnapshot["status"] =
    rawStatus === "available"
      ? "available"
      : rawStatus === "sold_out" || rawStatus === "soldout"
        ? "sold_out"
        : rawStatus === "unavailable"
          ? "unavailable"
          : "unknown";
  const rawRemaining = offer.quantity_remaining;
  const quantityRemaining =
    typeof rawRemaining === "number" && Number.isFinite(rawRemaining)
      ? rawRemaining
      : null;
  const priceObj =
    payload.price && typeof payload.price === "object"
      ? (payload.price as Record<string, unknown>)
      : undefined;
  const rawPriceType =
    (typeof priceObj?.type === "string" ? priceObj.type : undefined) ??
    (typeof payload.price_type === "string" ? payload.price_type : undefined);
  const priceType: PublicCheckoutAvailabilitySnapshot["priceType"] =
    rawPriceType === "one_time" || rawPriceType === "onetime"
      ? "one_time"
      : rawPriceType === "subscription" || rawPriceType === "recurring"
        ? "subscription"
        : "unknown";
  return {
    instructorSlug: input.instructorSlug,
    mentorshipType: input.mentorshipType,
    offerToken: input.offerToken,
    checkedAt: input.checkedAt,
    status,
    quantityRemaining,
    priceType,
    source: input.source ?? "public_checkout_api",
  };
}

export function comparePublicAvailabilityToLedger(input: {
  snapshots: PublicCheckoutAvailabilitySnapshot[];
  states: ShadowTargetState[];
  resolution: MappingResolutionSummary;
  asOf?: string;
}): PublicAvailabilityReport {
  const rows: PublicAvailabilityRow[] = [];
  const unmatched: PublicAvailabilityReport["unmatched"] = [];
  const missing: PublicAvailabilityReport["missing"] = [];

  // Latest snapshot per target/offer token wins deterministically. Other
  // active offer tokens for the same target are distinct current offers and
  // must also be compared rather than being treated as superseded.
  const latestByKey = new Map<
    string,
    PublicCheckoutAvailabilitySnapshot
  >();
  const supersededKeys = new Set<string>();
  const asOfMs = input.asOf ? Date.parse(input.asOf) : NaN;
  const hasAsOf = Number.isFinite(asOfMs);
  for (const snap of input.snapshots) {
    const checkedMs = Date.parse(snap.checkedAt);
    if (hasAsOf && Number.isFinite(checkedMs) && checkedMs > asOfMs) {
      // Future checkout snapshots must not supersede/participate in a past
      // report; ignore them before choosing the latest snapshot per offer.
      continue;
    }
    const key = `${snap.instructorSlug}|${snap.mentorshipType}|${snap.offerToken.trim()}`;
    const prior = latestByKey.get(key);
    if (!prior) {
      latestByKey.set(key, snap);
      continue;
    }
    supersededKeys.add(key);
    if (Date.parse(snap.checkedAt) >= Date.parse(prior.checkedAt)) {
      latestByKey.set(key, snap);
    }
  }

  const matchedByTarget = new Map<
    string,
    Array<{ key: string; snap: PublicCheckoutAvailabilitySnapshot }>
  >();
  for (const [key, snap] of latestByKey.entries()) {
    const token = snap.offerToken.trim();
    const picked = pickResolvedOffer(input.resolution.byAlias, token);
    const resolvedTarget =
      picked.kind === "found"
        ? targetKey(
            picked.offer.instructorSlug,
            picked.offer.mentorshipType,
          )
        : null;
    const declaredTarget = targetKey(snap.instructorSlug, snap.mentorshipType);
    const flags: string[] = [];
    if (picked.kind !== "found") {
      flags.push(
        picked.kind === "ambiguous"
          ? "public_checkout_ambiguous_offer"
          : "public_checkout_unmatched_offer",
      );
    } else if (resolvedTarget !== declaredTarget) {
      flags.push("public_checkout_target_mismatch");
    }
    if (snap.source === "fixture_synthetic") flags.push("fixture_synthetic");
    if (flags.some((f) => f.startsWith("public_checkout_"))) {
      unmatched.push({
        instructorSlug: snap.instructorSlug,
        mentorshipType: snap.mentorshipType,
        offerToken: token,
        flags: sortedFlags(flags),
      });
      continue;
    }
    const list = matchedByTarget.get(resolvedTarget!) ?? [];
    list.push({ key, snap });
    matchedByTarget.set(resolvedTarget!, list);
  }

  let driftCount = 0;
  let statusMismatchCount = 0;
  let matchedTargetCount = 0;
  for (const state of input.states) {
    const snaps = [...(matchedByTarget.get(state.target) ?? [])].sort(
      (a, b) => {
        const timeDiff =
          Date.parse(b.snap.checkedAt) - Date.parse(a.snap.checkedAt);
        if (timeDiff !== 0) return timeDiff;
        return a.snap.offerToken.localeCompare(b.snap.offerToken);
      },
    );
    if (snaps.length === 0) {
      const flags = ["public_checkout_missing"];
      missing.push({
        instructorSlug: state.instructorSlug,
        mentorshipType: state.mentorshipType,
        flags,
      });
      rows.push({
        instructorSlug: state.instructorSlug,
        mentorshipType: state.mentorshipType,
        offerToken: state.publicOfferToken ?? "",
        checkedAt: "",
        publicStatus: "unknown",
        publicRemaining: null,
        expectedRemaining: state.remaining,
        platformSpots: state.platformSpots,
        remainingDelta: null,
        statusConsistent: null,
        flags,
      });
      continue;
    }
    matchedTargetCount += 1;
    for (const { key, snap } of snaps) {
      const flags: string[] = [];
      if (snap.source === "fixture_synthetic") flags.push("fixture_synthetic");
      if (supersededKeys.has(key)) {
        flags.push("public_checkout_superseded_snapshot");
      }
      const publicRemaining = snap.quantityRemaining;
      const remainingDelta =
        publicRemaining !== null && state.remaining !== null
          ? publicRemaining - state.remaining
          : null;
      if (remainingDelta !== null && remainingDelta !== 0) {
        flags.push("public_checkout_remaining_drift");
        driftCount += 1;
      }
      if (publicRemaining === null) {
        flags.push("public_checkout_remaining_unknown");
      }
      if (snap.status === "sold_out" && (publicRemaining ?? 0) > 0) {
        flags.push("public_checkout_status_mismatch");
        statusMismatchCount += 1;
      }
      if (snap.status === "available" && publicRemaining === 0) {
        flags.push("public_checkout_status_mismatch");
        statusMismatchCount += 1;
      }
      if (snap.status === "unknown") {
        flags.push("public_checkout_status_unknown");
      }
      if (
        snap.priceType &&
        snap.priceType !== "unknown" &&
        state.canonicalOfferId
      ) {
        const resolved = pickResolvedOffer(
          input.resolution.byAlias,
          snap.offerToken,
        );
        if (resolved.kind === "found") {
          const model = resolved.offer.billingModel;
          if (model !== "unknown" && model !== snap.priceType) {
            flags.push("public_checkout_price_type_mismatch");
          }
        }
      }
      const statusConsistent =
        snap.status === "sold_out"
          ? (publicRemaining ?? 0) === 0
          : snap.status === "available"
            ? (publicRemaining ?? 0) > 0
            : null;
      rows.push({
        instructorSlug: state.instructorSlug,
        mentorshipType: state.mentorshipType,
        offerToken: snap.offerToken,
        checkedAt: snap.checkedAt,
        publicStatus: snap.status,
        publicRemaining,
        expectedRemaining: state.remaining,
        platformSpots: state.platformSpots,
        remainingDelta,
        statusConsistent,
        flags: sortedFlags(flags),
      });
    }
  }

  return {
    rows,
    unmatched,
    missing,
    coverage: {
      expectedTargets: input.states.length,
      matched: matchedTargetCount,
      drift: driftCount,
      statusMismatch: statusMismatchCount,
      missing: missing.length,
      unmatched: unmatched.length,
    },
  };
}

export function auditPurchaseEmails(input: {
  emails: PurchaseEmailEvidence[];
  purchaseRecords: AuditPurchaseRecord[];
}): PurchaseEmailAuditReport {
  const flagsById = new Map<string, Set<string>>();
  const add = (id: string, flag: string): void => {
    const set = flagsById.get(id) ?? new Set<string>();
    set.add(flag);
    flagsById.set(id, set);
  };

  const byPurchaseId = new Map<string, AuditPurchaseRecord[]>();
  for (const record of input.purchaseRecords) {
    const pid = record.kajabiPurchaseId?.trim();
    if (!pid) continue;
    const list = byPurchaseId.get(pid) ?? [];
    list.push(record);
    byPurchaseId.set(pid, list);
  }

  const emailPurchaseIdCounts = new Map<string, number>();
  for (const email of input.emails) {
    const pid = email.kajabiPurchaseId?.trim();
    if (pid) {
      emailPurchaseIdCounts.set(pid, (emailPurchaseIdCounts.get(pid) ?? 0) + 1);
    }
  }

  const rows: PurchaseEmailAuditRow[] = [];
  let parsedEmails = 0;
  let skippedEmails = 0;
  let matchedEmails = 0;
  let unmatchedEmails = 0;
  const duplicatePurchaseIds = Array.from(
    emailPurchaseIdCounts.values(),
  ).filter((count) => count > 1).length;
  let conflictEmails = 0;

  for (const email of input.emails) {
    const rowFlags = new Set<string>(flagsById.get(email.resendEmailId) ?? []);
    if (email.parseOutcome !== "parsed") {
      skippedEmails += 1;
      rowFlags.add("email_unparseable_or_skipped");
      rows.push({
        resendEmailId: email.resendEmailId,
        receivedAt: email.receivedAt,
        parseOutcome: email.parseOutcome,
        kajabiPurchaseId: null,
        matchStatus:
          email.parseOutcome === "error" ? "unparseable" : "skipped",
        matchedTarget: null,
        matchedPurchaseStatus: null,
        flags: sortedFlags(rowFlags),
      });
      continue;
    }
    parsedEmails += 1;
    const pid = email.kajabiPurchaseId?.trim() || null;
    if (!email.offerTitle || !email.purchaseType) {
      rowFlags.add("email_missing_offer_fields");
    }
    if (email.conflictWithEmailId) rowFlags.add("email_conflict_marker_present");
    if (pid && (emailPurchaseIdCounts.get(pid) ?? 0) > 1) {
      rowFlags.add("duplicate_email_purchase_id");
      rowFlags.add("email_conflict_duplicate_purchase_id");
      conflictEmails += 1;
    }
    if (!pid) {
      rowFlags.add("email_missing_purchase_id");
      unmatchedEmails += 1;
      rows.push({
        resendEmailId: email.resendEmailId,
        receivedAt: email.receivedAt,
        parseOutcome: email.parseOutcome,
        kajabiPurchaseId: null,
        matchStatus: "unmatched",
        matchedTarget: null,
        matchedPurchaseStatus: null,
        flags: sortedFlags(rowFlags),
      });
      continue;
    }
    const matches = byPurchaseId.get(pid) ?? [];
    if (matches.length === 0) {
      rowFlags.add("email_unmatched_purchase_id");
      unmatchedEmails += 1;
      rows.push({
        resendEmailId: email.resendEmailId,
        receivedAt: email.receivedAt,
        parseOutcome: email.parseOutcome,
        kajabiPurchaseId: pid,
        matchStatus: "unmatched",
        matchedTarget: null,
        matchedPurchaseStatus: null,
        flags: sortedFlags(rowFlags),
      });
      continue;
    }
    if (matches.length > 1) {
      rowFlags.add("email_ambiguous_purchase_id");
      unmatchedEmails += 1;
      rows.push({
        resendEmailId: email.resendEmailId,
        receivedAt: email.receivedAt,
        parseOutcome: email.parseOutcome,
        kajabiPurchaseId: pid,
        matchStatus: "ambiguous",
        matchedTarget: null,
        matchedPurchaseStatus: null,
        flags: sortedFlags(rowFlags),
      });
      continue;
    }
    const record = matches[0];
    const status: PurchaseEmailAuditRow["matchStatus"] =
      record.status === "recorded_no_seat" ? "duplicate_non_seat" : "matched";
    if (status === "matched") matchedEmails += 1;
    else rowFlags.add("email_matched_non_seat_transaction");
    rows.push({
      resendEmailId: email.resendEmailId,
      receivedAt: email.receivedAt,
      parseOutcome: email.parseOutcome,
      kajabiPurchaseId: pid,
      matchStatus: status,
      matchedTarget: record.target,
      matchedPurchaseStatus: record.status,
      flags: sortedFlags(rowFlags),
    });
  }

  const fieldCoverage: Record<string, number> = {
    resendEmailId: 0,
    receivedAt: 0,
    subject: 0,
    offerTitle: 0,
    purchaseType: 0,
    instructorName: 0,
    studentEmailHash: 0,
    kajabiPurchaseId: 0,
    kajabiContactId: 0,
    offerNumericId: 0,
    transactionId: 0,
    amount: 0,
    refundOrCancelStatus: 0,
    subscriptionId: 0,
    quantity: 0,
    lineItems: 0,
  };
  for (const email of input.emails) {
    if (email.resendEmailId) fieldCoverage.resendEmailId += 1;
    if (email.receivedAt) fieldCoverage.receivedAt += 1;
    if (email.subject) fieldCoverage.subject += 1;
    if (email.offerTitle) fieldCoverage.offerTitle += 1;
    if (email.purchaseType) fieldCoverage.purchaseType += 1;
    if (email.instructorName) fieldCoverage.instructorName += 1;
    if (email.studentEmailHash) fieldCoverage.studentEmailHash += 1;
    if (email.kajabiPurchaseId) fieldCoverage.kajabiPurchaseId += 1;
    if (email.kajabiContactId) fieldCoverage.kajabiContactId += 1;
  }

  return {
    totalEmails: input.emails.length,
    parsedEmails,
    skippedEmails,
    matchedEmails,
    unmatchedEmails,
    duplicatePurchaseIds,
    conflictEmails,
    rows,
    fieldCoverage,
    availableData: [
      "resend email id and received timestamp",
      "offer title (free text) and derived purchase type (one-on-one/group/unknown)",
      "instructor name prefix when title uses '<Instructor> - <Offer>'",
      "student name/email hash (for admin review; not logged raw)",
      "Kajabi Purchase ID and contact ID when present in email template",
      "raw body available in admin queue for manual verification (not emitted to alerts)",
    ],
    notAvailableFromEmail: [
      "numeric Kajabi offer ID (only free-text offer title; no reliable join to canonical offer.id)",
      "transaction or payment transaction ID",
      "price/amount/currency/tax/line items",
      "quantity/seat count",
      "refund, partial refund, cancellation, chargeback lifecycle events",
      "subscription id / renewal cadence / renewal vs initial purchase",
      "guaranteed delivery beyond Resend retention (30 days current plan)",
      "authenticity: emails are user-forwardable and support@ is externally writable",
    ],
    evidenceNeeded: [
      "stable purchase id in webhook payload / ledger record for direct email-to-event join",
      "per-offer canonical mapping from offer title or explicit offer token in confirmation template",
      "refund/cancellation notification email template or manual admin evidence workflow",
      "subscription/renewal receipt fields and subscription id if recurring offers continue",
      "retention/export of Resend email ids and thread ids before 30-day expiry",
      "admin approval record linking email evidence to any manual correction/seat release",
    ],
  };
}

function alertsFor(
  input: {
    asOf?: string;
    states: ShadowTargetState[];
    publicReport: PublicAvailabilityReport;
    outcomes: WebhookShadowEventOutcome[];
    emailReport: PurchaseEmailAuditReport;
  },
): ShadowAlertEnvelope[] {
  const alerts: ShadowAlertEnvelope[] = [];
  const generatedFor = input.asOf ?? null;

  const eventIdsByTarget = new Map<string, Set<string>>();
  const evidenceByTarget = new Map<string, Set<string>>();
  for (const outcome of input.outcomes) {
    if (!outcome.target) continue;
    const ids = eventIdsByTarget.get(outcome.target) ?? new Set<string>();
    ids.add(outcome.eventId);
    eventIdsByTarget.set(outcome.target, ids);
    const refs = evidenceByTarget.get(outcome.target) ?? new Set<string>();
    for (const ref of outcome.evidenceRefs) refs.add(ref);
    evidenceByTarget.set(outcome.target, refs);
  }

  for (const state of input.states) {
    if (state.drift !== null && state.drift !== 0) {
      const critical =
        (state.remaining !== null && state.remaining < 0) ||
        (state.platformSpots === 0 && (state.remaining ?? 0) > 0) ||
        Math.abs(state.drift) >= 2;
      const flags = [
        ...state.flags,
        ...state.mappingFlags,
        "platform_vs_ledger_drift",
      ];
      const dedupeKey = `kajabi_inventory_drift:${state.target}:${String(state.platformSpots)}:${String(state.remaining)}:${String(state.drift)}:${sortedFlags(flags).join(",")}`;
      alerts.push({
        schemaVersion: "kajabi-inventory-shadow-alert/v1",
        alertType: "kajabi_inventory_drift",
        severity: critical ? "critical" : "warning",
        dedupeKey,
        dryRun: true,
        deliveryMode: "dry_run",
        liveSend: false,
        generatedFor,
        source: "kajabi_webhook_ledger_shadow",
        instructorSlug: state.instructorSlug,
        mentorshipType: state.mentorshipType,
        canonicalOfferId: state.canonicalOfferId,
        publicOfferToken: state.publicOfferToken,
        expectedRemaining: state.remaining,
        platformSpots: state.platformSpots,
        driftAmount: state.drift,
        flags: sortedFlags(flags),
        eventIds: Array.from(eventIdsByTarget.get(state.target) ?? []).sort(),
        evidenceRefs: Array.from(evidenceByTarget.get(state.target) ?? []).sort(),
        recommendedAction: "review_only_no_write",
        message: `Shadow drift for ${state.instructorSlug} (${state.mentorshipType}): platform spots ${String(state.platformSpots)} vs ledger expected ${String(state.remaining)} (delta ${String(state.drift)}). No write performed.`,
      });
    }
    if (
      state.mappingFlags.includes("missing_offer_mapping") ||
      state.mappingFlags.includes("mapping_conflict")
    ) {
      const flags = state.mappingFlags.filter(
        (f) => f === "missing_offer_mapping" || f === "mapping_conflict",
      );
      alerts.push({
        schemaVersion: "kajabi-inventory-shadow-alert/v1",
        alertType: "kajabi_mapping_exception",
        severity: "warning",
        dedupeKey: `kajabi_mapping_exception:${state.target}:${flags.join(",")}`,
        dryRun: true,
        deliveryMode: "dry_run",
        liveSend: false,
        generatedFor,
        source: "kajabi_webhook_ledger_shadow",
        instructorSlug: state.instructorSlug,
        mentorshipType: state.mentorshipType,
        canonicalOfferId: state.canonicalOfferId,
        publicOfferToken: state.publicOfferToken,
        expectedRemaining: state.remaining,
        platformSpots: state.platformSpots,
        driftAmount: state.drift,
        flags: sortedFlags(flags),
        eventIds: [],
        evidenceRefs: [],
        recommendedAction: "review_only_no_write",
        message: `Mapping exception for ${state.instructorSlug} (${state.mentorshipType}): ${flags.join(", ")}.`,
      });
    }
  }

  for (const row of input.publicReport.rows) {
    const driftFlags = row.flags.filter(
      (f) =>
        f === "public_checkout_remaining_drift" ||
        f === "public_checkout_status_mismatch" ||
        f === "public_checkout_price_type_mismatch",
    );
    if (driftFlags.length === 0) continue;
    const critical =
      row.flags.includes("public_checkout_status_mismatch") ||
      (row.publicRemaining === 0 &&
        row.expectedRemaining !== null &&
        row.expectedRemaining > 0);
    const target = targetKey(row.instructorSlug, row.mentorshipType);
    const flags = [
      ...row.flags.filter((f) => f.startsWith("public_checkout_")),
      "public_vs_ledger_drift",
    ];
    alerts.push({
      schemaVersion: "kajabi-inventory-shadow-alert/v1",
      alertType: "kajabi_public_checkout_drift",
      severity: critical ? "critical" : "warning",
      dedupeKey: `kajabi_public_checkout_drift:${target}:${row.offerToken}:${String(row.publicRemaining)}:${String(row.expectedRemaining)}:${sortedFlags(flags).join(",")}`,
      dryRun: true,
      deliveryMode: "dry_run",
      liveSend: false,
      generatedFor,
      source: "kajabi_webhook_ledger_shadow",
      instructorSlug: row.instructorSlug,
      mentorshipType: row.mentorshipType,
      canonicalOfferId: null,
      publicOfferToken: row.offerToken,
      expectedRemaining: row.expectedRemaining,
      platformSpots: row.platformSpots,
      publicRemaining: row.publicRemaining,
      driftAmount:
        row.publicRemaining !== null && row.expectedRemaining !== null
          ? row.publicRemaining - row.expectedRemaining
          : null,
      flags: sortedFlags(flags),
      eventIds: Array.from(eventIdsByTarget.get(target) ?? []).sort(),
      evidenceRefs: [row.offerToken],
      recommendedAction: "review_only_no_write",
      message: `Public checkout drift for ${row.instructorSlug} (${row.mentorshipType}, token ${row.offerToken}): public remaining ${String(row.publicRemaining)} vs ledger expected ${String(row.expectedRemaining)}. No write performed.`,
    });
  }

  const anomalousOutcome = (outcome: WebhookShadowEventOutcome): boolean => {
    if (
      outcome.status === "orphan_flagged" ||
      outcome.status === "conflict_ignored" ||
      outcome.status === "rejected_invalid" ||
      outcome.status === "unmapped_offer" ||
      outcome.status === "flagged_no_change"
    ) {
      return true;
    }
    return (
      outcome.flags.includes("oversold_beyond_limit") ||
      outcome.flags.includes("partial_refund_requires_manual_review") ||
      outcome.flags.includes("subscription_after_cancel_requires_review") ||
      outcome.flags.includes("renewal_without_subscription_id_requires_review") ||
      outcome.flags.includes("duplicate_purchase_quantity_mismatch") ||
      outcome.flags.includes("event_id_payload_conflict")
    );
  };

  for (const outcome of input.outcomes) {
    if (!anomalousOutcome(outcome)) continue;
    const critical =
      outcome.flags.includes("oversold_beyond_limit") ||
      outcome.status === "conflict_ignored";
    const flags = sortedFlags([
      ...outcome.flags,
      `outcome:${outcome.status}`,
    ]);
    alerts.push({
      schemaVersion: "kajabi-inventory-shadow-alert/v1",
      alertType: "kajabi_ledger_event_anomaly",
      severity: critical ? "critical" : "warning",
      dedupeKey: `kajabi_ledger_event_anomaly:${outcome.eventId}:${outcome.kind}:${flags.join(",")}`,
      dryRun: true,
      deliveryMode: "dry_run",
      liveSend: false,
      generatedFor,
      source: "kajabi_webhook_ledger_shadow",
      instructorSlug: outcome.instructorSlug ?? undefined,
      mentorshipType: outcome.mentorshipType ?? undefined,
      canonicalOfferId: outcome.canonicalOfferId,
      publicOfferToken: outcome.publicOfferToken,
      expectedRemaining: outcome.remainingAfter,
      platformSpots: null,
      publicRemaining: null,
      driftAmount: null,
      flags,
      eventIds: [outcome.eventId],
      evidenceRefs: outcome.evidenceRefs,
      recommendedAction: "review_only_no_write",
      message: `Ledger anomaly for event ${outcome.eventId} (${outcome.kind}/${outcome.status}): ${flags.join(", ")}. No write performed.`,
    });
  }

  for (const row of input.emailReport.rows) {
    const exceptionFlags = row.flags.filter(
      (f) =>
        f === "email_unmatched_purchase_id" ||
        f === "email_ambiguous_purchase_id" ||
        f === "email_conflict_duplicate_purchase_id" ||
        f === "email_missing_purchase_id" ||
        f === "email_unparseable_or_skipped",
    );
    if (exceptionFlags.length === 0) continue;
    alerts.push({
      schemaVersion: "kajabi-inventory-shadow-alert/v1",
      alertType: "kajabi_email_audit_exception",
      severity: "warning",
      dedupeKey: `kajabi_email_audit_exception:${row.resendEmailId}:${sortedFlags(exceptionFlags).join(",")}`,
      dryRun: true,
      deliveryMode: "dry_run",
      liveSend: false,
      generatedFor,
      source: "kajabi_webhook_ledger_shadow",
      flags: sortedFlags(exceptionFlags),
      eventIds: [],
      evidenceRefs: [`resend-email:${row.resendEmailId}`],
      recommendedAction: "review_only_no_write",
      message: `Purchase email audit exception for ${row.resendEmailId}: ${exceptionFlags.join(", ")}.`,
    });
  }

  return alerts;
}

function buildAlertLog(
  alerts: ShadowAlertEnvelope[],
  asOf?: string,
): ShadowAlertLog {
  return {
    mode: "dry_run_shadow_only",
    delivered: false,
    liveSends: 0,
    entries: alerts.map((alert) => ({
      loggedAt: asOf ?? null,
      dedupeKey: alert.dedupeKey,
      alertType: alert.alertType,
      severity: alert.severity,
      instructorSlug: alert.instructorSlug,
      summary: alert.message,
      delivered: false,
      liveSend: false,
    })),
  };
}

function buildPublicStates(ctx: InternalLedgerContext): ShadowTargetState[] {
  return Array.from(ctx.states.values())
    .sort((a, b) => a.target.localeCompare(b.target))
    .map((state) => {
      const remaining = remainingFor(state);
      const drift =
        state.platformSpots !== null && remaining !== null
          ? state.platformSpots - remaining
          : null;
      const flags = new Set<string>(state.flags);
      if (state.storedLimit !== null && remaining !== null && remaining < 0) {
        flags.add("negative_remaining");
      }
      for (const mappingFlag of state.mappingFlags) flags.add(mappingFlag);
      const activeSubscriptionIds = Array.from(ctx.subscriptions.values())
        .filter((sub) => sub.target === state.target && sub.active)
        .map((sub) => sub.subscriptionId)
        .sort();
      return {
        target: state.target,
        instructorSlug: state.instructorSlug,
        mentorshipType: state.mentorshipType,
        canonicalOfferId: state.canonicalOfferId,
        publicOfferToken: state.publicOfferToken,
        mappingConfidence: state.mappingConfidence,
        mappingFlags: sortedFlags(state.mappingFlags),
        storedLimit: state.storedLimit,
        storedLimitSource: state.storedLimitSource,
        storedLimitEffectiveAt: state.storedLimitEffectiveAt,
        storedLimitVersion: state.storedLimitVersion,
        storedLimitActorRef: state.storedLimitActorRef,
        storedLimitApprovalRef: state.storedLimitApprovalRef,
        capacityAdjustment: state.capacityAdjustment,
        sold: state.sold,
        remaining,
        platformSpots: state.platformSpots,
        platformVisible: state.platformVisible,
        drift,
        activeSubscriptionIds,
        flags: sortedFlags(flags),
      };
    });
}

export function runWebhookInventoryShadow(
  input: WebhookShadowInput,
): WebhookInventoryShadowResult {
  const resolution = resolveOfferMappings(input);
  const limits = resolveStoredLimits(
    input.instructors,
    input.storedLimits,
    resolution,
    input.asOf,
  );
  const { states, platformByTarget } = buildInitialStates(
    input,
    resolution,
    limits,
  );

  const ctx: InternalLedgerContext = {
    resolution,
    states,
    limits,
    platformByTarget,
    processedEventIds: new Map(),
    refundIds: new Map(),
    cancelIds: new Map(),
    adjustmentIds: new Map(),
    correctionIds: new Map(),
    capacityAdjustmentIds: new Map(),
    purchasesByKey: new Map(),
    purchaseAliasIndex: new Map(),
    subscriptions: new Map(),
    outcomes: [],
  };

  // Filter dated events against the same evaluation time as stored-limit
  // snapshots: events occurring after asOf are excluded, boundary-equal events
  // are included, and undated legacy events keep processing-order behavior.
  const asOfMs = input.asOf ? Date.parse(input.asOf) : NaN;
  const hasAsOf = Number.isFinite(asOfMs);
  const events = hasAsOf
    ? input.events.filter((event) => {
        const eventTime = eventEffectiveTime(event);
        if (!eventTime) return true;
        return Date.parse(eventTime) <= asOfMs;
      })
    : input.events;
  for (const event of events) {
    const outcome = processEvent(ctx, event);
    ctx.outcomes.push(outcome);
  }

  const publicStates = buildPublicStates(ctx);
  const publicReport = comparePublicAvailabilityToLedger({
    snapshots: input.publicAvailability ?? [],
    states: publicStates,
    resolution,
    asOf: input.asOf,
  });
  const purchaseRecords: AuditPurchaseRecord[] = Array.from(
    ctx.purchasesByKey.values(),
  ).map((purchase) => ({
    identityKey: purchase.identityKey,
    aliases: Array.from(purchase.aliases).sort(),
    target: purchase.target,
    instructorSlug: ctx.states.get(purchase.target)?.instructorSlug ?? "",
    mentorshipType:
      ctx.states.get(purchase.target)?.mentorshipType ?? "one-on-one",
    transactionId: purchase.transactionId,
    paymentTransactionId: purchase.paymentTransactionId,
    subscriptionId: purchase.subscriptionId,
    kajabiPurchaseId: purchase.kajabiPurchaseId,
    quantity: purchase.quantity,
    soldUnits: purchase.soldUnits,
    status: purchase.status,
    appliedEventIds: [...purchase.appliedEventIds],
    rawEventTypes: [...purchase.rawEventTypes],
  }));
  // Emails share the same asOf cutoff as ledger events: dated emails received
  // after asOf are excluded before auditing, boundary-equal emails are
  // included, and undated legacy emails remain included.
  const purchaseEmails = hasAsOf
    ? (input.purchaseEmails ?? []).filter((email) => {
        const receivedMs = emailReceivedAtMs(email);
        return receivedMs === null || receivedMs <= asOfMs;
      })
    : input.purchaseEmails ?? [];
  const emailReport = auditPurchaseEmails({
    emails: purchaseEmails,
    purchaseRecords,
  });
  const alerts = alertsFor({
    asOf: input.asOf,
    states: publicStates,
    publicReport,
    outcomes: ctx.outcomes,
    emailReport,
  });

  const auditTrailSummary = {
    eventsProcessed: ctx.outcomes.length,
    applied: ctx.outcomes.filter((o) => o.status === "applied").length,
    appliedNoChange: ctx.outcomes.filter(
      (o) => o.status === "applied_no_change",
    ).length,
    duplicatesIgnored: ctx.outcomes.filter(
      (o) => o.status === "duplicate_ignored",
    ).length,
    conflictsIgnored: ctx.outcomes.filter(
      (o) => o.status === "conflict_ignored",
    ).length,
    flaggedNoChange: ctx.outcomes.filter(
      (o) => o.status === "flagged_no_change",
    ).length,
    orphansFlagged: ctx.outcomes.filter(
      (o) => o.status === "orphan_flagged",
    ).length,
    unmapped: ctx.outcomes.filter((o) => o.status === "unmapped_offer").length,
    rejectedInvalid: ctx.outcomes.filter(
      (o) => o.status === "rejected_invalid",
    ).length,
    eventIds: ctx.outcomes.map((o) => o.eventId),
    evidenceRefs: sortedFlags(
      ctx.outcomes.flatMap((o) => o.evidenceRefs),
    ),
  };

  const mappingCoverage = {
    targets: publicStates.length,
    canonicalNumericResolved: publicStates.filter(
      (s) =>
        s.canonicalOfferId !== null && /^\d+$/.test(s.canonicalOfferId),
    ).length,
    highConfidence: publicStates.filter(
      (s) => s.mappingConfidence === "high",
    ).length,
    mediumConfidence: publicStates.filter(
      (s) => s.mappingConfidence === "medium",
    ).length,
    lowConfidence: publicStates.filter(
      (s) => s.mappingConfidence === "low",
    ).length,
    missingOrConflict: publicStates.filter(
      (s) =>
        s.mappingConfidence === "none" ||
        s.mappingFlags.includes("mapping_conflict"),
    ).length,
  };

  return {
    fixtureOnly: input.fixture?.fixtureOnly ?? false,
    dryRun: true,
    safety: {
      platformWrites: 0,
      kajabiWrites: 0,
      liveNotifications: 0,
      networkCalls: 0,
      dryRunOnly: true,
    },
    mappingCoverage,
    storedLimitCoverage: {
      resolved: limits.resolvedCount,
      missing: limits.missingCount,
      flags: limits.flags,
    },
    ledger: {
      targets: publicStates,
      outcomes: ctx.outcomes,
      purchaseRecords,
      auditTrailSummary,
    },
    publicAvailability: publicReport,
    emailAudit: emailReport,
    alerts,
    alertLog: buildAlertLog(alerts, input.asOf),
  };
}
