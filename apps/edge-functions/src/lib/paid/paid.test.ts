import { describe, expect, it, vi } from "vitest";
import type { Env } from "../env";
import { handleHealth } from "../../routes/health";
import worker from "../../index";
import {
  MAX_BODY_HASH_BYTES,
  beginRequestCapture,
  classifyHttpOutcome,
  extractSafeEventId,
  finishRequestCapture,
  getCaptureRetentionDays,
  isRetryableHttpStatus,
  recordWorkerCapture,
  sanitizeCaptureRecord,
  sha256Hex,
} from "./captures";
import { isPaidFeatureEnabled, isPaidMasterEnabled } from "./flags";
import {
  getPaidHealthSnapshot,
  runScheduledReconciliation,
} from "./reconciliation";
import {
  buildWebhookRetryMessage,
  computeRetryDelaySeconds,
  enqueueWebhookRetry,
  getWebhookRetryMaxAttempts,
  handleWebhookRetryBatch,
  RETRY_CLAIM_LEASE_SECONDS,
  RETRY_ENQUEUE_CLAIM_LEASE_SECONDS,
  RETRY_STATE_TTL_SECONDS,
  shouldRetryWebhookFailure,
  type RetryBatchLike,
  type SafeWebhookDelivery,
  type WebhookRetryMessage,
} from "./webhook-queues";

const PII = "student@example.com";
const RAW_PAYLOAD = `{"payer_email":"${PII}","raw_payload":"synthetic-signature-whsec_test"}`;

type D1Run = { sql: string; args: unknown[] };
type FakeD1Result<T> = {
  success: true;
  meta: { changes: number };
  results: T[];
};
type ClaimRow = {
  status: "inflight" | "completed";
  lease: number;
  updated: number;
};
type FakeD1Statement = {
  bind(...values: unknown[]): FakeD1Statement;
  run(): Promise<FakeD1Result<never>>;
  all<T = unknown>(): Promise<FakeD1Result<T>>;
};
type FakeD1Options = {
  captureChanges?: number;
  failCaptures?: boolean;
  failClaims?: boolean;
  failComplete?: boolean;
  failRelease?: boolean;
};
type FakeD1 = {
  db: unknown;
  runs: D1Run[];
  captureRuns: D1Run[];
  claimRows: Map<string, ClaimRow>;
  claimCalls: () => number;
  completeCalls: () => number;
  releaseCalls: () => number;
};

function makeFakeD1(options: FakeD1Options = {}): FakeD1 {
  const runs: D1Run[] = [];
  const captureRuns: D1Run[] = [];
  const captureKeys = new Set<string>();
  const claimRows = new Map<string, ClaimRow>();
  const counters = { claim: 0, complete: 0, release: 0 };

  function executeRun(sql: string, args: unknown[]): FakeD1Result<never> {
    runs.push({ sql, args });

    if (sql.includes("INSERT OR IGNORE INTO worker_captures")) {
      captureRuns.push({ sql, args });
      if (options.failCaptures) throw new Error("synthetic capture d1 failure");
      const dedupeKey = typeof args[0] === "string" ? args[0] : "";
      let changes: number;
      if (options.captureChanges !== undefined) {
        changes = options.captureChanges;
      } else if (captureKeys.has(dedupeKey)) {
        changes = 0;
      } else {
        captureKeys.add(dedupeKey);
        changes = 1;
      }
      return {
        success: true,
        meta: { changes },
        results: [],
      };
    }

    if (sql.includes("INSERT OR IGNORE INTO worker_queue_claims")) {
      counters.claim += 1;
      if (options.failClaims) throw new Error("synthetic claim outage");
      const key = String(args[0]);
      const lease = Number(args[1]);
      const updated = Number(args[2]);
      if (claimRows.has(key)) {
        return { success: true, meta: { changes: 0 }, results: [] };
      }
      claimRows.set(key, { status: "inflight", lease, updated });
      return { success: true, meta: { changes: 1 }, results: [] };
    }

    if (sql.includes("UPDATE worker_queue_claims")) {
      counters.claim += 1;
      if (options.failClaims) throw new Error("synthetic claim takeover outage");
      const lease = Number(args[0]);
      const updated = Number(args[1]);
      const key = String(args[2]);
      const now = Number(args[3]);
      const row = claimRows.get(key);
      if (row && row.lease <= now) {
        claimRows.set(key, { status: "inflight", lease, updated });
        return { success: true, meta: { changes: 1 }, results: [] };
      }
      return { success: true, meta: { changes: 0 }, results: [] };
    }

    if (sql.includes("INSERT INTO worker_queue_claims")) {
      counters.complete += 1;
      if (options.failComplete) throw new Error("synthetic complete outage");
      const key = String(args[0]);
      const lease = Number(args[1]);
      const updated = Number(args[2]);
      claimRows.set(key, { status: "completed", lease, updated });
      return { success: true, meta: { changes: 1 }, results: [] };
    }

    if (sql.startsWith("DELETE FROM worker_queue_claims")) {
      counters.release += 1;
      if (options.failRelease) throw new Error("synthetic release outage");
      const key = String(args[0]);
      const existed = claimRows.delete(key);
      return {
        success: true,
        meta: { changes: existed ? 1 : 0 },
        results: [],
      };
    }

    throw new Error(`unexpected fake d1 sql: ${sql}`);
  }

  function executeAll<T>(sql: string, args: unknown[]): FakeD1Result<T> {
    runs.push({ sql, args });
    if (sql.includes("SELECT status FROM worker_queue_claims")) {
      counters.claim += 1;
      if (options.failClaims) throw new Error("synthetic claim status outage");
      const key = String(args[0]);
      const row = claimRows.get(key);
      return {
        success: true,
        meta: { changes: 0 },
        results: (row ? [{ status: row.status }] : []) as T[],
      };
    }
    throw new Error(`unexpected fake d1 query: ${sql}`);
  }

  const db = {
    prepare(sql: string): FakeD1Statement {
      let boundArgs: unknown[] = [];
      const statement: FakeD1Statement = {
        bind(...values: unknown[]): FakeD1Statement {
          boundArgs = values;
          return statement;
        },
        async run(): Promise<FakeD1Result<never>> {
          return executeRun(sql, boundArgs);
        },
        async all<T = unknown>(): Promise<FakeD1Result<T>> {
          return executeAll<T>(sql, boundArgs);
        },
      };
      return statement;
    },
  };

  return {
    db,
    runs,
    captureRuns,
    claimRows,
    claimCalls: (): number => counters.claim,
    completeCalls: (): number => counters.complete,
    releaseCalls: (): number => counters.release,
  };
}

type FakeQueue = {
  sent: Array<{ message: unknown; options?: { delaySeconds?: number } }>;
  queue: {
    send(
      message: unknown,
      options?: { delaySeconds?: number }
    ): Promise<{ success: true }>;
  };
};

function makeFakeQueue(config: { fail?: boolean } = {}): FakeQueue {
  const sent: Array<{ message: unknown; options?: { delaySeconds?: number } }> = [];
  return {
    sent,
    queue: {
      async send(
        message: unknown,
        options?: { delaySeconds?: number }
      ): Promise<{ success: true }> {
        if (config.fail) throw new Error("synthetic queue failure");
        sent.push({ message, ...(options ? { options } : {}) });
        return { success: true };
      },
    },
  };
}

type FakeBatch = {
  batch: RetryBatchLike;
  acked: number[];
  retried: number[];
  retryDelays: number[];
};

function makeBatch(bodies: unknown[]): FakeBatch {
  const acked: number[] = [];
  const retried: number[] = [];
  const retryDelays: number[] = [];
  const messages = bodies.map(
    (
      body,
      index
    ): { body: unknown; ack(): void; retry(options?: { delaySeconds?: number }): void } => ({
      body,
      ack(): void {
        acked.push(index);
      },
      retry(options?: { delaySeconds?: number }): void {
        retried.push(index);
        retryDelays.push(options?.delaySeconds ?? 0);
      },
    })
  );
  return { batch: { messages }, acked, retried, retryDelays };
}

const bodyHash = "a".repeat(64);

function retryableEnv(
  d1: FakeD1,
  queues: { retry?: FakeQueue; dlq?: FakeQueue } = {},
  flags: Record<string, string> = {}
): Env {
  return {
    WORKERS_PAID_ENABLED: "true",
    WORKERS_PAID_QUEUES_ENABLED: "true",
    WORKERS_PAID_REPLAY_ENABLED: "true",
    WORKER_CAPTURE_DB: d1.db,
    ...(queues.retry
      ? { WEBHOOK_RETRY_QUEUE: queues.retry.queue }
      : {}),
    ...(queues.dlq
      ? { WEBHOOK_DEAD_LETTER_QUEUE: queues.dlq.queue }
      : {}),
    ...flags,
  } as unknown as Env;
}

async function buildRetryMessage(
  overrides: Record<string, unknown> = {}
): Promise<WebhookRetryMessage> {
  const message = await buildWebhookRetryMessage(
    {
      provider: "stripe",
      route: "/webhooks/stripe?raw=secret",
      eventId: "evt_synth_1",
      bodySha256: bodyHash,
      status: 502,
      attempt: 1,
      firstFailedAt: 1000,
      ...overrides,
    },
    2000
  );
  if (!message) throw new Error("expected synthetic retry message");
  return message;
}

function processedKeyFor(message: WebhookRetryMessage): string {
  return `processed:${message.idempotencyKey}:${message.attempt}`;
}

describe("Workers Paid prep flags and retention clamps", () => {
  it("defaults closed and requires both master and feature flags", (): void => {
    expect(isPaidMasterEnabled({} as Env)).toBe(false);
    expect(isPaidFeatureEnabled({} as Env, "captures")).toBe(false);
    expect(
      isPaidFeatureEnabled(
        {
          WORKERS_PAID_ENABLED: "true",
          WORKERS_PAID_CAPTURES_ENABLED: "false",
        } as Env,
        "captures"
      )
    ).toBe(false);
    expect(
      isPaidFeatureEnabled(
        {
          WORKERS_PAID_ENABLED: "true",
          WORKERS_PAID_CAPTURES_ENABLED: "true",
        } as Env,
        "captures"
      )
    ).toBe(true);
    expect(
      isPaidFeatureEnabled(
        { WORKERS_PAID_CAPTURES_ENABLED: "true" } as Env,
        "captures"
      )
    ).toBe(false);
    expect(
      isPaidFeatureEnabled(
        {
          WORKERS_PAID_ENABLED: "true",
          WORKERS_PAID_REPLAY_ENABLED: "true",
        } as Env,
        "replay"
      )
    ).toBe(true);
  });

  it("clamps capture retention and queue attempts", (): void => {
    expect(getCaptureRetentionDays({} as Env)).toBe(14);
    expect(
      getCaptureRetentionDays({
        WORKERS_PAID_CAPTURE_RETENTION_DAYS: "999",
      } as Env)
    ).toBe(30);
    expect(
      getCaptureRetentionDays({
        WORKERS_PAID_CAPTURE_RETENTION_DAYS: "-5",
      } as Env)
    ).toBe(1);
    expect(
      getCaptureRetentionDays({
        WORKERS_PAID_CAPTURE_RETENTION_DAYS: "abc",
      } as Env)
    ).toBe(14);
    expect(getWebhookRetryMaxAttempts({} as Env)).toBe(4);
    expect(
      getWebhookRetryMaxAttempts({
        WORKERS_PAID_QUEUE_MAX_ATTEMPTS: "99",
      } as Env)
    ).toBe(8);
    expect(
      getWebhookRetryMaxAttempts({
        WORKERS_PAID_QUEUE_MAX_ATTEMPTS: "0",
      } as Env)
    ).toBe(1);
  });
});

describe("privacy-safe D1 capture prep", () => {
  it("normalizes routes/fields and never carries raw payload or PII", async (): Promise<void> => {
    const record = await sanitizeCaptureRecord(
      {} as Env,
      {
        kind: "queue_retry",
        route: "/shared/secret-token?token=query-secret",
        provider: `${PII}`,
        method: "post",
        eventId: PII,
        bodySha256: "not-a-hash",
        status: 500,
        durationMs: 99_999_999,
        attempt: 999,
        occurredAt: 1000,
      },
      1000
    );
    expect(record.route).toBe("/shared/:token");
    expect(record.provider).toBe("drive-share");
    expect(record.method).toBe("POST");
    expect(record.eventId).toBeNull();
    expect(record.bodySha256).toBeNull();
    expect(record.durationMs).toBe(600_000);
    expect(record.attempt).toBe(100);
    expect(record.expiresAt).toBe(1000 + 14 * 24 * 60 * 60 * 1000);
    expect(JSON.stringify(record)).not.toContain(PII);
    expect(JSON.stringify(record)).not.toContain("query-secret");
    expect(record.dedupeKey).toMatch(/^[a-f0-9]{64}$/);
  });

  it("never touches D1 when disabled or unconfigured", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const disabled = await recordWorkerCapture(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_CAPTURES_ENABLED: "false",
        WORKER_CAPTURE_DB: d1.db,
      } as unknown as Env,
      { route: "/webhooks/stripe", provider: "stripe", status: 500 }
    );
    expect(disabled).toEqual({ recorded: false, reason: "disabled" });

    const unconfigured = await recordWorkerCapture(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_CAPTURES_ENABLED: "true",
      } as Env,
      { route: "/webhooks/stripe", provider: "stripe", status: 500 }
    );
    expect(unconfigured).toEqual({ recorded: false, reason: "d1_not_configured" });
    expect(d1.runs).toHaveLength(0);
  });

  it("inserts only sanitized metadata and dedupes deterministic event/body-hash rows", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CAPTURES_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
    } as unknown as Env;
    const deterministicInput = {
      kind: "request" as const,
      route: "/webhooks/stripe?raw=secret",
      provider: "stripe",
      method: "POST",
      eventId: "evt_safe_1",
      bodySha256: bodyHash,
      status: 500,
      durationMs: 12,
      attempt: 1,
    };

    const first = await recordWorkerCapture(env, deterministicInput, 5000);
    expect(first).toEqual({ recorded: true });
    expect(d1.captureRuns).toHaveLength(1);
    expect(d1.captureRuns[0]!.sql).toContain("INSERT OR IGNORE INTO worker_captures");
    expect(d1.captureRuns[0]!.args).toHaveLength(15);
    expect(d1.captureRuns[0]!.args[2]).toBe("/webhooks/stripe");
    expect(d1.captureRuns[0]!.args[6]).toBe(bodyHash);
    expect(d1.captureRuns[0]!.args[14]).toBe(5000);
    const serialized = JSON.stringify(d1.captureRuns[0]!.args);
    expect(serialized).not.toContain(RAW_PAYLOAD);
    expect(serialized).not.toContain(PII);
    expect(serialized).not.toContain("raw=secret");

    const duplicate = await recordWorkerCapture(env, deterministicInput, 6000);
    expect(duplicate).toEqual({ recorded: false, duplicate: true });
    expect(d1.captureRuns).toHaveLength(2);
    expect(d1.captureRuns[1]!.args[0]).toBe(d1.captureRuns[0]!.args[0]);
  });

  it("persists same-millisecond un-hashed captures without dropping concurrent requests", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CAPTURES_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
    } as unknown as Env;
    const unHashedInput = {
      kind: "request" as const,
      route: "/health",
      provider: "worker",
      method: "GET",
      status: 200,
      outcome: "ok" as const,
      retryable: false,
      attempt: 1,
      occurredAt: 1000,
    };

    const [first, second] = await Promise.all([
      recordWorkerCapture(env, unHashedInput, 1000),
      recordWorkerCapture(env, unHashedInput, 1000),
    ]);
    expect(first).toEqual({ recorded: true });
    expect(second).toEqual({ recorded: true });
    expect(d1.captureRuns).toHaveLength(2);
    const firstKey = d1.captureRuns[0]!.args[0];
    const secondKey = d1.captureRuns[1]!.args[0];
    expect(typeof firstKey).toBe("string");
    expect(typeof secondKey).toBe("string");
    expect(firstKey).not.toBe(secondKey);
    expect(JSON.stringify(d1.captureRuns)).not.toContain("requestId");
  });

  it("swallows D1 failures without throwing into webhook handling", async (): Promise<void> => {
    const d1 = makeFakeD1({ failCaptures: true });
    const result = await recordWorkerCapture(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_CAPTURES_ENABLED: "true",
        WORKER_CAPTURE_DB: d1.db,
      } as unknown as Env,
      { route: "/webhooks/stripe", provider: "stripe", status: 200 }
    );
    expect(result).toEqual({ recorded: false, reason: "d1_error" });
  });

  it("hashes small webhook bodies without retaining the body", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CAPTURES_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
    } as unknown as Env;

    const request = new Request("https://worker.test/webhooks/paypal?token=query-secret", {
      method: "POST",
      body: RAW_PAYLOAD,
    });
    const pending = await beginRequestCapture(env, request, 1000);
    expect(pending).not.toBeNull();
    expect(pending?.route).toBe("/webhooks/paypal");
    expect(pending?.bodySha256).toBe(await sha256Hex(RAW_PAYLOAD));
    expect(JSON.stringify(pending)).not.toContain(PII);
    expect(JSON.stringify(pending)).not.toContain("synthetic-signature");

    const response = Response.json({ received: true, eventId: "evt_safe_1" });
    const eventId = await extractSafeEventId(response);
    expect(eventId).toBe("evt_safe_1");
    const result = await finishRequestCapture(env, pending!, response, eventId, 1020);
    expect(result).toEqual({ recorded: true });
    expect(d1.captureRuns).toHaveLength(1);
    expect(JSON.stringify(d1.captureRuns[0]!.args)).not.toContain(PII);
    expect(JSON.stringify(d1.captureRuns[0]!.args)).not.toContain("query-secret");
  });

  it("bounds oversized body reads before the 64 KiB limit", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CAPTURES_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
    } as unknown as Env;

    const chunk = new Uint8Array(16 * 1024).fill(97);
    let pulledBytes = 0;
    let pulledChunks = 0;
    const totalChunks = 64;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
        if (pulledChunks >= totalChunks) {
          controller.close();
          return;
        }
        pulledChunks += 1;
        pulledBytes += chunk.byteLength;
        controller.enqueue(chunk.slice());
      },
    });
    const request = new Request("https://worker.test/webhooks/daily", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    const pending = await beginRequestCapture(env, request, 3000);
    expect(pending?.bodySha256).toBeNull();
    expect(pulledBytes).toBeGreaterThan(MAX_BODY_HASH_BYTES);
    expect(pulledBytes).toBeLessThanOrEqual(
      MAX_BODY_HASH_BYTES + chunk.byteLength * 4
    );
    expect(pulledChunks).toBeLessThan(totalChunks);

    // A declared Content-Length over the cap is rejected before reading.
    let headerPulledBytes = 0;
    const headerStream = new ReadableStream<Uint8Array>({
      pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
        headerPulledBytes += chunk.byteLength;
        controller.enqueue(chunk.slice());
      },
    });
    const declaredOverLimit = new Request("https://worker.test/webhooks/daily", {
      method: "POST",
      headers: { "content-length": String(MAX_BODY_HASH_BYTES + 1) },
      body: headerStream,
      duplex: "half",
    } as RequestInit);
    const declaredPending = await beginRequestCapture(env, declaredOverLimit, 4000);
    expect(declaredPending?.bodySha256).toBeNull();
    // At most the Request constructor's initial stream buffer is prefetched;
    // the header fast-reject does not clone or drain the oversized body.
    expect(headerPulledBytes).toBeLessThanOrEqual(chunk.byteLength);

    const oversized = new Request("https://worker.test/webhooks/stripe", {
      method: "POST",
      body: "x".repeat(MAX_BODY_HASH_BYTES + 1),
    });
    const oversizedPending = await beginRequestCapture(env, oversized, 5000);
    expect(oversizedPending?.bodySha256).toBeNull();

    const sharedPending = await beginRequestCapture(
      env,
      new Request("https://worker.test/shared/token-value?x=1", { method: "GET" }),
      6000
    );
    expect(sharedPending?.route).toBe("/shared/:token");
    expect(sharedPending?.bodySha256).toBeNull();
  });

  it("classifies retryable statuses and safe event ids", async (): Promise<void> => {
    expect(isRetryableHttpStatus(408)).toBe(true);
    expect(isRetryableHttpStatus(429)).toBe(true);
    expect(isRetryableHttpStatus(500)).toBe(true);
    expect(isRetryableHttpStatus(400)).toBe(false);
    expect(isRetryableHttpStatus(200)).toBe(false);
    expect(classifyHttpOutcome(200)).toBe("ok");
    expect(classifyHttpOutcome(400)).toBe("client_error");
    expect(classifyHttpOutcome(503)).toBe("retryable_error");

    const safe = Response.json({ eventId: "evt_safe_1" });
    expect(await extractSafeEventId(safe)).toBe("evt_safe_1");
    const unsafe = Response.json({ eventId: PII });
    expect(await extractSafeEventId(unsafe)).toBeNull();
    const plain = new Response("ok", { headers: { "content-type": "text/plain" } });
    expect(await extractSafeEventId(plain)).toBeNull();
    expect(await sha256Hex("synthetic")).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("Queues retry/DLQ scaffold", () => {
  it("is default-off and makes no queue/state calls when disabled", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const retry = makeFakeQueue();
    const disabledEnv = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "false",
      WORKERS_PAID_REPLAY_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
      WEBHOOK_RETRY_QUEUE: retry.queue,
      WEBHOOK_DEAD_LETTER_QUEUE: makeFakeQueue().queue,
    } as unknown as Env;
    const result = await enqueueWebhookRetry(disabledEnv, {
      provider: "stripe",
      route: "/webhooks/stripe",
      eventId: "evt_safe_1",
      bodySha256: bodyHash,
      status: 502,
    });
    expect(result).toEqual({ enqueued: false, reason: "disabled" });
    expect(retry.sent).toHaveLength(0);
    expect(d1.runs).toHaveLength(0);

    const batch = makeBatch([await buildRetryMessage()]);
    const consumed = await handleWebhookRetryBatch(batch.batch, disabledEnv, {
      replay: async (): Promise<{ ok: true }> => ({ ok: true }),
    });
    expect(consumed.skipped).toBe(1);
    expect(consumed.reason).toBe("disabled");
    expect(batch.acked).toEqual([0]);
  });

  it("computes bounded exponential backoff and retryable decisions", (): void => {
    expect(computeRetryDelaySeconds(1)).toBe(60);
    expect(computeRetryDelaySeconds(2)).toBe(120);
    expect(computeRetryDelaySeconds(3)).toBe(240);
    expect(computeRetryDelaySeconds(4)).toBe(480);
    expect(computeRetryDelaySeconds(20)).toBe(3600);
    expect(shouldRetryWebhookFailure({ status: 429 })).toBe(true);
    expect(shouldRetryWebhookFailure({ status: 503 })).toBe(true);
    expect(shouldRetryWebhookFailure({ status: 400 })).toBe(false);
    expect(shouldRetryWebhookFailure({ status: 401 })).toBe(false);
    expect(shouldRetryWebhookFailure({ failureCode: "network_error" })).toBe(true);
    expect(shouldRetryWebhookFailure({ failureCode: "invalid_signature" })).toBe(false);
  });

  it("enqueues sanitized retry messages with atomic idempotency", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const retry = makeFakeQueue();
    const dlq = makeFakeQueue();
    const env = retryableEnv(d1, { retry, dlq });
    const input = {
      provider: "stripe",
      route: "/webhooks/stripe?raw=secret",
      eventId: "evt_safe_1",
      bodySha256: bodyHash,
      status: 502,
      attempt: 1,
      firstFailedAt: 1000,
    };

    const first = await enqueueWebhookRetry(env, input, { now: 10_000 });
    expect(first.enqueued).toBe(true);
    expect(first.delaySeconds).toBe(60);
    expect(retry.sent).toHaveLength(1);
    const message = retry.sent[0]!.message as WebhookRetryMessage;
    expect(message).toMatchObject({
      version: 1,
      kind: "retry",
      provider: "stripe",
      route: "/webhooks/stripe",
      eventId: "evt_safe_1",
      bodySha256: bodyHash,
      attempt: 1,
      firstFailedAt: 1000,
      lastFailedAt: 10_000,
    });
    expect(message.idempotencyKey).toMatch(/^whretry:[a-f0-9]{64}$/);
    expect(JSON.stringify(message)).not.toContain(PII);
    expect(JSON.stringify(message)).not.toContain("raw=secret");
    expect(JSON.stringify(message)).not.toContain(RAW_PAYLOAD);
    const enqueueKey = `enqueue:${message.idempotencyKey}:1`;
    expect(d1.claimRows.get(enqueueKey)?.status).toBe("completed");
    expect(d1.claimRows.get(enqueueKey)?.lease).toBe(
      10_000 + RETRY_STATE_TTL_SECONDS * 1000
    );

    const duplicate = await enqueueWebhookRetry(env, input, { now: 10_000 });
    expect(duplicate).toMatchObject({
      enqueued: false,
      duplicate: true,
      reason: "duplicate",
    });
    expect(retry.sent).toHaveLength(1);

    const nonRetryable = await enqueueWebhookRetry(
      env,
      { ...input, status: 400 },
      { now: 10_000 }
    );
    expect(nonRetryable).toEqual({ enqueued: false, reason: "not_retryable" });

    const invalidSignature = await enqueueWebhookRetry(
      env,
      { ...input, status: undefined, failureCode: "invalid_signature" },
      { now: 10_000 }
    );
    expect(invalidSignature).toEqual({ enqueued: false, reason: "not_retryable" });

    const attemptCapped = await enqueueWebhookRetry(
      env,
      { ...input, attempt: 5 },
      { now: 10_000 }
    );
    expect(attemptCapped).toEqual({
      enqueued: false,
      reason: "attempt_cap_exceeded",
    });
    expect(retry.sent).toHaveLength(1);
  });

  it("refuses enqueue without approved replay, DLQ, queue, or healthy state", async (): Promise<void> => {
    const input = {
      provider: "stripe",
      route: "/webhooks/stripe",
      bodySha256: bodyHash,
      status: 502,
    };
    const d1 = makeFakeD1();
    const retry = makeFakeQueue();
    const dlq = makeFakeQueue();
    const noQueue = await enqueueWebhookRetry(
      retryableEnv(d1, { dlq }),
      input
    );
    expect(noQueue).toEqual({ enqueued: false, reason: "queue_not_configured" });

    const noReplay = await enqueueWebhookRetry(
      retryableEnv(d1, { retry, dlq }, { WORKERS_PAID_REPLAY_ENABLED: "false" }),
      input
    );
    expect(noReplay).toEqual({
      enqueued: false,
      reason: "replay_adapter_not_approved",
    });

    const noDlq = await enqueueWebhookRetry(
      retryableEnv(d1, { retry }),
      input
    );
    expect(noDlq).toEqual({
      enqueued: false,
      reason: "dead_letter_queue_not_configured",
    });

    const noState = await enqueueWebhookRetry(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_QUEUES_ENABLED: "true",
        WORKERS_PAID_REPLAY_ENABLED: "true",
        WEBHOOK_RETRY_QUEUE: retry.queue,
        WEBHOOK_DEAD_LETTER_QUEUE: dlq.queue,
      } as unknown as Env,
      input
    );
    expect(noState).toEqual({
      enqueued: false,
      reason: "state_store_not_configured",
    });

    const failingD1 = makeFakeD1({ failClaims: true });
    const stateDown = await enqueueWebhookRetry(
      retryableEnv(failingD1, { retry, dlq }),
      input,
      { now: 1000 }
    );
    expect(stateDown).toEqual({ enqueued: false, reason: "state_store_error" });
    expect(retry.sent).toHaveLength(0);

    const failingQueue = makeFakeQueue({ fail: true });
    const sendFailedD1 = makeFakeD1();
    const sendFailed = await enqueueWebhookRetry(
      retryableEnv(sendFailedD1, { retry: failingQueue, dlq }),
      input,
      { now: 1000 }
    );
    expect(sendFailed).toEqual({ enqueued: false, reason: "queue_send_error" });
    expect(sendFailedD1.claimRows.size).toBe(0);
  });

  it("producer concurrency sends exactly once", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const retry = makeFakeQueue();
    const dlq = makeFakeQueue();
    const env = retryableEnv(d1, { retry, dlq });
    const input = {
      provider: "stripe",
      route: "/webhooks/stripe",
      eventId: "evt_concurrent_1",
      bodySha256: bodyHash,
      status: 502,
      attempt: 1,
    };
    const results = await Promise.all([
      enqueueWebhookRetry(env, input, { now: 50_000 }),
      enqueueWebhookRetry(env, input, { now: 50_000 }),
    ]);
    expect(results.filter((r): boolean => r.enqueued)).toHaveLength(1);
    expect(retry.sent).toHaveLength(1);
    expect(
      results.filter(
        (r): boolean => r.duplicate === true && (r.reason === "duplicate" || r.reason === "in_flight")
      )
    ).toHaveLength(1);
  });

  it("uses fresh producer clock after a slow request so a concurrent delivery cannot double-send", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const dlq = makeFakeQueue();
    const sent: Array<{
      message: unknown;
      options?: { delaySeconds?: number };
    }> = [];
    let notifySendStarted: (() => void) | undefined;
    const sendStarted = new Promise<void>((resolve): void => {
      notifySendStarted = resolve;
    });
    let releaseSend: (() => void) | undefined;
    const sendGate = new Promise<void>((resolve): void => {
      releaseSend = resolve;
    });
    const slowQueue = {
      async send(
        message: unknown,
        options?: { delaySeconds?: number }
      ): Promise<{ success: true }> {
        notifySendStarted?.();
        await sendGate;
        sent.push({ message, ...(options ? { options } : {}) });
        return { success: true };
      },
    };
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WORKERS_PAID_REPLAY_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
      WEBHOOK_RETRY_QUEUE: slowQueue,
      WEBHOOK_DEAD_LETTER_QUEUE: dlq.queue,
    } as unknown as Env;
    const currentTime = 71_000;
    const input = {
      provider: "stripe",
      route: "/webhooks/stripe",
      eventId: "evt_slow_send_1",
      bodySha256: bodyHash,
      status: 502,
      attempt: 1,
      firstFailedAt: 1_000,
    };

    const firstPromise = enqueueWebhookRetry(env, input, {
      clock: (): number => currentTime,
    });
    await sendStarted;
    const second = await enqueueWebhookRetry(env, input, {
      clock: (): number => currentTime,
    });
    expect(second).toMatchObject({
      enqueued: false,
      duplicate: true,
      reason: "in_flight",
    });
    expect(sent).toHaveLength(0);
    releaseSend?.();
    const first = await firstPromise;
    expect(first.enqueued).toBe(true);
    expect(sent).toHaveLength(1);
    const message = sent[0]!.message as WebhookRetryMessage;
    expect(message.firstFailedAt).toBe(1_000);
    expect(message.lastFailedAt).toBe(currentTime);
    const enqueueRun = d1.runs.find(
      (run): boolean =>
        run.sql.includes("INSERT OR IGNORE INTO worker_queue_claims") &&
        run.args[0] === `enqueue:${message.idempotencyKey}:1`
    );
    expect(enqueueRun?.args[2]).toBe(currentTime);
    expect(enqueueRun?.args[1]).toBe(
      currentTime + RETRY_ENQUEUE_CLAIM_LEASE_SECONDS * 1000
    );
  });

  it("replays once, requeues retryable failures, and dead-letters after max attempts", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const retry = makeFakeQueue();
    const dlq = makeFakeQueue();
    const env = retryableEnv(d1, { retry, dlq });
    const message = await buildRetryMessage();
    let seenDelivery: Record<string, unknown> | null = null;
    const replayOk = vi.fn(
      async (delivery: SafeWebhookDelivery): Promise<{ ok: true }> => {
        seenDelivery = delivery as unknown as Record<string, unknown>;
        return { ok: true };
      }
    );
    const batch = makeBatch([message, message]);
    const consumed = await handleWebhookRetryBatch(batch.batch, env, {
      replay: replayOk,
      now: 20_000,
    });
    expect(consumed).toMatchObject({
      processed: 2,
      replayed: 1,
      requeued: 0,
      deadLettered: 0,
      skipped: 1,
      deferred: 0,
    });
    expect(replayOk).toHaveBeenCalledTimes(1);
    expect(seenDelivery).not.toBeNull();
    expect(seenDelivery).not.toHaveProperty("version");
    expect(seenDelivery).not.toHaveProperty("kind");
    expect(JSON.stringify(seenDelivery)).not.toContain(PII);
    expect(batch.acked).toEqual([0, 1]);
    expect(d1.claimRows.get(processedKeyFor(message))?.status).toBe("completed");
    expect(d1.claimRows.get(processedKeyFor(message))?.lease).toBe(
      20_000 + RETRY_STATE_TTL_SECONDS * 1000
    );

    const retryD1 = makeFakeD1();
    const retryQ = makeFakeQueue();
    const retryEnv = retryableEnv(retryD1, { retry: retryQ, dlq: makeFakeQueue() });
    const retryBatch = makeBatch([message]);
    const replayRetry = vi.fn(
      async (): Promise<{ ok: false; retryable: true }> => ({
        ok: false,
        retryable: true,
      })
    );
    const retried = await handleWebhookRetryBatch(retryBatch.batch, retryEnv, {
      replay: replayRetry,
      now: 21_000,
    });
    expect(retried).toMatchObject({
      requeued: 1,
      replayed: 0,
      deadLettered: 0,
      deferred: 0,
    });
    expect(retryBatch.acked).toEqual([0]);
    expect(retryQ.sent).toHaveLength(1);
    const nextMessage = retryQ.sent[0]!.message as WebhookRetryMessage;
    expect(nextMessage.attempt).toBe(2);
    expect(nextMessage.kind).toBe("retry");
    expect(retryQ.sent[0]!.options?.delaySeconds).toBe(120);
    expect(retryD1.claimRows.get(processedKeyFor(message))?.status).toBe("completed");

    const maxD1 = makeFakeD1();
    const maxDlq = makeFakeQueue();
    const maxEnv = retryableEnv(maxD1, { retry: makeFakeQueue(), dlq: maxDlq });
    const maxMessage = await buildRetryMessage({ attempt: 4 });
    const dlqBatch = makeBatch([maxMessage]);
    const deadLettered = await handleWebhookRetryBatch(dlqBatch.batch, maxEnv, {
      replay: async (): Promise<{ ok: false; retryable: true }> => ({
        ok: false,
        retryable: true,
      }),
      now: 22_000,
    });
    expect(deadLettered).toMatchObject({
      replayed: 0,
      requeued: 0,
      deadLettered: 1,
      deferred: 0,
    });
    expect(maxDlq.sent).toHaveLength(1);
    const dead = maxDlq.sent[0]!.message as WebhookRetryMessage;
    expect(dead.kind).toBe("dead_letter");
    expect(dead.attempt).toBe(4);
    expect(dlqBatch.acked).toEqual([0]);

    const noAutoReplay = vi.fn(
      async (): Promise<{ ok: true }> => ({ ok: true })
    );
    const deadBatch = makeBatch([dead]);
    const skippedDead = await handleWebhookRetryBatch(deadBatch.batch, maxEnv, {
      replay: noAutoReplay,
      now: 23_000,
    });
    expect(skippedDead).toMatchObject({ replayed: 0, skipped: 1 });
    expect(noAutoReplay).not.toHaveBeenCalled();
    expect(deadBatch.acked).toEqual([0]);
  });

  it("dead-letters non-retryable failures and retries on queue/DLQ failure", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const dlq = makeFakeQueue();
    const env = retryableEnv(d1, { retry: makeFakeQueue(), dlq });
    const message = await buildRetryMessage();
    const batch = makeBatch([message]);
    const result = await handleWebhookRetryBatch(batch.batch, env, {
      replay: async (): Promise<{ ok: false; retryable: false }> => ({
        ok: false,
        retryable: false,
      }),
      now: 30_000,
    });
    expect(result).toMatchObject({
      deadLettered: 1,
      requeued: 0,
      replayed: 0,
      deferred: 0,
    });
    expect(dlq.sent).toHaveLength(1);
    expect((dlq.sent[0]!.message as WebhookRetryMessage).kind).toBe("dead_letter");

    const d1Fail = makeFakeD1();
    const failingRetry = makeFakeQueue({ fail: true });
    const failEnv = retryableEnv(d1Fail, { retry: failingRetry, dlq });
    const retryBatch = makeBatch([message]);
    const failedSend = await handleWebhookRetryBatch(retryBatch.batch, failEnv, {
      replay: async (): Promise<{ ok: false; retryable: true }> => ({
        ok: false,
        retryable: true,
      }),
      now: 31_000,
    });
    expect(failedSend).toMatchObject({
      requeued: 0,
      deferred: 1,
      reason: "queue_error",
    });
    expect(retryBatch.retried).toEqual([0]);
    expect(retryBatch.acked).toEqual([]);
    expect(d1Fail.claimRows.get(processedKeyFor(message))).toBeUndefined();
    expect(
      [...d1Fail.claimRows.keys()].some((key): boolean => key.startsWith("enqueue:"))
    ).toBe(false);

    const d1DlqFail = makeFakeD1();
    const failingDlq = makeFakeQueue({ fail: true });
    const dlqFailEnv = retryableEnv(d1DlqFail, {
      retry: makeFakeQueue(),
      dlq: failingDlq,
    });
    const dlqBatch = makeBatch([message]);
    const failedDlq = await handleWebhookRetryBatch(dlqBatch.batch, dlqFailEnv, {
      replay: async (): Promise<{ ok: false; retryable: false }> => ({
        ok: false,
        retryable: false,
      }),
      now: 32_000,
    });
    expect(failedDlq).toMatchObject({
      deadLettered: 0,
      deferred: 1,
      reason: "queue_error",
    });
    expect(dlqBatch.retried).toEqual([0]);
    expect(dlqBatch.acked).toEqual([]);
  });

  it("never acks/drops when replay, replay-gate, state, or DLQ is unavailable", async (): Promise<void> => {
    const message = await buildRetryMessage();
    const d1 = makeFakeD1();
    const replayDisabledBatch = makeBatch([message]);
    const replayDisabledSpy = vi.fn(
      async (): Promise<{ ok: true }> => ({ ok: true })
    );
    const replayDisabled = await handleWebhookRetryBatch(
      replayDisabledBatch.batch,
      retryableEnv(d1, { retry: makeFakeQueue(), dlq: makeFakeQueue() }, {
        WORKERS_PAID_REPLAY_ENABLED: "false",
      }),
      { replay: replayDisabledSpy, now: 39_000 }
    );
    expect(replayDisabled).toMatchObject({
      replayed: 0,
      deferred: 1,
      reason: "replay_disabled",
    });
    expect(replayDisabledSpy).not.toHaveBeenCalled();
    expect(replayDisabledBatch.retried).toEqual([0]);
    expect(replayDisabledBatch.retryDelays).toEqual([120]);
    expect(replayDisabledBatch.acked).toEqual([]);
    expect(d1.claimRows.size).toBe(0);

    const d1NoReplay = makeFakeD1();
    const noReplayBatch = makeBatch([message]);
    const noReplay = await handleWebhookRetryBatch(
      noReplayBatch.batch,
      retryableEnv(d1NoReplay, { retry: makeFakeQueue(), dlq: makeFakeQueue() }),
      { now: 40_000 }
    );
    expect(noReplay).toMatchObject({
      deferred: 1,
      reason: "replay_adapter_not_configured",
    });
    expect(noReplayBatch.retried).toEqual([0]);
    expect(noReplayBatch.acked).toEqual([]);

    const noStoreEnv = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WORKERS_PAID_REPLAY_ENABLED: "true",
    } as unknown as Env;
    const noStoreBatch = makeBatch([message]);
    const noStore = await handleWebhookRetryBatch(noStoreBatch.batch, noStoreEnv, {
      replay: async (): Promise<{ ok: true }> => ({ ok: true }),
    });
    expect(noStore).toMatchObject({
      deferred: 1,
      reason: "state_store_not_configured",
    });
    expect(noStoreBatch.retried).toEqual([0]);
    expect(noStoreBatch.acked).toEqual([]);

    const noDlqD1 = makeFakeD1();
    const noDlqBatch = makeBatch([message]);
    const noDlq = await handleWebhookRetryBatch(
      noDlqBatch.batch,
      retryableEnv(noDlqD1, { retry: makeFakeQueue() }),
      {
        replay: async (): Promise<{ ok: false; retryable: false }> => ({
          ok: false,
          retryable: false,
        }),
        now: 41_000,
      }
    );
    expect(noDlq).toMatchObject({
      deferred: 1,
      reason: "dead_letter_not_configured",
    });
    expect(noDlqBatch.retried).toEqual([0]);
    expect(noDlqBatch.acked).toEqual([]);
    expect(noDlqD1.claimRows.get(processedKeyFor(message))).toBeUndefined();
  });

  it("requests redelivery on state claim and complete outages without false completion", async (): Promise<void> => {
    const message = await buildRetryMessage();
    const claimDownD1 = makeFakeD1({ failClaims: true });
    const claimDownBatch = makeBatch([message]);
    const replayClaimDown = vi.fn(
      async (): Promise<{ ok: true }> => ({ ok: true })
    );
    const claimDown = await handleWebhookRetryBatch(
      claimDownBatch.batch,
      retryableEnv(claimDownD1, { retry: makeFakeQueue(), dlq: makeFakeQueue() }),
      { replay: replayClaimDown, now: 42_000 }
    );
    expect(claimDown).toMatchObject({
      replayed: 0,
      deferred: 1,
      reason: "state_store_error",
    });
    expect(replayClaimDown).not.toHaveBeenCalled();
    expect(claimDownBatch.retried).toEqual([0]);
    expect(claimDownBatch.acked).toEqual([]);

    const completeDownD1 = makeFakeD1({ failComplete: true });
    const completeDownBatch = makeBatch([message]);
    const replayCompleteDown = vi.fn(
      async (): Promise<{ ok: true }> => ({ ok: true })
    );
    const completeDown = await handleWebhookRetryBatch(
      completeDownBatch.batch,
      retryableEnv(completeDownD1, {
        retry: makeFakeQueue(),
        dlq: makeFakeQueue(),
      }),
      { replay: replayCompleteDown, now: 43_000 }
    );
    expect(completeDown).toMatchObject({
      replayed: 0,
      deferred: 1,
      reason: "state_store_error",
    });
    expect(replayCompleteDown).toHaveBeenCalledTimes(1);
    expect(completeDownBatch.retried).toEqual([0]);
    expect(completeDownBatch.acked).toEqual([]);
    expect(completeDownD1.claimRows.get(processedKeyFor(message))).toBeUndefined();

    // Redelivery after the released claim replays again: adapters must be
    // idempotent because state completion failures are at-least-once.
    const redeliveryBatch = makeBatch([message]);
    const replayRedelivery = vi.fn(
      async (): Promise<{ ok: true }> => ({ ok: true })
    );
    const redelivered = await handleWebhookRetryBatch(
      redeliveryBatch.batch,
      retryableEnv(completeDownD1, {
        retry: makeFakeQueue(),
        dlq: makeFakeQueue(),
      }),
      { replay: replayRedelivery, now: 44_000 }
    );
    expect(redelivered).toMatchObject({
      replayed: 0,
      deferred: 1,
      reason: "state_store_error",
    });
    expect(replayRedelivery).toHaveBeenCalledTimes(1);
    expect(redeliveryBatch.retried).toEqual([0]);
    expect(redeliveryBatch.acked).toEqual([]);
  });

  it("recovers interrupted in-flight claims after lease expiry instead of skipping", async (): Promise<void> => {
    const message = await buildRetryMessage();
    const key = processedKeyFor(message);

    const activeD1 = makeFakeD1();
    activeD1.claimRows.set(key, {
      status: "inflight",
      lease: 100_000,
      updated: 45_000,
    });
    const activeBatch = makeBatch([message]);
    const replayActive = vi.fn(
      async (): Promise<{ ok: true }> => ({ ok: true })
    );
    const active = await handleWebhookRetryBatch(
      activeBatch.batch,
      retryableEnv(activeD1, { retry: makeFakeQueue(), dlq: makeFakeQueue() }),
      { replay: replayActive, now: 50_000 }
    );
    expect(active).toMatchObject({
      replayed: 0,
      deferred: 1,
      reason: "in_flight",
    });
    expect(replayActive).not.toHaveBeenCalled();
    expect(activeBatch.retried).toEqual([0]);
    expect(activeBatch.acked).toEqual([]);
    expect(activeD1.claimRows.get(key)?.status).toBe("inflight");

    const expiredD1 = makeFakeD1();
    expiredD1.claimRows.set(key, {
      status: "inflight",
      lease: 49_000,
      updated: 45_000,
    });
    let statusDuringReplay: string | undefined;
    const expiredBatch = makeBatch([message]);
    const replayExpired = vi.fn(
      async (): Promise<{ ok: true }> => {
        statusDuringReplay = expiredD1.claimRows.get(key)?.status;
        return { ok: true };
      }
    );
    const recovered = await handleWebhookRetryBatch(
      expiredBatch.batch,
      retryableEnv(expiredD1, { retry: makeFakeQueue(), dlq: makeFakeQueue() }),
      { replay: replayExpired, now: 50_000 }
    );
    expect(recovered).toMatchObject({
      replayed: 1,
      deferred: 0,
      skipped: 0,
    });
    expect(statusDuringReplay).toBe("inflight");
    expect(expiredBatch.acked).toEqual([0]);
    expect(expiredD1.claimRows.get(key)?.status).toBe("completed");
    expect(expiredD1.claimRows.get(key)?.lease).toBe(
      50_000 + RETRY_STATE_TTL_SECONDS * 1000
    );
  });

  it("consumer concurrency replays exactly once and defers the duplicate", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const env = retryableEnv(d1, { retry: makeFakeQueue(), dlq: makeFakeQueue() });
    const message = await buildRetryMessage();
    const replay = vi.fn(
      async (): Promise<{ ok: true }> => {
        await Promise.resolve();
        return { ok: true };
      }
    );
    const batchA = makeBatch([message]);
    const batchB = makeBatch([message]);
    const [resultA, resultB] = await Promise.all([
      handleWebhookRetryBatch(batchA.batch, env, { replay, now: 60_000 }),
      handleWebhookRetryBatch(batchB.batch, env, { replay, now: 60_000 }),
    ]);
    expect(replay).toHaveBeenCalledTimes(1);
    expect(resultA.replayed + resultB.replayed).toBe(1);
    expect(resultA.deferred + resultB.deferred).toBe(1);
    expect(batchA.acked.length + batchB.acked.length).toBe(1);
    expect(batchA.retried.length + batchB.retried.length).toBe(1);
    expect(d1.claimRows.get(processedKeyFor(message))?.status).toBe("completed");
  });

  it("reads a fresh clock per claim so an earlier slow replay cannot make a later claim start expired", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const env = retryableEnv(d1, {
      retry: makeFakeQueue(),
      dlq: makeFakeQueue(),
    });
    const first = await buildRetryMessage({ eventId: "evt_clock_1" });
    const second = await buildRetryMessage({ eventId: "evt_clock_2" });
    let currentTime = 1_000;
    let replayCount = 0;
    const replay = vi.fn(
      async (): Promise<{ ok: true }> => {
        replayCount += 1;
        if (replayCount === 1) {
          currentTime += 180_000;
        }
        return { ok: true };
      }
    );
    const batch = makeBatch([first, second]);
    const result = await handleWebhookRetryBatch(batch.batch, env, {
      replay,
      clock: (): number => currentTime,
    });
    expect(result).toMatchObject({
      processed: 2,
      replayed: 2,
      deferred: 0,
      skipped: 0,
    });
    const secondClaimRun = d1.runs.find(
      (run): boolean =>
        run.sql.includes("INSERT OR IGNORE INTO worker_queue_claims") &&
        run.args[0] === processedKeyFor(second)
    );
    expect(secondClaimRun).toBeDefined();
    expect(secondClaimRun!.args[2]).toBe(181_000);
    expect(secondClaimRun!.args[1]).toBe(
      181_000 + RETRY_CLAIM_LEASE_SECONDS * 1000
    );
  });

  it("proves synthetic dual-write: capture + queue metadata only, no duplicates", async (): Promise<void> => {
    const d1 = makeFakeD1();
    const retry = makeFakeQueue();
    const dlq = makeFakeQueue();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CAPTURES_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WORKERS_PAID_REPLAY_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
      WEBHOOK_RETRY_QUEUE: retry.queue,
      WEBHOOK_DEAD_LETTER_QUEUE: dlq.queue,
    } as unknown as Env;
    const input = {
      provider: "stripe",
      route: "/webhooks/stripe",
      eventId: "evt_dual_safe_1",
      bodySha256: "b".repeat(64),
      status: 502,
      attempt: 1,
      firstFailedAt: 10_000,
    };

    const first = await enqueueWebhookRetry(env, input, { now: 10_000 });
    expect(first.enqueued).toBe(true);
    const duplicate = await enqueueWebhookRetry(env, input, { now: 10_000 });
    expect(duplicate).toMatchObject({ enqueued: false, duplicate: true });
    expect(retry.sent).toHaveLength(1);
    expect(d1.captureRuns).toHaveLength(1);
    expect(d1.captureRuns[0]!.args[1]).toBe("queue_retry");

    const batch = makeBatch([retry.sent[0]!.message, retry.sent[0]!.message]);
    const replay = vi.fn(
      async (): Promise<{ ok: true }> => ({ ok: true })
    );
    const consumed = await handleWebhookRetryBatch(batch.batch, env, {
      replay,
      now: 11_000,
    });
    expect(consumed).toMatchObject({
      replayed: 1,
      skipped: 1,
      requeued: 0,
      deferred: 0,
    });
    expect(replay).toHaveBeenCalledTimes(1);
    expect(retry.sent).toHaveLength(1);
    expect(d1.captureRuns).toHaveLength(2);
    expect(d1.captureRuns[1]!.args[1]).toBe("queue_retry");
    expect(d1.captureRuns[1]!.args[8]).toBe("ok");

    const allEvidence = JSON.stringify({
      queue: retry.sent,
      dlq: dlq.sent,
      captures: d1.captureRuns,
      claims: [...d1.claimRows.entries()],
    });
    expect(allEvidence).not.toContain(PII);
    expect(allEvidence).not.toContain("raw_payload");
    expect(allEvidence).not.toContain("whsec_");
    expect(allEvidence).not.toContain("raw=secret");
  });
});

describe("Cron reconciliation and health snapshot", () => {
  type ReconcileStatement = {
    args: unknown[];
    bind(...args: unknown[]): ReconcileStatement;
    all<T = unknown>(): Promise<{
      success: true;
      meta: { changes: number };
      results: T[];
    }>;
    run(): Promise<{
      success: true;
      meta: { changes: number };
      results: unknown[];
    }>;
  };

  function makeReconcileD1(options: {
    total?: number;
    expired?: number;
    kinds?: Array<{ kind: string; count: number }>;
    changes?: number;
    claimChanges?: number;
    fail?: boolean;
  }): { db: unknown; runs: D1Run[] } {
    const runs: D1Run[] = [];
    const db = {
      prepare(sql: string): ReconcileStatement {
        const statement: ReconcileStatement = {
          args: [] as unknown[],
          bind(...args: unknown[]): ReconcileStatement {
            statement.args = args;
            return statement;
          },
          async all<T = unknown>(): Promise<{
            success: true;
            meta: { changes: number };
            results: T[];
          }> {
            if (options.fail) throw new Error("synthetic d1 failure");
            runs.push({ sql, args: statement.args });
            if (sql.includes("GROUP BY")) {
              return {
                success: true,
                meta: { changes: 0 },
                results: (options.kinds ?? []) as T[],
              };
            }
            if (sql.includes("expires_at <=")) {
              return {
                success: true,
                meta: { changes: 0 },
                results: [{ count: options.expired ?? 0 }] as T[],
              };
            }
            return {
              success: true,
              meta: { changes: 0 },
              results: [{ count: options.total ?? 0 }] as T[],
            };
          },
          async run(): Promise<{
            success: true;
            meta: { changes: number };
            results: unknown[];
          }> {
            if (options.fail) throw new Error("synthetic d1 failure");
            runs.push({ sql, args: statement.args });
            return {
              success: true,
              meta: {
                changes: sql.includes("worker_queue_claims")
                  ? options.claimChanges ?? 0
                  : options.changes ?? 0,
              },
              results: [],
            };
          },
        };
        return statement;
      },
    };
    return { db, runs };
  }

  it("does not call D1 unless cron is enabled, and never throws", async (): Promise<void> => {
    const d1 = makeReconcileD1({ total: 5 });
    const disabled = await runScheduledReconciliation(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_CRON_ENABLED: "false",
        WORKER_CAPTURE_DB: d1.db,
      } as unknown as Env,
      { scheduledTime: 7000, cron: "*/15 * * * *" },
      7000
    );
    expect(disabled).toMatchObject({ ran: false, reason: "disabled" });
    expect(d1.runs).toHaveLength(0);

    const missing = await runScheduledReconciliation(
      { WORKERS_PAID_ENABLED: "true", WORKERS_PAID_CRON_ENABLED: "true" } as Env,
      { scheduledTime: 7000, cron: "*/15 * * * *" },
      7000
    );
    expect(missing).toMatchObject({ ran: false, reason: "d1_not_configured" });

    const failing = await runScheduledReconciliation(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_CRON_ENABLED: "true",
        WORKER_CAPTURE_DB: makeReconcileD1({ fail: true }).db,
      } as unknown as Env,
      { scheduledTime: 7000, cron: "*/15 * * * *" },
      7000
    );
    expect(failing).toMatchObject({ ran: false, reason: "d1_error", healthy: false });
  });

  it("reports aggregates and only prunes expired rows when retention is enabled", async (): Promise<void> => {
    const d1 = makeReconcileD1({
      total: 5,
      expired: 2,
      kinds: [
        { kind: "queue_retry", count: 2 },
        { kind: "dead_letter", count: 1 },
      ],
      changes: 2,
    });
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CRON_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
    } as unknown as Env;
    const noRetention = await runScheduledReconciliation(
      env,
      { scheduledTime: 7000, cron: "*/15 * * * *" },
      5000
    );
    expect(noRetention).toMatchObject({
      ran: true,
      reason: "retention_disabled",
      totalCaptures: 5,
      expiredCaptures: 2,
      deletedExpired: 0,
      retryCaptures: 2,
      deadLetterCaptures: 1,
      reconciliationCaptures: 0,
      healthy: false,
    });
    expect(d1.runs.some((run): boolean => run.sql.startsWith("DELETE"))).toBe(false);

    const retentionD1 = makeReconcileD1({
      total: 4,
      expired: 2,
      kinds: [{ kind: "queue_retry", count: 1 }],
      changes: 2,
    });
    const withRetention = await runScheduledReconciliation(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_CRON_ENABLED: "true",
        WORKERS_PAID_RETENTION_ENABLED: "true",
        WORKER_CAPTURE_DB: retentionD1.db,
      } as unknown as Env,
      { scheduledTime: 7000, cron: "*/15 * * * *" },
      5000
    );
    expect(withRetention).toMatchObject({
      ran: true,
      deletedExpired: 2,
      healthy: true,
    });
    const deleteRun = retentionD1.runs.find((run): boolean =>
      run.sql.startsWith("DELETE")
    );
    expect(deleteRun?.args).toEqual([5000]);
  });

  it("prunes expired queue claims in bounded Cron batches when queues are enabled", async (): Promise<void> => {
    const d1 = makeReconcileD1({ total: 0, expired: 0, claimChanges: 7 });
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CRON_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
    } as unknown as Env;
    const result = await runScheduledReconciliation(
      env,
      { scheduledTime: 7000, cron: "*/15 * * * *" },
      5000
    );
    expect(result).toMatchObject({
      ran: true,
      deletedExpired: 0,
      deletedExpiredClaims: 7,
    });
    const claimDelete = d1.runs.find((run): boolean =>
      run.sql.includes("worker_queue_claims")
    );
    expect(claimDelete?.sql).toContain("LIMIT ?");
    expect(claimDelete?.args).toEqual([5000, 500]);
  });

  it("does not run queue-claim cleanup when queues are disabled", async (): Promise<void> => {
    const d1 = makeReconcileD1({ total: 0, expired: 0, claimChanges: 9 });
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CRON_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "false",
      WORKER_CAPTURE_DB: d1.db,
    } as unknown as Env;
    const result = await runScheduledReconciliation(
      env,
      { scheduledTime: 7000, cron: "*/15 * * * *" },
      5000
    );
    expect(result.deletedExpiredClaims).toBe(0);
    expect(
      d1.runs.some((run): boolean => run.sql.includes("worker_queue_claims"))
    ).toBe(false);
  });

  it("exposes only boolean/value health snapshot and leaves default health unchanged", async (): Promise<void> => {
    const defaultEnv = {} as Env;
    const snapshot = getPaidHealthSnapshot(defaultEnv);
    expect(snapshot).toEqual({
      enabled: false,
      features: {
        captures: false,
        queues: false,
        replay: false,
        cron: false,
        retention: false,
        dualWrite: false,
        cutover: false,
      },
      bindings: {
        captureDb: false,
        retryQueue: false,
        deadLetterQueue: false,
        retryStateDb: false,
      },
      captureRetentionDays: 14,
      queueMaxAttempts: 4,
    });

    const defaultResponse = await handleHealth(
      new Request("https://worker.test/health"),
      defaultEnv
    );
    const defaultBody = (await defaultResponse.json()) as Record<string, unknown>;
    expect(defaultBody.status).toBe("ok");
    expect(defaultBody).not.toHaveProperty("paidPrep");

    const enabledEnv = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CAPTURES_ENABLED: "true",
      WORKERS_PAID_QUEUE_MAX_ATTEMPTS: "6",
    } as Env;
    const enabledResponse = await handleHealth(
      new Request("https://worker.test/health"),
      enabledEnv
    );
    const enabledBody = (await enabledResponse.json()) as {
      paidPrep: ReturnType<typeof getPaidHealthSnapshot>;
    };
    expect(enabledBody.paidPrep.enabled).toBe(true);
    expect(enabledBody.paidPrep.features.captures).toBe(true);
    expect(enabledBody.paidPrep.features.queues).toBe(false);
    expect(enabledBody.paidPrep.queueMaxAttempts).toBe(6);
    expect(JSON.stringify(enabledBody.paidPrep)).not.toContain("SECRET");
    expect(JSON.stringify(enabledBody.paidPrep)).not.toContain("TOKEN");
  });
});

describe("Worker fetch prep hook isolation", () => {
  function headersToSortedArray(headers: Headers): Array<[string, string]> {
    const entries: Array<[string, string]> = [];
    headers.forEach((value: string, key: string): void => {
      entries.push([key, value]);
    });
    return entries.sort((a: [string, string], b: [string, string]): number =>
      a[0].localeCompare(b[0])
    );
  }

  function makeTestContext(): {
    ctx: ExecutionContext;
    waitUntilPromises: Promise<unknown>[];
  } {
    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>): void {
        waitUntilPromises.push(promise);
      },
      passThroughOnException(): void {
        // No-op for tests.
      },
    } as unknown as ExecutionContext;
    return { ctx, waitUntilPromises };
  }

  async function requestStripeWithoutSecret(
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    return worker.fetch(
      new Request("https://worker.test/webhooks/stripe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "synthetic-body",
      }),
      env,
      ctx
    );
  }

  const dailyPayload = JSON.stringify({
    type: "recording.ready-to-download",
    payload: {
      recording_id: "rec_synthetic_1",
      room_name: "room_synthetic_1",
      s3_key: "recordings/synthetic.mp4",
      duration: 60,
    },
  });

  function makeDailyRequest(): Request {
    return new Request("https://worker.test/webhooks/daily", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Webhook-Signature": "synthetic-signature-value",
        "X-Webhook-Timestamp": "1700000000",
      },
      body: dailyPayload,
    });
  }

  function makeDailyPaidEnv(): {
    env: Env;
    d1: FakeD1;
    retry: FakeQueue;
    dlq: FakeQueue;
  } {
    const d1 = makeFakeD1();
    const retry = makeFakeQueue();
    const dlq = makeFakeQueue();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WORKERS_PAID_REPLAY_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
      WEBHOOK_RETRY_QUEUE: retry.queue,
      WEBHOOK_DEAD_LETTER_QUEUE: dlq.queue,
      CONVEX_URL: "https://convex.synthetic.test",
    } as unknown as Env;
    return { env, d1, retry, dlq };
  }

  it("returns response without awaiting slow prep hooks and keeps bytes identical", async (): Promise<void> => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation((): void => {});
    try {
      const offCtx = makeTestContext();
      const offResponse = await requestStripeWithoutSecret({} as Env, offCtx.ctx);
      const [offText, offHeaders] = [await offResponse.text(), headersToSortedArray(offResponse.headers)];
      expect(offResponse.status).toBe(500);
      expect(offText).toBe(JSON.stringify({ error: "Webhook configuration error" }));

      let releaseHook: (() => void) | undefined;
      const hookGate = new Promise<void>((resolve): void => {
        releaseHook = resolve;
      });
      const blockingD1 = {
        prepare(): FakeD1Statement {
          let args: unknown[] = [];
          const statement: FakeD1Statement = {
            bind(...values: unknown[]): FakeD1Statement {
              args = values;
              return statement;
            },
            async run(): Promise<FakeD1Result<never>> {
              await hookGate;
              return {
                success: true,
                meta: { changes: 1 },
                results: [],
              };
            },
            async all<T = unknown>(): Promise<FakeD1Result<T>> {
              await hookGate;
              return { success: true, meta: { changes: 0 }, results: [] as T[] };
            },
          };
          void args;
          return statement;
        },
      };
      const onEnv = {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_CAPTURES_ENABLED: "true",
        WORKERS_PAID_QUEUES_ENABLED: "true",
        WORKERS_PAID_REPLAY_ENABLED: "true",
        WORKER_CAPTURE_DB: blockingD1,
        WEBHOOK_RETRY_QUEUE: makeFakeQueue().queue,
        WEBHOOK_DEAD_LETTER_QUEUE: makeFakeQueue().queue,
      } as unknown as Env;
      const onCtx = makeTestContext();
      let releasedByTimer = false;
      const timer = setTimeout((): void => {
        releasedByTimer = true;
        releaseHook?.();
      }, 150);
      try {
        const onResponse = await requestStripeWithoutSecret(onEnv, onCtx.ctx);
        clearTimeout(timer);
        expect(releasedByTimer).toBe(false);
        expect(onResponse.status).toBe(offResponse.status);
        expect(await onResponse.text()).toBe(offText);
        expect(headersToSortedArray(onResponse.headers)).toEqual(offHeaders);
        expect(onCtx.waitUntilPromises).toHaveLength(1);
        releaseHook?.();
        await Promise.all(onCtx.waitUntilPromises);
      } finally {
        clearTimeout(timer);
        releaseHook?.();
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("swallows throwing prep hooks and returns identical response bytes", async (): Promise<void> => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation((): void => {});
    try {
      const offCtx = makeTestContext();
      const offResponse = await requestStripeWithoutSecret({} as Env, offCtx.ctx);
      const offText = await offResponse.text();
      const offHeaders = headersToSortedArray(offResponse.headers);

      const throwingEnv = {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_CAPTURES_ENABLED: "true",
        WORKERS_PAID_QUEUES_ENABLED: "true",
        WORKERS_PAID_REPLAY_ENABLED: "true",
        get WORKER_CAPTURE_DB(): D1Database {
          throw new Error("synthetic hook failure");
        },
        get WEBHOOK_RETRY_QUEUE(): Queue<unknown> {
          throw new Error("synthetic queue hook failure");
        },
      } as unknown as Env;
      const onCtx = makeTestContext();
      const onResponse = await requestStripeWithoutSecret(throwingEnv, onCtx.ctx);
      expect(onResponse.status).toBe(offResponse.status);
      expect(await onResponse.text()).toBe(offText);
      expect(headersToSortedArray(onResponse.headers)).toEqual(offHeaders);
      expect(onCtx.waitUntilPromises).toHaveLength(1);
      await expect(Promise.all(onCtx.waitUntilPromises)).resolves.toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("excludes invalid Daily signatures from retries (Convex JSON error)", async (): Promise<void> => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation((): void => {});
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async (): Promise<Response> =>
            Response.json({
              status: "error",
              errorMessage: "Daily webhook signature verification failed",
            })
        )
      );
      const { env, d1, retry } = makeDailyPaidEnv();
      const ctx = makeTestContext();
      const response = await worker.fetch(makeDailyRequest(), env, ctx.ctx);
      expect(response.status).toBe(500);
      expect(await response.text()).toBe(
        JSON.stringify({ error: "Failed to persist recording" })
      );
      await Promise.all(ctx.waitUntilPromises);
      expect(retry.sent).toHaveLength(0);
      expect(d1.claimRows.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });

  it("excludes invalid Daily signatures from retries (Convex non-OK response)", async (): Promise<void> => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation((): void => {});
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async (): Promise<Response> =>
            new Response("Daily webhook signature verification failed", {
              status: 500,
            })
        )
      );
      const { env, d1, retry } = makeDailyPaidEnv();
      const ctx = makeTestContext();
      const response = await worker.fetch(makeDailyRequest(), env, ctx.ctx);
      expect(response.status).toBe(500);
      expect(await response.text()).toBe(
        JSON.stringify({ error: "Failed to persist recording" })
      );
      await Promise.all(ctx.waitUntilPromises);
      expect(retry.sent).toHaveLength(0);
      expect(d1.claimRows.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });

  it("still retries genuine downstream Daily 5xx failures", async (): Promise<void> => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation((): void => {});
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async (): Promise<Response> =>
            Response.json({
              status: "error",
              errorMessage: "Convex backend temporarily unavailable",
            })
        )
      );
      const { env, d1, retry } = makeDailyPaidEnv();
      const ctx = makeTestContext();
      const response = await worker.fetch(makeDailyRequest(), env, ctx.ctx);
      expect(response.status).toBe(500);
      expect(await response.text()).toBe(
        JSON.stringify({ error: "Failed to persist recording" })
      );
      await Promise.all(ctx.waitUntilPromises);
      expect(retry.sent).toHaveLength(1);
      const message = retry.sent[0]!.message as WebhookRetryMessage;
      expect(message).toMatchObject({
        version: 1,
        kind: "retry",
        provider: "daily",
        route: "/webhooks/daily",
        eventId: null,
        bodySha256: await sha256Hex(dailyPayload),
        status: 500,
        failureCode: "http_500",
        attempt: 1,
      });
      expect(message.idempotencyKey).toMatch(/^whretry:/);
      expect(d1.claimRows.size).toBe(1);
      expect(JSON.stringify(retry.sent)).not.toContain("synthetic-signature");
    } finally {
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });

  it("enqueues after a slow Daily handler with fresh claim timestamps and preserved firstFailedAt", async (): Promise<void> => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation((): void => {});
    let currentTime = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(
      (): number => currentTime
    );
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (): Promise<Response> => {
          currentTime += 70_000;
          return Response.json({
            status: "error",
            errorMessage: "Convex backend temporarily unavailable",
          });
        })
      );
      const { env, d1, retry } = makeDailyPaidEnv();
      const firstCtx = makeTestContext();
      const response = await worker.fetch(makeDailyRequest(), env, firstCtx.ctx);
      expect(response.status).toBe(500);
      await Promise.all(firstCtx.waitUntilPromises);
      expect(retry.sent).toHaveLength(1);
      const message = retry.sent[0]!.message as WebhookRetryMessage;
      expect(message.firstFailedAt).toBe(1_000_000);
      expect(message.lastFailedAt).toBe(1_070_000);
      const enqueueRun = d1.runs.find(
        (run): boolean =>
          run.sql.includes("INSERT OR IGNORE INTO worker_queue_claims") &&
          run.args[0] === `enqueue:${message.idempotencyKey}:1`
      );
      expect(enqueueRun?.args[2]).toBe(1_070_000);
      expect(enqueueRun?.args[1]).toBe(
        1_070_000 + RETRY_ENQUEUE_CLAIM_LEASE_SECONDS * 1000
      );

      const retryCtx = makeTestContext();
      const duplicateResponse = await worker.fetch(
        makeDailyRequest(),
        env,
        retryCtx.ctx
      );
      expect(duplicateResponse.status).toBe(500);
      await Promise.all(retryCtx.waitUntilPromises);
      expect(retry.sent).toHaveLength(1);
    } finally {
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
      errorSpy.mockRestore();
    }
  });
});
