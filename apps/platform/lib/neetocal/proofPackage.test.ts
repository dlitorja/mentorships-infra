import { describe, expect, it } from "vitest";
import {
  NEETOCAL_PROOF_BASELINE_CUTOFF_UTC,
  NEETOCAL_PROOF_NAMES_ONLY_ENV,
  ProofPackageProjectionError,
  buildNeetoCalProofPackageResponse,
  canonicalJsonStringify,
  sha256HexUtf8,
} from "./proofPackage";

type ArtifactRow = {
  rowId: string;
  type: string;
  status: string;
  bookingSid: string | null;
  quarantineReasonCode: string | null;
  errorCode: string | null;
  mappingSessionId: string | null;
  mappingSource: string | null;
  classification: string;
};

type ArtifactView = { ledger: { rows: ArtifactRow[] } };

function artifactView(artifact: Record<string, unknown>): ArtifactView {
  return artifact as unknown as ArtifactView;
}

function makeProjection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = {
    schemaVersion: 1,
    baselineCutoffUtc: NEETOCAL_PROOF_BASELINE_CUTOFF_UTC,
    environment: {
      service: "platform",
      route: "/api/admin/neetocal/proof-package",
      namesOnlyEnv: [...NEETOCAL_PROOF_NAMES_ONLY_ENV],
      healthStatus: null,
      deploymentCommit: null,
      convexDeployment: null,
      convexDeploymentMismatch: null,
    },
    ledger: {
      counts: {
        total: 26,
        processed: 18,
        quarantined: 8,
        failed: 0,
        received: 0,
        invalidSignatures: 0,
        duplicateRows: 0,
        quarantineReasonBreakdown: {
          missing_correlation: 0,
          unknown_booking_sid: 8,
          ambiguous_correlation: 0,
          conflicting_booking_time: 0,
          unmapped_host: 0,
          unmapped_link: 0,
          unexpected_payment_event: 0,
          unrecognized_shape: 0,
          stale_or_out_of_order_event: 0,
          vendor_error: 0,
          internal_error: 0,
        },
      },
      baselineComparison: {
        expectedTotal: 21,
        expectedProcessed: 16,
        expectedQuarantined: 5,
        expectedFailed: 0,
        expectedReceived: 0,
        expectedInvalidSignatures: 0,
        observedTotal: 21,
        observedProcessed: 16,
        observedQuarantined: 5,
        observedFailed: 0,
        observedReceived: 0,
        observedInvalidSignatures: 0,
        countsMatchExpected: true,
      },
      classificationCounts: {
        "baseline-old": 21,
        "new-create": 1,
        "new-update": 1,
        "new-icloud": 3,
        unexplained: 0,
      },
      rows: [
        {
          rowId: "row_new_update",
          receivedAtUtc: "2026-12-27T10:00:02.000Z",
          processedAtUtc: "2026-12-27T10:00:02.100Z",
          mappedAtUtc: "2026-12-27T10:00:02.100Z",
          type: "update",
          status: "processed",
          signatureValid: true,
          bookingSid: "8wqtujz",
          quarantineReasonCode: null,
          errorCode: null,
          mappingSessionId: "q1745d8rc5b401wbp79jvag2k98mpcbq",
          mappingSource: "webhook_rule",
          classification: "new-update",
        },
        {
          rowId: "row_baseline",
          receivedAtUtc: "2026-12-24T04:50:09.639Z",
          processedAtUtc: "2026-12-24T04:50:09.760Z",
          mappedAtUtc: null,
          type: "create",
          status: "quarantined",
          signatureValid: true,
          bookingSid: "8wqtujz",
          quarantineReasonCode: "unknown_booking_sid",
          errorCode: "UNKNOWN_BOOKING_SID",
          mappingSessionId: null,
          mappingSource: null,
          classification: "baseline-old",
        },
      ],
    },
    fixtureBooleans: {
      rows: [
        {
          rowId: "row_new_update",
          method: "update",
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
        },
      ],
    },
    iCloudProof: {
      providerConnectionStateTimeline: [],
      lifecycle: [
        {
          bookingSid: "ksw3kqv",
          type: "create",
          status: "quarantined",
          receivedAtUtc: "2026-12-27T09:00:00.000Z",
          processedAtUtc: "2026-12-27T09:00:00.050Z",
        },
      ],
      busySlotCheck: null,
      syncLagSeconds: null,
      reconnectBehavior: null,
      vendorEmailsDisabled: null,
      unintendedSends: null,
    },
    ciDeployReview: {
      commitSha: null,
      treeSha: null,
      testsStatus: null,
      reviewGate: null,
      deployRun: null,
      smoke: null,
      independentReview: null,
    },
    invariants: {
      counts: {
        sessionsTotal: 1,
        sessionsNonDeleted: 1,
        bookingsTotal: 0,
        instructorsTotal: 18,
        instructorsNonDeleted: 18,
      },
      syntheticSessions: [
        {
          id: "q1745d8rc5b401wbp79jvag2k98mpcbq",
          status: "scheduled",
          scheduledAtUtc: "2026-12-28T15:00:00.000Z",
          neetoBookingSid: "8wqtujz",
        },
      ],
      syntheticInstructor: {
        id: "m9705kdqww0pekmmzaba671vg98mpkyj",
        isActive: false,
        isNew: false,
        isListed: false,
        deleted: false,
        emailMatchesApprovedSyntheticTest: true,
      },
      ksw3kqvAbsentAsHuckleberryBooking: true,
      adminAuditCounts: {
        neetocal_webhook_requeue: 0,
        neetocal_webhook_manual_map: 0,
      },
      adminBaselineMutationCount: 0,
    },
  };
  return { ...base, ...overrides };
}

describe("NeetoCal proof package serializer", () => {
  it("emits canonical compact sorted JSON without a trailing newline", () => {
    const canonical = canonicalJsonStringify({ b: 1, a: { d: true, c: null } });
    expect(canonical).toBe('{"a":{"c":null,"d":true},"b":1}');
    expect(canonical.endsWith("\n")).toBe(false);
    expect(canonicalJsonStringify({ a: { d: true, c: null }, b: 1 })).toBe(canonical);
  });

  it("builds deterministic artifact and manifest metadata with stable hashes", () => {
    const projection = makeProjection();
    const first = buildNeetoCalProofPackageResponse(projection, {
      capturedAtUtc: "2026-12-29T00:00:00.000Z",
      capturedBy: "admin-route-read-only",
    });
    const second = buildNeetoCalProofPackageResponse(projection, {
      capturedAtUtc: "2026-12-29T00:00:00.000Z",
      capturedBy: "admin-route-read-only",
    });

    expect(first.canonicalJson).toBe(second.canonicalJson);
    expect(first.canonicalJson.endsWith("\n")).toBe(false);
    expect(first.artifactSha256).toBe(
      sha256HexUtf8(canonicalJsonStringify(first.response.artifact))
    );
    expect(first.artifactBytes).toBe(
      new TextEncoder().encode(canonicalJsonStringify(first.response.artifact)).length
    );
    expect(first.manifestSha256).toBe(
      sha256HexUtf8(canonicalJsonStringify(first.response.manifest))
    );
    expect(first.response.manifest_sha256).toBe(first.manifestSha256);
    expect(first.response.manifest).toMatchObject({
      artifact_index: [
        {
          path: "inline://neetocal-proof-package.json",
          bytes: first.artifactBytes,
          sha256: first.artifactSha256,
          kind: "application/json",
          captured_at_utc: "2026-12-29T00:00:00.000Z",
          captured_by: "admin-route-read-only",
        },
      ],
      generated_at_utc: "2026-12-29T00:00:00.000Z",
      manifest_version: "1",
      package_id: "neetocal-proof-package",
      route: "/api/admin/neetocal/proof-package",
    });
  });

  it("rejects unknown keys at any depth and forbidden keys fail closed", () => {
    const projection = makeProjection();
    expect(() =>
      buildNeetoCalProofPackageResponse({
        ...projection,
        unexpectedTopLevel: true,
      })
    ).toThrow(ProofPackageProjectionError);
    expect(() =>
      buildNeetoCalProofPackageResponse({
        ...projection,
        ledger: {
          ...projection.ledger,
          rows: [{ ...projection.ledger.rows[0], extra: "nope" }],
        },
      })
    ).toThrow(/Unknown field rejected/);
    expect(() =>
      buildNeetoCalProofPackageResponse({
        ...projection,
        ledger: {
          ...projection.ledger,
          rows: [{ ...projection.ledger.rows[0], rawPayload: "secret" }],
        },
      })
    ).toThrow(/Forbidden field rejected/);
    expect(() =>
      buildNeetoCalProofPackageResponse({
        ...projection,
        invariants: {
          ...projection.invariants,
          syntheticInstructor: {
            ...projection.invariants.syntheticInstructor,
            email: "synthetic@example.test",
          },
        },
      })
    ).toThrow(/Forbidden field rejected/);
  });

  it("redacts unsupported enum/SID/mapping values", () => {
    const projection = makeProjection();
    const badRow = {
      ...projection.ledger.rows[0],
      type: "unexpected",
      status: "unexpected",
      bookingSid: "real-user-booking",
      quarantineReasonCode: "unknown_reason",
      errorCode: "LEAKED_ERROR",
      mappingSessionId: "real-session-id",
      mappingSource: "sneaky",
      classification: "other",
    };
    const built = buildNeetoCalProofPackageResponse(
      {
        ...projection,
        ledger: { ...projection.ledger, rows: [badRow] },
      },
      { capturedAtUtc: "2026-12-29T00:00:00.000Z" }
    );
    const row = artifactView(built.response.artifact).ledger.rows[0];
    expect(row.type).toBe("redacted");
    expect(row.status).toBe("redacted");
    expect(row.bookingSid).toBeNull();
    expect(row.quarantineReasonCode).toBeNull();
    expect(row.errorCode).toBeNull();
    expect(row.mappingSessionId).toBeNull();
    expect(row.mappingSource).toBeNull();
    expect(row.classification).toBe("redacted");
  });

  it("orders rows deterministically by receivedAt then rowId", () => {
    const projection = makeProjection();
    const built = buildNeetoCalProofPackageResponse(
      {
        ...projection,
        ledger: {
          ...projection.ledger,
          rows: [
            projection.ledger.rows[0],
            { ...projection.ledger.rows[1], rowId: "row_b" },
            { ...projection.ledger.rows[1], rowId: "row_a" },
          ],
        },
      },
      { capturedAtUtc: "2026-12-29T00:00:00.000Z" }
    );
    expect(
      artifactView(built.response.artifact).ledger.rows.map((row) => row.rowId)
    ).toEqual(["row_a", "row_b", "row_new_update"]);
  });

  it("keeps mappingSessionId for synthetic sessions approved in the same package", () => {
    const projection = makeProjection();
    const dynamicSessionId = "synthetic-session-dynamic";
    projection.ledger.rows[0].mappingSessionId = dynamicSessionId;
    projection.invariants.syntheticSessions[0].id = dynamicSessionId;

    const built = buildNeetoCalProofPackageResponse(projection, {
      capturedAtUtc: "2026-12-29T00:00:00.000Z",
    });
    expect(
      artifactView(built.response.artifact).ledger.rows.find(
        (row) => row.rowId === "row_new_update"
      )?.mappingSessionId
    ).toBe(dynamicSessionId);
  });

  it("never outputs denylist fields or synthetic host email", () => {
    const built = buildNeetoCalProofPackageResponse(makeProjection(), {
      capturedAtUtc: "2026-12-29T00:00:00.000Z",
    });
    const json = built.canonicalJson;
    expect(json).not.toContain("rawPayload");
    expect(json).not.toContain("bodyHash");
    expect(json).not.toContain("payloadFingerprint");
    expect(json).not.toContain("hosts\"");
    expect(json).not.toContain("synthetic.neetocal.instructor@example.test");
    expect(json).not.toContain("studentEmail");
  });
});
