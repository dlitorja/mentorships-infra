import { createHash } from "node:crypto";

/**
 * Step 163/168 safe sanitized NeetoCal proof-package serializer.
 *
 * The Convex query returns only allowlisted, already-safe fields. This module
 * performs a second, fail-closed allowlist validation/redaction pass, orders the
 * projection deterministically, and emits canonical compact JSON plus a
 * SHA-256 manifest. It never accepts raw webhook payloads, hosts, emails,
 * secrets, or provider objects.
 */

export const NEETOCAL_PROOF_PACKAGE_ROUTE = "/api/admin/neetocal/proof-package";
export const NEETOCAL_PROOF_PACKAGE_PATH = "inline://neetocal-proof-package.json";
export const NEETOCAL_PROOF_PACKAGE_MANIFEST_VERSION = "1";
export const NEETOCAL_PROOF_PACKAGE_ID = "neetocal-proof-package";
export const NEETOCAL_PROOF_PACKAGE_SCHEMA_VERSION = 1;
export const NEETOCAL_PROOF_BASELINE_CUTOFF_UTC = "2026-12-24T19:07:37.140Z";

export const NEETOCAL_PROOF_APPROVED_SYNTHETIC_SIDS = ["8wqtujz", "ksw3kqv"] as const;
export const NEETOCAL_PROOF_APPROVED_MAPPING_SESSION_IDS = [
  "q1745d8rc5b401wbp79jvag2k98mpcbq",
] as const;
export const NEETOCAL_PROOF_NAMES_ONLY_ENV = [
  "NEETOCAL_ENABLED",
  "NEETOCAL_WEBHOOK_ENABLED",
  "NEETOCAL_SYNC_ENABLED",
  "NEETOCAL_TEMPLATE_ID",
] as const;

const QUARANTINE_REASON_CODES = [
  "missing_correlation",
  "unknown_booking_sid",
  "ambiguous_correlation",
  "conflicting_booking_time",
  "unmapped_host",
  "unmapped_link",
  "unexpected_payment_event",
  "unrecognized_shape",
  "stale_or_out_of_order_event",
  "vendor_error",
  "internal_error",
] as const;

const SAFE_ERROR_CODES = new Set([
  "MISSING_CORRELATION",
  "UNKNOWN_BOOKING_SID",
  "AMBIGUOUS_CORRELATION",
  "CONFLICTING_BOOKING_TIME",
  "UNMAPPED_HOST",
  "UNMAPPED_LINK",
  "UNEXPECTED_PAYMENT_EVENT",
  "UNRECOGNIZED_SHAPE",
  "STALE_OR_OUT_OF_ORDER_EVENT",
  "VENDOR_ERROR",
  "INTERNAL_ERROR",
  "UNSPECIFIED_ERROR",
]);

const ROW_TYPES = new Set(["create", "update", "cancel", "unknown"]);
const ROW_STATUSES = new Set(["processed", "quarantined", "failed", "received"]);
const SESSION_STATUSES = new Set(["scheduled", "completed", "canceled", "no_show"]);
const CLASSIFICATIONS = new Set([
  "baseline-old",
  "new-create",
  "new-update",
  "new-icloud",
  "unexplained",
]);
const MAPPING_SOURCES = new Set(["webhook_rule", "admin_manual"]);
const CONNECTION_STATES = new Set(["connected", "needs_reconnecting", "not_connected"]);
const RECONNECT_BEHAVIORS = new Set([
  "not_collected",
  "reconnected",
  "needs_reconnecting_observed",
  "not_connected_observed",
]);

const FORBIDDEN_KEYS = new Set([
  "rawPayload",
  "raw_payload",
  "bodyHash",
  "body_hash",
  "payloadFingerprint",
  "payload_fingerprint",
  "hosts",
  "hostEmail",
  "host_email",
  "email",
  "studentEmail",
  "student_email",
  "studentName",
  "student_name",
  "name",
  "providerEventId",
  "provider_event_id",
  "secret",
  "token",
  "password",
  "credential",
  "credentials",
  "authorization",
  "cookie",
  "cookies",
]);

export class ProofPackageProjectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProofPackageProjectionError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertNoForbiddenKeys(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenKeys(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new ProofPackageProjectionError(`Forbidden field rejected at ${path}.${key}`);
    }
    assertNoForbiddenKeys(child, `${path}.${key}`);
  }
}

function expectExactObject(
  value: unknown,
  path: string,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ProofPackageProjectionError(`Expected object at ${path}`);
  }
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ProofPackageProjectionError(`Unknown field rejected at ${path}.${key}`);
    }
  }
  for (const key of allowedKeys) {
    if (!(key in value)) {
      throw new ProofPackageProjectionError(`Missing field at ${path}.${key}`);
    }
  }
  return value;
}

function redactUnsupportedString(
  value: unknown,
  allowed: Set<string> | null,
  path: string,
): string {
  if (typeof value !== "string") {
    throw new ProofPackageProjectionError(`Expected string at ${path}`);
  }
  if (allowed && !allowed.has(value)) return "redacted";
  return value;
}

function optionalRedactedString(
  value: unknown,
  allowed: Set<string> | null,
  path: string,
): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new ProofPackageProjectionError(`Expected string or null at ${path}`);
  }
  if (allowed && !allowed.has(value)) return null;
  return value;
}

function optionalIsoString(value: unknown, path: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new ProofPackageProjectionError(`Expected ISO timestamp or null at ${path}`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProofPackageProjectionError(`Expected non-negative integer at ${path}`);
  }
  return value;
}

function booleanOrNull(value: unknown, path: string): boolean | null {
  if (value === null || typeof value === "boolean") return value;
  throw new ProofPackageProjectionError(`Expected boolean or null at ${path}`);
}

function booleanValue(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") {
    throw new ProofPackageProjectionError(`Expected boolean at ${path}`);
  }
  return value;
}

function stringOrNull(value: unknown, path: string): string | null {
  if (value === null || typeof value === "string") return value;
  throw new ProofPackageProjectionError(`Expected string or null at ${path}`);
}

const COUNT_KEYS = [
  "total",
  "processed",
  "quarantined",
  "failed",
  "received",
  "invalidSignatures",
  "duplicateRows",
] as const;

const QUARANTINE_BREAKDOWN_KEYS = QUARANTINE_REASON_CODES;

const ROW_KEYS = [
  "rowId",
  "receivedAtUtc",
  "processedAtUtc",
  "mappedAtUtc",
  "type",
  "status",
  "signatureValid",
  "bookingSid",
  "quarantineReasonCode",
  "errorCode",
  "mappingSessionId",
  "mappingSource",
  "classification",
] as const;

function sanitizeProjection(input: unknown): Record<string, unknown> {
  assertNoForbiddenKeys(input);
  const root = expectExactObject(input, "$", [
    "schemaVersion",
    "baselineCutoffUtc",
    "environment",
    "ledger",
    "fixtureBooleans",
    "iCloudProof",
    "ciDeployReview",
    "invariants",
  ]);

  if (root.schemaVersion !== NEETOCAL_PROOF_PACKAGE_SCHEMA_VERSION) {
    throw new ProofPackageProjectionError("Unsupported schemaVersion");
  }
  if (root.baselineCutoffUtc !== NEETOCAL_PROOF_BASELINE_CUTOFF_UTC) {
    throw new ProofPackageProjectionError("Unexpected baselineCutoffUtc");
  }

  // Approved mapping target IDs come from the fixed allowlist plus synthetic
  // sessions declared in the same validated package (bounded by the approved
  // synthetic SID). This keeps query and serializer approval rules aligned
  // without widening to arbitrary session IDs.
  const approvedMappingSessionIds = new Set<string>(
    NEETOCAL_PROOF_APPROVED_MAPPING_SESSION_IDS,
  );
  const rawInvariants = isRecord(root.invariants) ? root.invariants : null;
  const rawSyntheticSessions =
    rawInvariants && Array.isArray(rawInvariants.syntheticSessions)
      ? rawInvariants.syntheticSessions
      : [];
  for (const rawSession of rawSyntheticSessions) {
    if (
      isRecord(rawSession) &&
      rawSession.neetoBookingSid === "8wqtujz" &&
      typeof rawSession.id === "string" &&
      rawSession.id.length > 0
    ) {
      approvedMappingSessionIds.add(rawSession.id);
    }
  }

  const env = expectExactObject(root.environment, "$.environment", [
    "service",
    "route",
    "namesOnlyEnv",
    "healthStatus",
    "deploymentCommit",
    "convexDeployment",
    "convexDeploymentMismatch",
  ]);
  if (env.service !== "platform" || env.route !== NEETOCAL_PROOF_PACKAGE_ROUTE) {
    throw new ProofPackageProjectionError("Unexpected environment identity");
  }
  if (
    !Array.isArray(env.namesOnlyEnv) ||
    env.namesOnlyEnv.length !== NEETOCAL_PROOF_NAMES_ONLY_ENV.length ||
    env.namesOnlyEnv.some((value, index) => value !== NEETOCAL_PROOF_NAMES_ONLY_ENV[index])
  ) {
    throw new ProofPackageProjectionError("Unexpected namesOnlyEnv");
  }
  const environment = {
    service: "platform",
    route: NEETOCAL_PROOF_PACKAGE_ROUTE,
    namesOnlyEnv: [...NEETOCAL_PROOF_NAMES_ONLY_ENV],
    healthStatus: stringOrNull(env.healthStatus, "$.environment.healthStatus"),
    deploymentCommit: stringOrNull(
      env.deploymentCommit,
      "$.environment.deploymentCommit",
    ),
    convexDeployment: stringOrNull(
      env.convexDeployment,
      "$.environment.convexDeployment",
    ),
    convexDeploymentMismatch: booleanOrNull(
      env.convexDeploymentMismatch,
      "$.environment.convexDeploymentMismatch",
    ),
  };

  const ledger = expectExactObject(root.ledger, "$.ledger", [
    "counts",
    "baselineComparison",
    "classificationCounts",
    "rows",
  ]);
  const counts = expectExactObject(ledger.counts, "$.ledger.counts", [
    ...COUNT_KEYS,
    "quarantineReasonBreakdown",
  ]);
  const reasonBreakdown = expectExactObject(
    counts.quarantineReasonBreakdown,
    "$.ledger.counts.quarantineReasonBreakdown",
    QUARANTINE_BREAKDOWN_KEYS,
  );
  const safeCounts: Record<string, unknown> = {};
  for (const key of COUNT_KEYS) {
    safeCounts[key] = nonNegativeInteger(counts[key], `$.ledger.counts.${key}`);
  }
  safeCounts.quarantineReasonBreakdown = Object.fromEntries(
    QUARANTINE_BREAKDOWN_KEYS.map((key) => [
      key,
      nonNegativeInteger(
        reasonBreakdown[key],
        `$.ledger.counts.quarantineReasonBreakdown.${key}`,
      ),
    ]),
  );

  const baseline = expectExactObject(
    ledger.baselineComparison,
    "$.ledger.baselineComparison",
    [
      "expectedTotal",
      "expectedProcessed",
      "expectedQuarantined",
      "expectedFailed",
      "expectedReceived",
      "expectedInvalidSignatures",
      "observedTotal",
      "observedProcessed",
      "observedQuarantined",
      "observedFailed",
      "observedReceived",
      "observedInvalidSignatures",
      "countsMatchExpected",
    ],
  );
  const baselineComparison = {
    expectedTotal: nonNegativeInteger(
      baseline.expectedTotal,
      "$.ledger.baselineComparison.expectedTotal",
    ),
    expectedProcessed: nonNegativeInteger(
      baseline.expectedProcessed,
      "$.ledger.baselineComparison.expectedProcessed",
    ),
    expectedQuarantined: nonNegativeInteger(
      baseline.expectedQuarantined,
      "$.ledger.baselineComparison.expectedQuarantined",
    ),
    expectedFailed: nonNegativeInteger(
      baseline.expectedFailed,
      "$.ledger.baselineComparison.expectedFailed",
    ),
    expectedReceived: nonNegativeInteger(
      baseline.expectedReceived,
      "$.ledger.baselineComparison.expectedReceived",
    ),
    expectedInvalidSignatures: nonNegativeInteger(
      baseline.expectedInvalidSignatures,
      "$.ledger.baselineComparison.expectedInvalidSignatures",
    ),
    observedTotal: nonNegativeInteger(
      baseline.observedTotal,
      "$.ledger.baselineComparison.observedTotal",
    ),
    observedProcessed: nonNegativeInteger(
      baseline.observedProcessed,
      "$.ledger.baselineComparison.observedProcessed",
    ),
    observedQuarantined: nonNegativeInteger(
      baseline.observedQuarantined,
      "$.ledger.baselineComparison.observedQuarantined",
    ),
    observedFailed: nonNegativeInteger(
      baseline.observedFailed,
      "$.ledger.baselineComparison.observedFailed",
    ),
    observedReceived: nonNegativeInteger(
      baseline.observedReceived,
      "$.ledger.baselineComparison.observedReceived",
    ),
    observedInvalidSignatures: nonNegativeInteger(
      baseline.observedInvalidSignatures,
      "$.ledger.baselineComparison.observedInvalidSignatures",
    ),
    countsMatchExpected: booleanValue(
      baseline.countsMatchExpected,
      "$.ledger.baselineComparison.countsMatchExpected",
    ),
  };

  const classificationCountsRaw = expectExactObject(
    ledger.classificationCounts,
    "$.ledger.classificationCounts",
    [...CLASSIFICATIONS],
  );
  const classificationCounts = Object.fromEntries(
    [...CLASSIFICATIONS].map((key) => [
      key,
      nonNegativeInteger(
        classificationCountsRaw[key],
        `$.ledger.classificationCounts.${key}`,
      ),
    ]),
  );

  if (!Array.isArray(ledger.rows)) {
    throw new ProofPackageProjectionError("Expected rows array");
  }
  const rows = ledger.rows.map((rawRow, index) => {
    const path = `$.ledger.rows[${index}]`;
    const row = expectExactObject(rawRow, path, ROW_KEYS);
    const type = redactUnsupportedString(row.type, ROW_TYPES, `${path}.type`);
    const status = redactUnsupportedString(row.status, ROW_STATUSES, `${path}.status`);
    const classification = redactUnsupportedString(
      row.classification,
      CLASSIFICATIONS,
      `${path}.classification`,
    );
    const bookingSid = optionalRedactedString(
      row.bookingSid,
      new Set<string>(NEETOCAL_PROOF_APPROVED_SYNTHETIC_SIDS),
      `${path}.bookingSid`,
    );
    const quarantineReasonCode = optionalRedactedString(
      row.quarantineReasonCode,
      new Set<string>(QUARANTINE_REASON_CODES),
      `${path}.quarantineReasonCode`,
    );
    const errorCode = optionalRedactedString(
      row.errorCode,
      SAFE_ERROR_CODES,
      `${path}.errorCode`,
    );
    const mappingSessionId = optionalRedactedString(
      row.mappingSessionId,
      approvedMappingSessionIds,
      `${path}.mappingSessionId`,
    );
    const mappingSource = optionalRedactedString(
      row.mappingSource,
      MAPPING_SOURCES,
      `${path}.mappingSource`,
    );
    if (typeof row.rowId !== "string" || !row.rowId) {
      throw new ProofPackageProjectionError(`Expected rowId at ${path}.rowId`);
    }
    return {
      rowId: row.rowId,
      receivedAtUtc: optionalIsoString(row.receivedAtUtc, `${path}.receivedAtUtc`),
      processedAtUtc: optionalIsoString(row.processedAtUtc, `${path}.processedAtUtc`),
      mappedAtUtc: optionalIsoString(row.mappedAtUtc, `${path}.mappedAtUtc`),
      type,
      status,
      signatureValid: booleanValue(row.signatureValid, `${path}.signatureValid`),
      bookingSid,
      quarantineReasonCode,
      errorCode,
      mappingSessionId,
      mappingSource,
      classification,
    };
  });
  rows.sort((a, b) => {
    const aTime = a.receivedAtUtc ?? "";
    const bTime = b.receivedAtUtc ?? "";
    if (aTime < bTime) return -1;
    if (aTime > bTime) return 1;
    return a.rowId.localeCompare(b.rowId);
  });

  const fixture = expectExactObject(root.fixtureBooleans, "$.fixtureBooleans", ["rows"]);
  if (!Array.isArray(fixture.rows)) {
    throw new ProofPackageProjectionError("Expected fixtureBooleans.rows array");
  }
  const fixtureRows = fixture.rows.map((rawFixture, index) => {
    const path = `$.fixtureBooleans.rows[${index}]`;
    const item = expectExactObject(rawFixture, path, [
      "rowId",
      "method",
      "sid_matches_approved_constant",
      "hosts_object_array_single",
      "host_email_matches_approved_synthetic_test",
      "forbidden_field_presence",
      "status_processed",
      "signature_valid",
      "no_duplicate",
    ]);
    if (typeof item.rowId !== "string" || !item.rowId) {
      throw new ProofPackageProjectionError(`Expected rowId at ${path}.rowId`);
    }
    const forbidden = expectExactObject(
      item.forbidden_field_presence,
      `${path}.forbidden_field_presence`,
      ["metadata", "link", "reschedule", "payment", "error", "root_event_fields"],
    );
    return {
      rowId: item.rowId,
      method: redactUnsupportedString(
        item.method,
        new Set(["create", "update"]),
        `${path}.method`,
      ),
      sid_matches_approved_constant: booleanValue(
        item.sid_matches_approved_constant,
        `${path}.sid_matches_approved_constant`,
      ),
      hosts_object_array_single: booleanOrNull(
        item.hosts_object_array_single,
        `${path}.hosts_object_array_single`,
      ),
      host_email_matches_approved_synthetic_test: booleanOrNull(
        item.host_email_matches_approved_synthetic_test,
        `${path}.host_email_matches_approved_synthetic_test`,
      ),
      forbidden_field_presence: {
        metadata: booleanOrNull(
          forbidden.metadata,
          `${path}.forbidden_field_presence.metadata`,
        ),
        link: booleanOrNull(forbidden.link, `${path}.forbidden_field_presence.link`),
        reschedule: booleanOrNull(
          forbidden.reschedule,
          `${path}.forbidden_field_presence.reschedule`,
        ),
        payment: booleanOrNull(
          forbidden.payment,
          `${path}.forbidden_field_presence.payment`,
        ),
        error: booleanOrNull(forbidden.error, `${path}.forbidden_field_presence.error`),
        root_event_fields: booleanOrNull(
          forbidden.root_event_fields,
          `${path}.forbidden_field_presence.root_event_fields`,
        ),
      },
      status_processed: booleanValue(
        item.status_processed,
        `${path}.status_processed`,
      ),
      signature_valid: booleanValue(item.signature_valid, `${path}.signature_valid`),
      no_duplicate: booleanValue(item.no_duplicate, `${path}.no_duplicate`),
    };
  });
  fixtureRows.sort((a, b) => a.rowId.localeCompare(b.rowId));

  const icloud = expectExactObject(root.iCloudProof, "$.iCloudProof", [
    "providerConnectionStateTimeline",
    "lifecycle",
    "busySlotCheck",
    "syncLagSeconds",
    "reconnectBehavior",
    "vendorEmailsDisabled",
    "unintendedSends",
  ]);
  if (!Array.isArray(icloud.providerConnectionStateTimeline)) {
    throw new ProofPackageProjectionError("Expected providerConnectionStateTimeline array");
  }
  const providerConnectionStateTimeline = icloud.providerConnectionStateTimeline.map(
    (rawEntry, index) => {
      const path = `$.iCloudProof.providerConnectionStateTimeline[${index}]`;
      const entry = expectExactObject(rawEntry, path, ["atUtc", "status"]);
      return {
        atUtc: optionalIsoString(entry.atUtc, `${path}.atUtc`) ?? "",
        status: redactUnsupportedString(entry.status, CONNECTION_STATES, `${path}.status`),
      };
    },
  );
  if (!Array.isArray(icloud.lifecycle)) {
    throw new ProofPackageProjectionError("Expected lifecycle array");
  }
  const lifecycle = icloud.lifecycle.map((rawEntry, index) => {
    const path = `$.iCloudProof.lifecycle[${index}]`;
    const entry = expectExactObject(rawEntry, path, [
      "bookingSid",
      "type",
      "status",
      "receivedAtUtc",
      "processedAtUtc",
    ]);
    return {
      bookingSid: optionalRedactedString(
        entry.bookingSid,
        new Set<string>(NEETOCAL_PROOF_APPROVED_SYNTHETIC_SIDS),
        `${path}.bookingSid`,
      ),
      type: redactUnsupportedString(entry.type, ROW_TYPES, `${path}.type`),
      status: redactUnsupportedString(entry.status, ROW_STATUSES, `${path}.status`),
      receivedAtUtc: optionalIsoString(entry.receivedAtUtc, `${path}.receivedAtUtc`),
      processedAtUtc: optionalIsoString(entry.processedAtUtc, `${path}.processedAtUtc`),
    };
  });
  const reconnectRaw = icloud.reconnectBehavior;
  if (
    reconnectRaw !== null &&
    (typeof reconnectRaw !== "string" || !RECONNECT_BEHAVIORS.has(reconnectRaw))
  ) {
    throw new ProofPackageProjectionError("Unexpected reconnectBehavior");
  }
  if (
    icloud.syncLagSeconds !== null &&
    (typeof icloud.syncLagSeconds !== "number" ||
      !Number.isFinite(icloud.syncLagSeconds) ||
      icloud.syncLagSeconds < 0)
  ) {
    throw new ProofPackageProjectionError("Unexpected syncLagSeconds");
  }
  if (
    icloud.unintendedSends !== null &&
    (typeof icloud.unintendedSends !== "number" ||
      !Number.isInteger(icloud.unintendedSends) ||
      icloud.unintendedSends < 0)
  ) {
    throw new ProofPackageProjectionError("Unexpected unintendedSends");
  }
  const iCloudProof = {
    providerConnectionStateTimeline,
    lifecycle,
    busySlotCheck: booleanOrNull(icloud.busySlotCheck, "$.iCloudProof.busySlotCheck"),
    syncLagSeconds: icloud.syncLagSeconds as number | null,
    reconnectBehavior: reconnectRaw as string | null,
    vendorEmailsDisabled: booleanOrNull(
      icloud.vendorEmailsDisabled,
      "$.iCloudProof.vendorEmailsDisabled",
    ),
    unintendedSends: icloud.unintendedSends as number | null,
  };

  const ciRaw = expectExactObject(root.ciDeployReview, "$.ciDeployReview", [
    "commitSha",
    "treeSha",
    "testsStatus",
    "reviewGate",
    "deployRun",
    "smoke",
    "independentReview",
  ]);
  const ciDeployReview = Object.fromEntries(
    Object.entries(ciRaw).map(([key, value]) => [
      key,
      stringOrNull(value, `$.ciDeployReview.${key}`),
    ]),
  );

  const invariantsRaw = expectExactObject(root.invariants, "$.invariants", [
    "counts",
    "syntheticSessions",
    "syntheticInstructor",
    "ksw3kqvAbsentAsHuckleberryBooking",
    "adminAuditCounts",
    "adminBaselineMutationCount",
  ]);
  const invCounts = expectExactObject(invariantsRaw.counts, "$.invariants.counts", [
    "sessionsTotal",
    "sessionsNonDeleted",
    "bookingsTotal",
    "instructorsTotal",
    "instructorsNonDeleted",
  ]);
  if (!Array.isArray(invariantsRaw.syntheticSessions)) {
    throw new ProofPackageProjectionError("Expected syntheticSessions array");
  }
  const syntheticSessions = invariantsRaw.syntheticSessions.map((rawSession, index) => {
    const path = `$.invariants.syntheticSessions[${index}]`;
    const session = expectExactObject(rawSession, path, [
      "id",
      "status",
      "scheduledAtUtc",
      "neetoBookingSid",
    ]);
    return {
      id: stringOrNull(session.id, `${path}.id`) ?? "",
      status: redactUnsupportedString(
        session.status,
        SESSION_STATUSES,
        `${path}.status`,
      ),
      scheduledAtUtc: optionalIsoString(session.scheduledAtUtc, `${path}.scheduledAtUtc`),
      neetoBookingSid: optionalRedactedString(
        session.neetoBookingSid,
        new Set<string>(NEETOCAL_PROOF_APPROVED_SYNTHETIC_SIDS),
        `${path}.neetoBookingSid`,
      ),
    };
  });
  syntheticSessions.sort((a, b) => a.id.localeCompare(b.id));
  let syntheticInstructor: Record<string, unknown> | null = null;
  if (invariantsRaw.syntheticInstructor !== null) {
    const instructor = expectExactObject(
      invariantsRaw.syntheticInstructor,
      "$.invariants.syntheticInstructor",
      ["id", "isActive", "isNew", "isListed", "deleted", "emailMatchesApprovedSyntheticTest"],
    );
    syntheticInstructor = {
      id: stringOrNull(instructor.id, "$.invariants.syntheticInstructor.id") ?? "",
      isActive: booleanOrNull(instructor.isActive, "$.invariants.syntheticInstructor.isActive"),
      isNew: booleanOrNull(instructor.isNew, "$.invariants.syntheticInstructor.isNew"),
      isListed: booleanOrNull(instructor.isListed, "$.invariants.syntheticInstructor.isListed"),
      deleted: booleanValue(instructor.deleted, "$.invariants.syntheticInstructor.deleted"),
      emailMatchesApprovedSyntheticTest: booleanValue(
        instructor.emailMatchesApprovedSyntheticTest,
        "$.invariants.syntheticInstructor.emailMatchesApprovedSyntheticTest",
      ),
    };
  }
  const auditRaw = expectExactObject(
    invariantsRaw.adminAuditCounts,
    "$.invariants.adminAuditCounts",
    ["neetocal_webhook_requeue", "neetocal_webhook_manual_map"],
  );
  const invariants = {
    counts: {
      sessionsTotal: nonNegativeInteger(
        invCounts.sessionsTotal,
        "$.invariants.counts.sessionsTotal",
      ),
      sessionsNonDeleted: nonNegativeInteger(
        invCounts.sessionsNonDeleted,
        "$.invariants.counts.sessionsNonDeleted",
      ),
      bookingsTotal: nonNegativeInteger(
        invCounts.bookingsTotal,
        "$.invariants.counts.bookingsTotal",
      ),
      instructorsTotal: nonNegativeInteger(
        invCounts.instructorsTotal,
        "$.invariants.counts.instructorsTotal",
      ),
      instructorsNonDeleted: nonNegativeInteger(
        invCounts.instructorsNonDeleted,
        "$.invariants.counts.instructorsNonDeleted",
      ),
    },
    syntheticSessions,
    syntheticInstructor,
    ksw3kqvAbsentAsHuckleberryBooking: booleanValue(
      invariantsRaw.ksw3kqvAbsentAsHuckleberryBooking,
      "$.invariants.ksw3kqvAbsentAsHuckleberryBooking",
    ),
    adminAuditCounts: {
      neetocal_webhook_requeue: nonNegativeInteger(
        auditRaw.neetocal_webhook_requeue,
        "$.invariants.adminAuditCounts.neetocal_webhook_requeue",
      ),
      neetocal_webhook_manual_map: nonNegativeInteger(
        auditRaw.neetocal_webhook_manual_map,
        "$.invariants.adminAuditCounts.neetocal_webhook_manual_map",
      ),
    },
    adminBaselineMutationCount: nonNegativeInteger(
      invariantsRaw.adminBaselineMutationCount,
      "$.invariants.adminBaselineMutationCount",
    ),
  };

  return {
    schemaVersion: NEETOCAL_PROOF_PACKAGE_SCHEMA_VERSION,
    baselineCutoffUtc: NEETOCAL_PROOF_BASELINE_CUTOFF_UTC,
    environment,
    ledger: {
      counts: safeCounts,
      baselineComparison,
      classificationCounts,
      rows,
    },
    fixtureBooleans: { rows: fixtureRows },
    iCloudProof,
    ciDeployReview,
    invariants,
  };
}

/** Deterministic compact JSON: lexicographically sorted keys, no whitespace, no trailing newline. */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ProofPackageProjectionError("Non-finite number cannot be canonicalized");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(value[key])}`)
      .join(",")}}`;
  }
  throw new ProofPackageProjectionError("Unsupported value in canonical JSON");
}

export function sha256HexUtf8(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export type BuildProofPackageOptions = {
  capturedAtUtc?: string;
  capturedBy?: string;
};

export type BuiltProofPackage = {
  response: {
    artifact: Record<string, unknown>;
    manifest: Record<string, unknown>;
    manifest_sha256: string;
  };
  canonicalJson: string;
  artifactSha256: string;
  artifactBytes: number;
  manifestSha256: string;
};

export function buildNeetoCalProofPackageResponse(
  projection: unknown,
  options: BuildProofPackageOptions = {},
): BuiltProofPackage {
  const artifact = sanitizeProjection(projection);
  const capturedAtUtc = options.capturedAtUtc ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(capturedAtUtc))) {
    throw new ProofPackageProjectionError("Invalid capturedAtUtc");
  }
  const capturedBy = options.capturedBy ?? "admin-route-read-only";
  if (!/^[a-z0-9-]+$/.test(capturedBy)) {
    throw new ProofPackageProjectionError("Invalid capturedBy");
  }

  const artifactCanonical = canonicalJsonStringify(artifact);
  const artifactBytes = new TextEncoder().encode(artifactCanonical).length;
  const artifactSha256 = sha256HexUtf8(artifactCanonical);

  const manifest: Record<string, unknown> = {
    artifact_index: [
      {
        path: NEETOCAL_PROOF_PACKAGE_PATH,
        bytes: artifactBytes,
        sha256: artifactSha256,
        kind: "application/json",
        captured_at_utc: capturedAtUtc,
        captured_by: capturedBy,
        redaction_reviewed: true,
      },
    ],
    generated_at_utc: capturedAtUtc,
    manifest_version: NEETOCAL_PROOF_PACKAGE_MANIFEST_VERSION,
    package_id: NEETOCAL_PROOF_PACKAGE_ID,
    route: NEETOCAL_PROOF_PACKAGE_ROUTE,
  };
  const manifestCanonical = canonicalJsonStringify(manifest);
  const manifestSha256 = sha256HexUtf8(manifestCanonical);
  const response = {
    artifact,
    manifest,
    manifest_sha256: manifestSha256,
  };
  const canonicalJson = canonicalJsonStringify(response);
  return {
    response,
    canonicalJson,
    artifactSha256,
    artifactBytes,
    manifestSha256,
  };
}
