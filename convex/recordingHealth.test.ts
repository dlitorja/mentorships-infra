/// <reference types="vite/client" />
import { afterEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";
import type { RecordingHealthCandidatePageResponse } from "./recordingHealth";
import type { Id } from "./_generated/dataModel";
import {
  RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG,
  RECORDING_HEALTH_DIGEST_ENABLED_FLAG,
  RECORDING_HEALTH_RETENTION_MS,
  RECORDING_HEALTH_SHADOW_MS,
  sanitizeRecordingHealthText,
} from "./lib/recordingHealthPolicy";

const modules = import.meta.glob("./**/*.ts");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;
const KNOWN_STEP74_KEY_HASH =
  "sha256:6b6d8c40f8549e042b876fed6235e3761b0da39e00fb057c21b87d84838ef02f";
const KNOWN_STEP74_SESSION_REF = "sha256:36d60f0db8bb502f";
const VALID_SANITIZED_REASON = "max volume -91 dB is at/below -60 dB (silent audio)";

const originalFetch = globalThis.fetch;
const originalEnv = {
  digest: process.env.RECORDING_HEALTH_DIGEST_ENABLED,
  hard: process.env.RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED,
  webhook: process.env.ALERT_WEBHOOK_URL,
  httpKey: process.env.CONVEX_HTTP_KEY,
};

function restoreEnvVar(
  name: string,
  value: string | undefined
): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function setDigestEnv(options: {
  digest?: string;
  hard?: string;
  webhook?: string;
  skipShadow?: string;
}): void {
  if (options.digest === undefined)
    delete process.env[RECORDING_HEALTH_DIGEST_ENABLED_FLAG];
  else process.env[RECORDING_HEALTH_DIGEST_ENABLED_FLAG] = options.digest;
  if (options.hard === undefined)
    delete process.env[
      RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG
    ];
  else
    process.env[RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG] =
      options.hard;
  if (options.webhook === undefined) delete process.env.ALERT_WEBHOOK_URL;
  else process.env.ALERT_WEBHOOK_URL = options.webhook;
  if (options.skipShadow === undefined)
    delete process.env.RECORDING_HEALTH_SKIP_SHADOW;
  else process.env.RECORDING_HEALTH_SKIP_SHADOW = options.skipShadow;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreEnvVar(
    RECORDING_HEALTH_DIGEST_ENABLED_FLAG,
    originalEnv.digest
  );
  restoreEnvVar(
    RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG,
    originalEnv.hard
  );
  restoreEnvVar("ALERT_WEBHOOK_URL", originalEnv.webhook);
  restoreEnvVar("CONVEX_HTTP_KEY", originalEnv.httpKey);
  delete process.env.RECORDING_HEALTH_SKIP_SHADOW;
  vi.restoreAllMocks();
});

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

type SessionSpec = {
  recordingUrl?: string;
  recordingTransferStatus?: "pending" | "uploading" | "ready" | "failed" | "purged";
  recordingExpiresAt?: number;
  omitExpiry?: boolean;
  recordingDurationSeconds?: number;
  recordingDailyCleanupStatus?: "pending" | "done" | "failed";
  recordingDailyCleanupUpdatedAt?: number;
  recordingTransferUpdatedAt?: number;
  hasRecordingArtifact?: boolean;
  deletedAt?: number;
};

let seedCounter = 0;

async function seedSessions(
  t: ReturnType<typeof convexTest>,
  specs: SessionSpec[]
): Promise<Id<"sessions">[]> {
  return await t.run(async (ctx) => {
    seedCounter += 1;
    const instructorId = await ctx.db.insert("instructors", {
      userId: `user_instructor_rh_${seedCounter}`,
      email: "instructor-rh@example.com",
      name: "Recording Health Instructor",
      slug: `recording-health-${seedCounter}`,
      isActive: true,
      oneOnOneInventory: 0,
      groupInventory: 0,
      maxActiveStudents: 10,
    });
    const ids: Id<"sessions">[] = [];
    for (let index = 0; index < specs.length; index += 1) {
      const spec = specs[index];
      const { omitExpiry, ...rest } = spec;
      const sessionId = await ctx.db.insert("sessions", {
        instructorId,
        studentId: `user_student_rh_${seedCounter}_${index}`,
        scheduledAt: NOW - 2 * HOUR,
        status: "completed",
        recordingConsent: true,
        recordingTransferStatus: rest.recordingTransferStatus ?? "ready",
        recordingUrl:
          rest.recordingUrl ??
          `recordings/recording-health-test-${seedCounter}-${index}/synthetic.mp4`,
        ...(omitExpiry
          ? {}
          : { recordingExpiresAt: rest.recordingExpiresAt ?? NOW + 20 * DAY }),
        recordingDurationSeconds:
          rest.recordingDurationSeconds ?? 60 + index,
        recordingDailyCleanupStatus:
          rest.recordingDailyCleanupStatus ?? "done",
        recordingDailyCleanupUpdatedAt:
          rest.recordingDailyCleanupUpdatedAt ?? NOW - 2 * HOUR,
        recordingTransferUpdatedAt:
          rest.recordingTransferUpdatedAt ?? NOW - 2 * HOUR,
        hasRecordingArtifact: rest.hasRecordingArtifact ?? true,
        ...(rest.deletedAt !== undefined ? { deletedAt: rest.deletedAt } : {}),
      });
      ids.push(sessionId);
    }
    return ids;
  });
}

async function seedStoredResult(
  t: ReturnType<typeof convexTest>,
  overrides: {
    sessionIdRef?: string;
    recordingKeyHash?: string;
    sweepPath?: "new" | "catchup";
    idempotencyKey?: string;
    status?: "pass" | "warn" | "fail";
    checks?: Array<{
      id: string;
      outcome: "pass" | "warn" | "fail";
      reason: string;
    }>;
    checkedAt?: number;
    recordedAt?: number;
    retainUntil?: number;
    infrastructureFailure?: boolean;
  } = {}
): Promise<Id<"recordingHealthResults">> {
  const recordingKeyHash =
    overrides.recordingKeyHash ?? `sha256:${"b".repeat(64)}`;
  const recordedAt = overrides.recordedAt ?? NOW - HOUR;
  return await t.run(async (ctx) => {
    return await ctx.db.insert("recordingHealthResults", {
      sessionIdRef: overrides.sessionIdRef ?? `sha256:${"c".repeat(16)}`,
      recordingKeyHash,
      sweepPath: overrides.sweepPath ?? "catchup",
      idempotencyKey:
        overrides.idempotencyKey ??
        `recording-health:2026-12-20:${recordingKeyHash}`,
      status: overrides.status ?? "pass",
      checks: overrides.checks ?? [
        { id: "recording_key", outcome: "pass", reason: "ok" },
      ],
      checkedAt: overrides.checkedAt ?? recordedAt,
      recordedAt,
      retainUntil: overrides.retainUntil ?? recordedAt + 180 * DAY,
      infrastructureFailure: overrides.infrastructureFailure ?? false,
    });
  });
}

async function seedRolloutState(
  t: ReturnType<typeof convexTest>,
  shadowStartedAt: number
): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("recordingHealthRolloutState", {
      key: "default",
      shadowStartedAt,
      createdAt: shadowStartedAt,
      updatedAt: shadowStartedAt,
    });
  });
}

function makeFetchMock(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe("recording-health candidate query (read-only, 30d backfill, no hide/notify)", () => {
  test("filters eligible 30d candidates, reports exclusion reasons, and returns no raw recording key", async () => {
    const t = convexTest(schema, modules);
    const ids = await seedSessions(t, [
      {
        recordingUrl: "recordings/eligible-recent/rec.mp4",
        recordingTransferUpdatedAt: NOW - 2 * HOUR,
        recordingDailyCleanupUpdatedAt: NOW - 2 * HOUR,
      },
      {
        recordingUrl: "recordings/eligible-boundary/rec.mp4",
        recordingTransferUpdatedAt: NOW - 30 * DAY + HOUR,
        recordingDailyCleanupUpdatedAt: NOW - 30 * DAY + HOUR,
      },
      {
        recordingUrl: "recordings/eligible-missing-expiry/rec.mp4",
        omitExpiry: true,
      },
      {
        recordingUrl: "recordings/outside-window/rec.mp4",
        recordingTransferUpdatedAt: NOW - 30 * DAY - HOUR,
        recordingDailyCleanupUpdatedAt: NOW - 30 * DAY - HOUR,
      },
      {
        recordingUrl: "recordings/expired-past/rec.mp4",
        recordingExpiresAt: NOW - 1,
      },
      {
        recordingUrl: "recordings/cleanup-pending/rec.mp4",
        recordingDailyCleanupStatus: "pending",
      },
      {
        recordingUrl: "recordings/duration-zero/rec.mp4",
        recordingDurationSeconds: 0,
      },
      {
        recordingUrl: "recordings/non-mp4/rec.mov",
      },
      {
        recordingUrl: "recordings/deleted/rec.mp4",
        deletedAt: NOW - 1,
      },
      {
        recordingUrl: "recordings/uploading/rec.mp4",
        recordingTransferStatus: "uploading",
      },
      {
        recordingUrl: "recordings/no-artifact/rec.mp4",
        hasRecordingArtifact: false,
      },
      {
        recordingUrl: "recordings/future-ready/rec.mp4",
        recordingTransferUpdatedAt: NOW + HOUR,
        recordingDailyCleanupUpdatedAt: NOW + HOUR,
      },
    ]);
    const result = (await t.query(
      internal.recordingHealth.listEligibleRecordingHealthCandidates,
      { now: NOW }
    )) as RecordingHealthCandidatePageResponse;

    expect(result.generatedAt).toBe(NOW);
    expect(result.backfillDays).toBe(30);
    expect(result.isDone).toBe(true);
    expect(result.continueCursor).toBeNull();
    expect(result.expiryHandling).toContain("recordingExpiresAt >= now");
    expect(result.candidates).toHaveLength(2);
    expect(result.excluded).toEqual({
      scannedRows: 10,
      deleted: 1,
      transferNotReady: 1,
      missingOrInvalidKey: 1,
      cleanupNotDone: 1,
      missingOrNonPositiveDuration: 1,
      missingArtifact: 1,
      outsideBackfillWindow: 2,
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("recordings/");
    expect(serialized).not.toContain("recordingUrl");
    const recent = result.candidates.find(
      (candidate) => candidate.sessionId === String(ids[0])
    );
    expect(recent).toBeDefined();
    const expectedKeyHash = `sha256:${await sha256Hex(
      "recordings/eligible-recent/rec.mp4"
    )}`;
    const expectedSessionRef = `sha256:${(
      await sha256Hex(String(ids[0]))
    ).slice(0, 16)}`;
    expect(recent?.recordingKeyHash).toBe(expectedKeyHash);
    expect(recent?.sessionIdRef).toBe(expectedSessionRef);
    // Expired-past and missing-expiry rows are excluded by the indexed
    // by_recordingExpiresAt range (reported honestly in expiryHandling).
    expect(result.candidates.some((c) => c.sessionId === String(ids[2]))).toBe(
      false
    );
    expect(result.candidates.some((c) => c.sessionId === String(ids[4]))).toBe(
      false
    );
  });

  test("session metadata lookup is read-only and internal-auth gated", async () => {
    const t = convexTest(schema, modules);
    const [sessionId] = await seedSessions(t, [
      { recordingUrl: "recordings/metadata-session/rec.mp4" },
    ]);
    process.env.CONVEX_HTTP_KEY = "test-http-key-rh";

    const unauth = await t.fetch("/recording-health/session-metadata", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    expect(unauth.status).toBe(401);

    const auth = await t.fetch("/recording-health/session-metadata", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-http-key-rh",
      },
      body: JSON.stringify({ sessionId }),
    });
    expect(auth.status).toBe(200);
    const body = (await auth.json()) as {
      recordingUrl: string;
      recordingTransferStatus: string;
      recordingDurationSeconds: number;
    };
    expect(body.recordingUrl).toBe("recordings/metadata-session/rec.mp4");
    expect(body.recordingTransferStatus).toBe("ready");
    expect(body.recordingDurationSeconds).toBe(60);

    const invalid = await t.fetch("/recording-health/session-metadata", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-http-key-rh",
      },
      body: JSON.stringify({ sessionId: "not-a-session-id" }),
    });
    expect(invalid.status).toBe(400);

    const session = await t.run(async (ctx) => ctx.db.get(sessionId));
    expect(session?.recordingUrl).toBe("recordings/metadata-session/rec.mp4");
  });

  test("day context returns 30-day previously checked history for backlog ordering", async () => {
    const t = convexTest(schema, modules);
    const hash = `sha256:${"9".repeat(64)}`;
    await seedStoredResult(t, {
      recordingKeyHash: hash,
      idempotencyKey: `recording-health:2026-12-20:${hash}`,
      recordedAt: NOW - HOUR,
    });
    const context = await t.query(
      internal.recordingHealth.getRecordingHealthDayContext,
      { now: NOW }
    );
    expect(context.previouslyCheckedKeyHashes).toContain(hash);
    expect(context.isDone).toBe(true);
    expect(context.continueCursor).toBeNull();
    expect(context.dailyCheckCount).toBe(1);
  });
});

describe("sanitized results storage, idempotency and 180-day retention purge", () => {
  test("insert sanitizes reasons, enforces sanitized fields/idempotency, and retains 180 days", async () => {
    const t = convexTest(schema, modules);
    const keyHash = `sha256:${await sha256Hex(
      "recordings/raw/session-key.mp4"
    )}`;
    const idempotencyKey = `recording-health:2026-12-20:${keyHash}`;
    const args = {
      sessionIdRef: `sha256:${"1".repeat(16)}`,
      recordingKeyHash: keyHash,
      sweepPath: "catchup" as const,
      idempotencyKey,
      status: "fail" as const,
      checks: [
        {
          id: "b2_object_exists",
          outcome: "fail" as const,
          reason:
            "B2 HEAD failed: https://signed.example/x?X-Amz-Signature=abc recordings/raw/session-key.mp4 user@example.com Bearer secret_synthetic",
        },
      ],
      checkedAt: NOW,
      infrastructureFailure: true,
      deploymentVersion: "synthetic-deployment",
    };
    const first = await t.mutation(
      internal.recordingHealth.insertRecordingHealthResult,
      args
    );
    expect(first.inserted).toBe(true);
    const row = await t.run(async (ctx) => ctx.db.get(first.id));
    expect(row).not.toBeNull();
    expect(row?.retainUntil).toBe(row!.recordedAt + RECORDING_HEALTH_RETENTION_MS);
    expect(row?.retainUntil - row!.recordedAt).toBe(180 * DAY);
    expect(row?.sessionIdRef).toBe(args.sessionIdRef);
    expect(row?.recordingKeyHash).toBe(keyHash);
    const serialized = JSON.stringify(row);
    for (const forbidden of [
      "https://signed.example",
      "recordings/raw/session-key.mp4",
      "user@example.com",
      "secret_synthetic",
      "Bearer secret_synthetic",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(row?.checks[0].reason).toContain("[url]");
    expect(row?.checks[0].reason).toContain("[recording-key]");
    expect(row?.checks[0].reason).toContain("[email]");
    expect(row?.checks[0].reason).toContain("[redacted]");
    expect(sanitizeRecordingHealthText("recordings/x/y.mp4")).toBe(
      "[recording-key]"
    );

    const duplicate = await t.mutation(
      internal.recordingHealth.insertRecordingHealthResult,
      args
    );
    expect(duplicate).toMatchObject({ inserted: false, id: first.id });
    const rows = await t.run(async (ctx) =>
      ctx.db.query("recordingHealthResults").collect()
    );
    expect(rows).toHaveLength(1);

    await expect(
      t.mutation(internal.recordingHealth.insertRecordingHealthResult, {
        ...args,
        idempotencyKey: "raw-recording-key-not-a-valid-key",
      })
    ).rejects.toThrow(/Invalid sanitized idempotency key/);
    await expect(
      t.mutation(internal.recordingHealth.insertRecordingHealthResult, {
        ...args,
        sessionIdRef: "not-a-hash",
      })
    ).rejects.toThrow(/Invalid sanitized session reference/);
    await expect(
      t.mutation(internal.recordingHealth.insertRecordingHealthResult, {
        ...args,
        recordingKeyHash: "not-a-hash",
      })
    ).rejects.toThrow(/Invalid sanitized recording key hash/);
    await expect(
      t.mutation(internal.recordingHealth.insertRecordingHealthResult, {
        ...args,
        status: "pass",
      })
    ).rejects.toThrow(/status does not match/);
    await expect(
      t.mutation(internal.recordingHealth.insertRecordingHealthResult, {
        ...args,
        recordingKeyHash: `sha256:${"d".repeat(64)}`,
      })
    ).rejects.toThrow(/collision/);
    await expect(
      t.mutation(internal.recordingHealth.insertRecordingHealthResult, {
        ...args,
        checks: Array.from({ length: 51 }, (_, index) => ({
          id: `check_${index}`,
          outcome: "pass" as const,
          reason: "ok",
        })),
        status: "pass",
      })
    ).rejects.toThrow(/Too many sanitized checks/);
  });

  test("purges rows whose retainUntil <= now and keeps fresher rows", async () => {
    const t = convexTest(schema, modules);
    const pastId = await seedStoredResult(t, {
      retainUntil: NOW - 1,
    });
    const boundaryId = await seedStoredResult(t, {
      retainUntil: NOW,
      idempotencyKey: `recording-health:2026-12-20:sha256:${"e".repeat(64)}`,
      recordingKeyHash: `sha256:${"e".repeat(64)}`,
    });
    const futureId = await seedStoredResult(t, {
      retainUntil: NOW + 1,
      idempotencyKey: `recording-health:2026-12-20:sha256:${"f".repeat(64)}`,
      recordingKeyHash: `sha256:${"f".repeat(64)}`,
    });
    const result = await t.mutation(
      internal.recordingHealth.purgeExpiredRecordingHealthResults,
      { now: NOW, batchSize: 10 }
    );
    expect(result.purged).toBe(2);
    expect(result.scheduledMore).toBe(false);
    const remaining = await t.run(async (ctx) =>
      ctx.db.query("recordingHealthResults").collect()
    );
    expect(remaining.map((row) => row._id)).toEqual([futureId]);
    const oldRows = await t.run(async (ctx) =>
      Promise.all([ctx.db.get(pastId), ctx.db.get(boundaryId)])
    );
    expect(oldRows).toEqual([null, null]);
    expect(remaining[0].retainUntil).toBe(NOW + 1);
  });

  test("rollout state is created once and never backdated", async () => {
    const t = convexTest(schema, modules);
    const first = await t.mutation(
      internal.recordingHealth.ensureRecordingHealthRolloutState,
      { now: NOW }
    );
    expect(first).toEqual({ created: true, shadowStartedAt: NOW });
    const second = await t.mutation(
      internal.recordingHealth.ensureRecordingHealthRolloutState,
      { now: NOW - 10 * DAY }
    );
    expect(second).toEqual({ created: false, shadowStartedAt: NOW });
    const state = await t.query(
      internal.recordingHealth.getRecordingHealthRolloutState,
      {}
    );
    expect(state?.shadowStartedAt).toBe(NOW);
  });
});

describe("HTTP auth boundaries for recording-health scheduling routes", () => {
  test("all new routes require CONVEX_HTTP_KEY and return sanitized/expected shapes", async () => {
    const t = convexTest(schema, modules);
    process.env.CONVEX_HTTP_KEY = "test-http-key-rh";
    setDigestEnv({});
    const fetchMock = makeFetchMock();
    await seedSessions(t, [
      { recordingUrl: "recordings/http-route/rec.mp4" },
    ]);
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer test-http-key-rh",
    };

    expect(
      (
        await t.fetch(`/recording-health/candidates?now=${NOW}`, {
          method: "GET",
        })
      ).status
    ).toBe(401);
    const candidatesResponse = await t.fetch(
      `/recording-health/candidates?now=${NOW}`,
      { method: "GET", headers: authHeaders }
    );
    expect(candidatesResponse.status).toBe(200);
    const candidatesText = await candidatesResponse.text();
    expect(candidatesText).not.toContain("recordings/");
    expect(JSON.parse(candidatesText).candidates).toHaveLength(1);

    expect(
      (
        await t.fetch(`/recording-health/day-context?now=${NOW}`, {
          method: "GET",
        })
      ).status
    ).toBe(401);
    const dayContextResponse = await t.fetch(
      `/recording-health/day-context?now=${NOW}`,
      { method: "GET", headers: authHeaders }
    );
    expect(dayContextResponse.status).toBe(200);
    expect(await dayContextResponse.json()).toMatchObject({
      dailyCheckCount: 0,
      checkedIdempotencyKeys: [],
    });

    const resultPayload = {
      sessionIdRef: `sha256:${"2".repeat(16)}`,
      recordingKeyHash: `sha256:${"3".repeat(64)}`,
      sweepPath: "new",
      idempotencyKey: `recording-health:2026-12-20:sha256:${"3".repeat(64)}`,
      status: "fail",
      checks: [
        {
          id: "audio_silence",
          outcome: "fail",
          reason:
            "silent audio in recordings/http/raw.mp4 at https://signed.example/x",
        },
      ],
      checkedAt: NOW,
      infrastructureFailure: false,
    };
    expect(
      (
        await t.fetch("/recording-health/results", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(resultPayload),
        })
      ).status
    ).toBe(401);
    const insertResponse = await t.fetch("/recording-health/results", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(resultPayload),
    });
    expect(insertResponse.status).toBe(200);
    expect(await insertResponse.json()).toMatchObject({ inserted: true });
    const stored = await t.run(async (ctx) =>
      ctx.db.query("recordingHealthResults").collect()
    );
    expect(JSON.stringify(stored)).not.toContain("recordings/http/raw.mp4");
    expect(stored[0].checks[0].reason).not.toContain("https://");

    expect(
      (
        await t.fetch("/recording-health/results", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ bad: true }),
        })
      ).status
    ).toBe(400);
    expect(
      (
        await t.fetch("/recording-health/results", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            ...resultPayload,
            idempotencyKey: `recording-health:2026-12-20:sha256:${"4".repeat(64)}`,
            recordingKeyHash: `sha256:${"4".repeat(64)}`,
            status: "pass",
          }),
        })
      ).status
    ).toBe(400);

    expect(
      (
        await t.fetch("/recording-health/digest/run", {
          method: "POST",
          body: JSON.stringify({}),
        })
      ).status
    ).toBe(401);
    const digestResponse = await t.fetch(
      "/recording-health/digest/run",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ now: 1 }), // body/now override ignored
      }
    );
    expect(digestResponse.status).toBe(200);
    const digestBody = (await digestResponse.json()) as {
      skipped: boolean;
      reason?: string;
    };
    expect(digestBody).toMatchObject({ skipped: true, reason: "disabled" });
    expect(fetchMock).not.toHaveBeenCalled();
    // The route body cannot create/backdate shadow state.
    const state = await t.query(
      internal.recordingHealth.getRecordingHealthRolloutState,
      {}
    );
    expect(state).toBeNull();
  });
});

describe("ops-only digest + 7-day digest-only shadow + Discord hard-failure gating", () => {
  test("default-off flags do nothing and create no state/network/ops alerts", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({});
    const fetchMock = makeFetchMock();
    await seedStoredResult(t, {
      status: "warn",
      checks: [
        { id: "video_black", outcome: "warn", reason: "black frames 50%" },
      ],
    });
    const summary = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: NOW }
    )) as {
      skipped: boolean;
      reason?: string;
      digestEnabled: boolean;
    };
    expect(summary).toMatchObject({
      skipped: true,
      reason: "disabled",
      digestEnabled: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await t.query(internal.recordingHealth.getRecordingHealthRolloutState, {})
    ).toBeNull();
    expect(
      await t.run(async (ctx) => ctx.db.query("opsAlerts").collect())
    ).toHaveLength(0);
  });

  test("during 7d digest-only shadow warnings+hard failures are in digest only; hard failures are held", async () => {
    const t = convexTest(schema, modules);
    const realNow = Date.now();
    setDigestEnv({
      digest: "true",
      hard: "true",
      webhook: "https://discord.example/webhook",
    });
    const fetchMock = makeFetchMock();
    await seedStoredResult(t, {
      sessionIdRef: KNOWN_STEP74_SESSION_REF,
      recordingKeyHash: KNOWN_STEP74_KEY_HASH,
      status: "fail",
      checks: [
        {
          id: "audio_silence",
          outcome: "fail",
          reason: VALID_SANITIZED_REASON,
        },
      ],
      recordedAt: realNow - HOUR,
    });
    await seedStoredResult(t, {
      sessionIdRef: `sha256:${"4".repeat(16)}`,
      recordingKeyHash: `sha256:${"5".repeat(64)}`,
      idempotencyKey: `recording-health:2026-12-20:sha256:${"5".repeat(64)}`,
      status: "warn",
      checks: [
        {
          id: "video_frozen",
          outcome: "warn",
          reason: "static/frozen frames 50%",
        },
      ],
      recordedAt: realNow - 2 * HOUR,
    });

    const summary = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: realNow }
    )) as {
      shadowStartedAt: number;
      shadowComplete: boolean;
      digest: { delivered: boolean; attempted: boolean };
      hardFailures: {
        eligible: number;
        heldDuringShadow: number;
        attempted: number;
      };
    };
    expect(summary.shadowStartedAt).toBe(realNow);
    expect(summary.shadowComplete).toBe(false);
    expect(summary.digest).toMatchObject({
      attempted: true,
      delivered: true,
    });
    expect(summary.hardFailures).toMatchObject({
      eligible: 1,
      heldDuringShadow: 1,
      attempted: 0,
    });
    // Only the digest fetch happened — no hard-failure Discord message.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://discord.example/webhook"
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.content).toContain("RECORDING HEALTH DIGEST");
    expect(body.content).toContain("ops-only");
    expect(body.content).toContain(KNOWN_STEP74_KEY_HASH);
    expect(body.content).toContain("audio_silence");
    expect(body.content).toContain("held from Discord during shadow");
    expect(body.content).toContain("[digest-only]");
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content).not.toContain("<@");
    expect(body.content).not.toContain("@everyone");

    const alertRows = await t.run(async (ctx) =>
      ctx.db.query("opsAlerts").collect()
    );
    expect(alertRows.map((row) => row.event)).toEqual([
      "recording_health.digest",
    ]);
    expect(alertRows[0].delivered).toBe(true);
    const serialized = JSON.stringify(alertRows);
    expect(serialized).not.toContain("recordings/");
    expect(serialized).not.toContain("https://signed.example");
    expect(serialized).not.toContain("@example.com");
  });

  test("7-day shadow age gate cannot be bypassed by env/query args and flips only at 7 full days", async () => {
    const t = convexTest(schema, modules);
    const realNow = Date.now();
    setDigestEnv({
      digest: "true",
      hard: "true",
      webhook: "https://discord.example/webhook",
      skipShadow: "true",
    });
    const fetchMock = makeFetchMock();
    await seedRolloutState(t, realNow - RECORDING_HEALTH_SHADOW_MS + 60_000);
    await seedStoredResult(t, {
      sessionIdRef: KNOWN_STEP74_SESSION_REF,
      recordingKeyHash: KNOWN_STEP74_KEY_HASH,
      status: "fail",
      checks: [
        {
          id: "audio_silence",
          outcome: "fail",
          reason: VALID_SANITIZED_REASON,
        },
      ],
      recordedAt: realNow - HOUR,
    });

    // One minute short of 7 full days: digest-only, hard failure held.
    const shortSummary = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: realNow }
    )) as {
      shadowComplete: boolean;
      hardFailures: {
        heldDuringShadow: number;
        attempted: number;
        sent: number;
      };
      hardFailureGate: { allowed: boolean; reason: string };
    };
    expect(shortSummary.shadowComplete).toBe(false);
    expect(shortSummary.hardFailureGate).toMatchObject({
      allowed: false,
      reason: "shadow_incomplete",
    });
    expect(shortSummary.hardFailures).toMatchObject({
      heldDuringShadow: 1,
      attempted: 0,
      sent: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    let hardAlertRows = await t.run(async (ctx) =>
      (await ctx.db.query("opsAlerts").collect()).filter(
        (row) => row.event === "recording_health.hard_failure"
      )
    );
    expect(hardAlertRows).toHaveLength(0);

    // Flip the persisted state to exactly 7 full days old; digest dedupes for
    // the day but the hard-failure Discord delivery becomes eligible.
    await t.run(async (ctx) => {
      const state = await ctx.db
        .query("recordingHealthRolloutState")
        .withIndex("by_key", (q) => q.eq("key", "default"))
        .first();
      if (!state) throw new Error("rollout state missing");
      await ctx.db.patch(state._id, {
        shadowStartedAt: realNow - RECORDING_HEALTH_SHADOW_MS,
      });
    });

    const completeSummary = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: realNow }
    )) as {
      shadowComplete: boolean;
      hardFailureGate: { allowed: boolean; reason: string };
      digest: { deduped: boolean; attempted: boolean };
      hardFailures: { attempted: number; sent: number };
    };
    expect(completeSummary.shadowComplete).toBe(true);
    expect(completeSummary.hardFailureGate).toMatchObject({
      allowed: true,
      reason: "allowed",
    });
    expect(completeSummary.digest).toMatchObject({
      deduped: true,
      attempted: false,
    });
    expect(completeSummary.hardFailures).toMatchObject({
      attempted: 1,
      sent: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    hardAlertRows = await t.run(async (ctx) =>
      (await ctx.db.query("opsAlerts").collect()).filter(
        (row) => row.event === "recording_health.hard_failure"
      )
    );
    expect(hardAlertRows).toHaveLength(1);
    expect(hardAlertRows[0].delivered).toBe(true);
    expect(hardAlertRows[0].message).toContain(KNOWN_STEP74_KEY_HASH);
    const hardBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(hardBody.content).toContain("RECORDING HEALTH HARD FAILURE");
    expect(hardBody.content).toContain(KNOWN_STEP74_KEY_HASH);
    expect(hardBody.content).toContain("audio_silence");
    expect(hardBody.content).toContain(VALID_SANITIZED_REASON);
    expect(hardBody.allowed_mentions).toEqual({ parse: [] });
  });

  test("disabling digest blocks hard failures even after 7d + hard flag exact true", async () => {
    const t = convexTest(schema, modules);
    const realNow = Date.now();
    setDigestEnv({
      hard: "true",
      webhook: "https://discord.example/webhook",
    });
    const fetchMock = makeFetchMock();
    await seedRolloutState(t, realNow - 8 * DAY);
    await seedStoredResult(t, {
      sessionIdRef: KNOWN_STEP74_SESSION_REF,
      recordingKeyHash: KNOWN_STEP74_KEY_HASH,
      status: "fail",
      checks: [
        {
          id: "audio_silence",
          outcome: "fail",
          reason: VALID_SANITIZED_REASON,
        },
      ],
      recordedAt: realNow - HOUR,
    });
    const summary = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: realNow }
    )) as {
      digestEnabled: boolean;
      hardFailureGate: { allowed: boolean; reason: string };
      hardFailures: { disabled: number; attempted: number };
    };
    expect(summary.digestEnabled).toBe(false);
    expect(summary.hardFailureGate).toMatchObject({
      allowed: false,
      reason: "digest_disabled",
    });
    expect(summary.hardFailures).toMatchObject({
      disabled: 1,
      attempted: 0,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    const alertRows = await t.run(async (ctx) =>
      ctx.db.query("opsAlerts").collect()
    );
    expect(alertRows).toHaveLength(0);
  });

  test("warnings are digest-only and never paged even after shadow", async () => {
    const t = convexTest(schema, modules);
    const realNow = Date.now();
    setDigestEnv({
      digest: "true",
      hard: "true",
      webhook: "https://discord.example/webhook",
    });
    const fetchMock = makeFetchMock();
    await seedRolloutState(t, realNow - 8 * DAY);
    await seedStoredResult(t, {
      sessionIdRef: `sha256:${"6".repeat(16)}`,
      recordingKeyHash: `sha256:${"7".repeat(64)}`,
      status: "warn",
      checks: [
        {
          id: "video_black",
          outcome: "warn",
          reason: "black frames 50%; camera-off valid",
        },
      ],
      recordedAt: realNow - HOUR,
    });
    const summary = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: realNow }
    )) as {
      shadowComplete: boolean;
      hardFailures: { eligible: number; attempted: number; sent: number };
      digest: { delivered: boolean };
    };
    expect(summary.shadowComplete).toBe(true);
    expect(summary.digest.delivered).toBe(true);
    expect(summary.hardFailures).toMatchObject({
      eligible: 0,
      attempted: 0,
      sent: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.content).toContain("Warnings (digest-only)");
    expect(body.content).toContain("[digest-only]");
    expect(body.content).not.toContain("RECORDING HEALTH HARD FAILURE");
    const hardRows = await t.run(async (ctx) =>
      (await ctx.db.query("opsAlerts").collect()).filter(
        (row) => row.event === "recording_health.hard_failure"
      )
    );
    expect(hardRows).toHaveLength(0);
  });

  test("known Step74 failure sends only sanitized Discord hard-failure after 7d; no Resend/no session writes", async () => {
    const t = convexTest(schema, modules);
    const realNow = Date.now();
    setDigestEnv({
      digest: "true",
      hard: "true",
      webhook: "https://discord.example/webhook",
    });
    const fetchMock = makeFetchMock();
    await seedRolloutState(t, realNow - 8 * DAY);
    const [sessionId] = await seedSessions(t, [
      { recordingUrl: "recordings/known-step74/synthetic.mp4" },
    ]);
    const beforeSession = await t.run(async (ctx) => ctx.db.get(sessionId));
    await seedStoredResult(t, {
      sessionIdRef: KNOWN_STEP74_SESSION_REF,
      recordingKeyHash: KNOWN_STEP74_KEY_HASH,
      status: "fail",
      checks: [
        {
          id: "audio_silence",
          outcome: "fail",
          reason: VALID_SANITIZED_REASON,
        },
      ],
      recordedAt: realNow - HOUR,
    });

    const summary = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: realNow }
    )) as {
      digest: { delivered: boolean };
      hardFailures: { sent: number; attempted: number; failed: number };
    };
    expect(summary.digest.delivered).toBe(true);
    expect(summary.hardFailures).toMatchObject({
      attempted: 1,
      sent: 1,
      failed: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).toBe("https://discord.example/webhook");
      expect(String(call[0])).not.toContain("api.resend.com");
    }
    const digestBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const hardBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    for (const body of [digestBody, hardBody]) {
      expect(body.content).toContain(KNOWN_STEP74_KEY_HASH);
      expect(body.content).toContain("audio_silence");
      expect(body.allowed_mentions).toEqual({ parse: [] });
      expect(body.content).not.toContain("recordings/");
      expect(body.content).not.toContain("https://signed.example");
      expect(body.content).not.toContain("@example.com");
    }
    const alertRows = await t.run(async (ctx) =>
      ctx.db.query("opsAlerts").collect()
    );
    expect(alertRows.map((row) => row.event).sort()).toEqual([
      "recording_health.digest",
      "recording_health.hard_failure",
    ]);
    expect(
      alertRows.find((row) => row.event === "recording_health.hard_failure")
        ?.delivered
    ).toBe(true);
    const afterSession = await t.run(async (ctx) => ctx.db.get(sessionId));
    expect(afterSession).toEqual(beforeSession);
  });

  test("enforces <=10 hard-failure alerts/hour and skips excess as capped", async () => {
    const t = convexTest(schema, modules);
    const realNow = Date.now();
    setDigestEnv({
      digest: "true",
      hard: "true",
      webhook: "https://discord.example/webhook",
    });
    const fetchMock = makeFetchMock();
    await seedRolloutState(t, realNow - 8 * DAY);
    for (let index = 0; index < 12; index += 1) {
      const hash = `sha256:${index.toString(16).padStart(64, "0")}`;
      await seedStoredResult(t, {
        sessionIdRef: `sha256:${index.toString(16).padStart(16, "0")}`,
        recordingKeyHash: hash,
        idempotencyKey: `recording-health:2026-12-20:${hash}`,
        status: "fail",
        checks: [
          {
            id: "audio_silence",
            outcome: "fail",
            reason: VALID_SANITIZED_REASON,
          },
        ],
        recordedAt: realNow - HOUR,
      });
    }
    const summary = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: realNow }
    )) as {
      hardFailures: {
        eligible: number;
        attempted: number;
        sent: number;
        capped: number;
      };
    };
    expect(summary.hardFailures).toMatchObject({
      eligible: 12,
      attempted: 10,
      sent: 10,
      capped: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(11);
    const hardRows = await t.run(async (ctx) =>
      (await ctx.db.query("opsAlerts").collect()).filter(
        (row) => row.event === "recording_health.hard_failure"
      )
    );
    expect(hardRows).toHaveLength(10);
  });

  test("enforces <=30 hard-failure alerts/day even when hour window is clear", async () => {
    const t = convexTest(schema, modules);
    const fixedNow = Date.UTC(2026, 11, 20, 12, 0, 0);
    setDigestEnv({
      digest: "true",
      hard: "true",
      webhook: "https://discord.example/webhook",
    });
    const fetchMock = makeFetchMock();
    await seedRolloutState(t, fixedNow - 8 * DAY);
    await t.run(async (ctx) => {
      for (let index = 0; index < 30; index += 1) {
        await ctx.db.insert("opsAlerts", {
          severity: "critical",
          event: "recording_health.hard_failure",
          dedupeKey: `recording-health:hard-failure:seed:${index}`,
          message: "seeded prior hard failure",
          delivered: true,
          createdAt: fixedNow - 10 * HOUR,
        });
      }
    });
    await seedStoredResult(t, {
      sessionIdRef: KNOWN_STEP74_SESSION_REF,
      recordingKeyHash: KNOWN_STEP74_KEY_HASH,
      status: "fail",
      checks: [
        {
          id: "audio_silence",
          outcome: "fail",
          reason: VALID_SANITIZED_REASON,
        },
      ],
      recordedAt: fixedNow - HOUR,
    });
    const summary = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: fixedNow }
    )) as {
      hardFailures: { eligible: number; attempted: number; capped: number };
    };
    expect(summary.hardFailures).toMatchObject({
      eligible: 1,
      attempted: 0,
      capped: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const hardRows = await t.run(async (ctx) =>
      (await ctx.db.query("opsAlerts").collect()).filter(
        (row) => row.event === "recording_health.hard_failure"
      )
    );
    expect(hardRows).toHaveLength(30);
  });

  test("retries of failed hard-failure alerts consume current hour slots and cap excess", async () => {
    const t = convexTest(schema, modules);
    const fixedNow = Date.UTC(2026, 11, 20, 12, 0, 0);
    await t.run(async (ctx) => {
      for (let index = 0; index < 9; index += 1) {
        await ctx.db.insert("opsAlerts", {
          severity: "critical",
          event: "recording_health.hard_failure",
          dedupeKey: `recent:${index}`,
          message: "recent hard failure",
          delivered: true,
          createdAt: fixedNow - 10 * 60 * 1000,
        });
      }
      for (const dedupeKey of ["old-a", "old-b"]) {
        await ctx.db.insert("opsAlerts", {
          severity: "critical",
          event: "recording_health.hard_failure",
          dedupeKey,
          message: "old failed hard failure",
          delivered: false,
          createdAt: fixedNow - 2 * HOUR,
        });
      }
    });
    const first = await t.mutation(
      internal.recordingHealthDigest.reserveRecordingHealthHardFailureAlert,
      {
        now: fixedNow,
        dedupeKey: "old-a",
        message: "retry old-a",
        dedupeWindowMs: DAY,
      }
    );
    expect(first).toMatchObject({
      recorded: true,
      capped: false,
      slotAdded: true,
      alertId: expect.any(String),
    });
    const second = await t.mutation(
      internal.recordingHealthDigest.reserveRecordingHealthHardFailureAlert,
      {
        now: fixedNow,
        dedupeKey: "old-b",
        message: "retry old-b",
        dedupeWindowMs: DAY,
      }
    );
    expect(second).toMatchObject({
      recorded: false,
      capped: true,
      slotAdded: false,
    });
    const hardRows = await t.run(async (ctx) =>
      (await ctx.db.query("opsAlerts").collect()).filter(
        (row) => row.event === "recording_health.hard_failure"
      )
    );
    expect(hardRows).toHaveLength(12);
    const oldA = hardRows.find(
      (row) => row.dedupeKey === "old-a" && row.createdAt < fixedNow
    );
    expect(oldA?.resolvedAt).toBe(fixedNow);
    const retryA = hardRows.find(
      (row) => row.dedupeKey === "old-a" && row.createdAt === fixedNow
    );
    expect(retryA?.deliveryClaimedAt).toBe(fixedNow);
    expect(retryA?.delivered).toBe(false);
  });

  test("hard-failure alert slots are reserved atomically across overlapping callers", async () => {
    const t = convexTest(schema, modules);
    const fixedNow = Date.UTC(2026, 11, 20, 12, 0, 0);
    await t.run(async (ctx) => {
      for (let index = 0; index < 9; index += 1) {
        await ctx.db.insert("opsAlerts", {
          severity: "critical",
          event: "recording_health.hard_failure",
          dedupeKey: `seed-hard:${index}`,
          message: "seeded hard failure",
          delivered: true,
          createdAt: fixedNow - 30 * 60 * 1000,
        });
      }
      // Unrelated ops alerts are recent and numerous; the compound
      // event+createdAt index must ignore them for recording-health caps.
      for (let index = 0; index < 25; index += 1) {
        await ctx.db.insert("opsAlerts", {
          severity: "warning",
          event: `unrelated.event.${index}`,
          dedupeKey: `unrelated:${index}`,
          message: "unrelated alert",
          delivered: true,
          createdAt: fixedNow - 10 * 60 * 1000,
        });
      }
    });
    const results = await Promise.all([
      t.mutation(
        internal.recordingHealthDigest.reserveRecordingHealthHardFailureAlert,
        {
          now: fixedNow,
          dedupeKey: "overlap-a",
          message: "failure a",
          dedupeWindowMs: DAY,
        }
      ),
      t.mutation(
        internal.recordingHealthDigest.reserveRecordingHealthHardFailureAlert,
        {
          now: fixedNow,
          dedupeKey: "overlap-b",
          message: "failure b",
          dedupeWindowMs: DAY,
        }
      ),
    ]);
    expect(results.filter((result) => result.recorded && result.slotAdded)).toHaveLength(1);
    expect(results.filter((result) => result.capped)).toHaveLength(1);
    const hardRows = await t.run(async (ctx) =>
      (await ctx.db.query("opsAlerts").collect()).filter(
        (row) => row.event === "recording_health.hard_failure"
      )
    );
    expect(hardRows).toHaveLength(10);
  });

  test("cooldown/dedupe suppresses replay for the same failure within 24h", async () => {
    const t = convexTest(schema, modules);
    const realNow = Date.now();
    setDigestEnv({
      digest: "true",
      hard: "true",
      webhook: "https://discord.example/webhook",
    });
    const fetchMock = makeFetchMock();
    await seedRolloutState(t, realNow - 8 * DAY);
    await seedStoredResult(t, {
      sessionIdRef: KNOWN_STEP74_SESSION_REF,
      recordingKeyHash: KNOWN_STEP74_KEY_HASH,
      status: "fail",
      checks: [
        {
          id: "audio_silence",
          outcome: "fail",
          reason: VALID_SANITIZED_REASON,
        },
      ],
      recordedAt: realNow - HOUR,
    });
    await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: realNow }
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const replay = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: realNow + 60_000 }
    )) as {
      hardFailures: { attempted: number; sent: number; deduped: number };
    };
    expect(replay.hardFailures).toMatchObject({
      attempted: 0,
      sent: 0,
      deduped: 1,
    });
    const hardRows = await t.run(async (ctx) =>
      (await ctx.db.query("opsAlerts").collect()).filter(
        (row) => row.event === "recording_health.hard_failure"
      )
    );
    expect(hardRows).toHaveLength(1);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(3);
  });

  test("missing ALERT_WEBHOOK_URL records undelivered digest and makes no fetch", async () => {
    const t = convexTest(schema, modules);
    const realNow = Date.now();
    setDigestEnv({ digest: "true", hard: "true" });
    const fetchMock = makeFetchMock();
    await seedRolloutState(t, realNow - 8 * DAY);
    await seedStoredResult(t, {
      sessionIdRef: KNOWN_STEP74_SESSION_REF,
      recordingKeyHash: KNOWN_STEP74_KEY_HASH,
      status: "fail",
      checks: [
        {
          id: "audio_silence",
          outcome: "fail",
          reason: VALID_SANITIZED_REASON,
        },
      ],
      recordedAt: realNow - HOUR,
    });
    const summary = (await t.action(
      internal.recordingHealthDigest.runRecordingHealthDigest,
      { now: realNow }
    )) as {
      digest: { skippedReason?: string; deliveryError?: string };
      hardFailures: { noWebhook: number; attempted: number };
    };
    expect(summary.digest.skippedReason).toBe("webhook_not_configured");
    expect(summary.digest.deliveryError).toBe(
      "ALERT_WEBHOOK_URL not configured"
    );
    expect(summary.hardFailures).toMatchObject({
      noWebhook: 1,
      attempted: 0,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    const rows = await t.run(async (ctx) =>
      ctx.db.query("opsAlerts").collect()
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].delivered).toBe(false);
    expect(rows[0].deliveryError).toBe("ALERT_WEBHOOK_URL not configured");
  });
});
