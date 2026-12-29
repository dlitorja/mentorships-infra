import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError, UnauthorizedError } from "@/lib/errors";
import {
  NEETOCAL_PROOF_BASELINE_CUTOFF_UTC,
  NEETOCAL_PROOF_NAMES_ONLY_ENV,
} from "@/lib/neetocal/proofPackage";

const {
  requireRoleForApiMock,
  getConvexAuthTokenMock,
  getConvexClientMock,
} = vi.hoisted(() => ({
  requireRoleForApiMock: vi.fn(),
  getConvexAuthTokenMock: vi.fn(),
  getConvexClientMock: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireRoleForApi: requireRoleForApiMock,
  getConvexAuthToken: getConvexAuthTokenMock,
}));
vi.mock("@/lib/convex", () => ({
  getConvexClient: getConvexClientMock,
}));

import * as route from "./route";

function makeProjection(): Record<string, unknown> {
  return {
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
          rowId: "row_1",
          receivedAtUtc: "2026-12-27T10:00:00.000Z",
          processedAtUtc: "2026-12-27T10:00:00.100Z",
          mappedAtUtc: "2026-12-27T10:00:00.100Z",
          type: "create",
          status: "processed",
          signatureValid: true,
          bookingSid: "8wqtujz",
          quarantineReasonCode: null,
          errorCode: null,
          mappingSessionId: "q1745d8rc5b401wbp79jvag2k98mpcbq",
          mappingSource: "webhook_rule",
          classification: "new-create",
        },
      ],
    },
    fixtureBooleans: {
      rows: [
        {
          rowId: "row_1",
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
        },
      ],
    },
    iCloudProof: {
      providerConnectionStateTimeline: [],
      lifecycle: [],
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
      syntheticSessions: [],
      syntheticInstructor: null,
      ksw3kqvAbsentAsHuckleberryBooking: true,
      adminAuditCounts: {
        neetocal_webhook_requeue: 0,
        neetocal_webhook_manual_map: 0,
      },
      adminBaselineMutationCount: 0,
    },
  };
}

describe("GET /api/admin/neetocal/proof-package", () => {
  const query = vi.fn();
  const mutation = vi.fn();
  const setAuth = vi.fn();
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T00:00:00.000Z"));
    query.mockReset();
    mutation.mockReset();
    setAuth.mockReset();
    requireRoleForApiMock.mockReset();
    getConvexAuthTokenMock.mockReset();
    getConvexClientMock.mockReset();
    requireRoleForApiMock.mockResolvedValue({ id: "user_admin", role: "admin" });
    getConvexAuthTokenMock.mockResolvedValue("convex-token-fixture");
    getConvexClientMock.mockReturnValue({ query, mutation, setAuth });
    query.mockResolvedValue(makeProjection());
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    vi.useRealTimers();
  });

  it("is GET-only and returns canonical sanitized JSON with manifest hashes and no-store", async () => {
    const res = await route.GET();
    const raw = await res.text();
    const body = JSON.parse(raw);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(raw.endsWith("\n")).toBe(false);
    expect(raw).toBe(JSON.stringify(body));
    expect(body.artifact.schemaVersion).toBe(1);
    expect(body.artifact.ledger.counts).toMatchObject({
      total: 26,
      processed: 18,
      quarantined: 8,
    });
    expect(body.manifest.artifact_index[0]).toMatchObject({
      path: "inline://neetocal-proof-package.json",
      kind: "application/json",
      captured_at_utc: "2026-12-29T00:00:00.000Z",
      captured_by: "admin-route-read-only",
    });
    expect(body.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(requireRoleForApiMock).toHaveBeenCalledWith("admin");
    expect(getConvexAuthTokenMock).toHaveBeenCalledTimes(1);
    expect(setAuth).toHaveBeenCalledWith("convex-token-fixture");
    expect(query).toHaveBeenCalledTimes(1);
    expect(mutation).not.toHaveBeenCalled();
    expect((route as unknown as { POST?: unknown }).POST).toBeUndefined();
    expect((route as unknown as { PUT?: unknown }).PUT).toBeUndefined();
    expect(raw).not.toContain("rawPayload");
    expect(raw).not.toContain("bodyHash");
    expect(raw).not.toContain("@");
  });

  it("returns 401 when the Clerk admin gate is unauthenticated", async () => {
    requireRoleForApiMock.mockRejectedValue(new UnauthorizedError());
    const res = await route.GET();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expect(query).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "[neetocal-proof-package] request failed",
      { route: "/api/admin/neetocal/proof-package", status: 401, actorRole: "unauthenticated" }
    );
  });

  it("returns 403 for non-admin callers", async () => {
    requireRoleForApiMock.mockRejectedValue(new ForbiddenError("Admin role required"));
    const res = await route.GET();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Forbidden: Admin role required" });
    expect(query).not.toHaveBeenCalled();
  });

  it("returns 401 when no Convex auth token is minted", async () => {
    getConvexAuthTokenMock.mockResolvedValue(null);
    const res = await route.GET();
    expect(res.status).toBe(401);
    expect(query).not.toHaveBeenCalled();
  });

  it("fails closed on unknown/forbidden projection fields without leaking them", async () => {
    query.mockResolvedValue({
      ...makeProjection(),
      rawPayload: "never-return-this",
    });
    const res = await route.GET();
    const body = await res.json();
    expect(res.status).toBe(500);
    expect(body).toEqual({ error: "Proof package projection failed" });
    const logged = JSON.stringify(consoleErrorSpy.mock.calls);
    expect(logged).not.toContain("rawPayload");
    expect(logged).not.toContain("never-return-this");
    expect(logged).toContain("/api/admin/neetocal/proof-package");
  });

  it("returns generic 500 without leaking internal errors", async () => {
    query.mockRejectedValue(new Error("convex failure secret-like-detail"));
    const res = await route.GET();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
    const logged = JSON.stringify(consoleErrorSpy.mock.calls);
    expect(logged).not.toContain("secret-like-detail");
  });

  it("preserves Convex-approved synthetic mapping IDs through the serializer", async () => {
    const dynamicSessionId = "synthetic-session-dynamic";
    const projection = makeProjection();
    (projection.ledger as { rows: Array<Record<string, unknown>> }).rows[0].mappingSessionId =
      dynamicSessionId;
    (projection.invariants as { syntheticSessions: Array<Record<string, unknown>> }).syntheticSessions = [
      {
        id: dynamicSessionId,
        status: "scheduled",
        scheduledAtUtc: "2026-12-28T15:00:00.000Z",
        neetoBookingSid: "8wqtujz",
      },
    ];
    query.mockResolvedValue(projection);

    const res = await route.GET();
    const body = (await res.json()) as {
      artifact: {
        ledger: {
          rows: Array<{ rowId: string; mappingSessionId: string | null }>;
        };
      };
    };
    const row = body.artifact.ledger.rows.find(
      (entry) => entry.rowId === "row_1"
    );
    expect(row?.mappingSessionId).toBe(dynamicSessionId);
  });
});
