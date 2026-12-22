import { describe, expect, it, vi } from "vitest";
import type { Env } from "../env";
import { handleHealth } from "../../routes/health";
import {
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
import {
  isPaidFeatureEnabled,
  isPaidMasterEnabled,
} from "./flags";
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
  shouldRetryWebhookFailure,
  type RetryBatchLike,
  type SafeWebhookDelivery,
  type WebhookRetryMessage,
} from "./webhook-queues";

const PII = "student@example.com";
const RAW_PAYLOAD = `{"payer_email":"${PII}","raw_payload":"synthetic-signature-whsec_test"}`;

type D1Run = { sql: string; args: unknown[] };

function makeFakeD1(
  options: {
    changes?: number;
    fail?: boolean;
  } = {}
): { db: unknown; runs: D1Run[] } {
  const runs: D1Run[] = [];
  const db = {
    prepare(sql: string) {
      const statement = {
        args: [] as unknown[],
        bind(...args: unknown[]) {
          statement.args = args;
          return statement;
        },
        async run() {
          if (options.fail) throw new Error("synthetic d1 failure");
          runs.push({ sql, args: statement.args });
          return {
            success: true,
            meta: { changes: options.changes ?? 1 },
            results: [],
          };
        },
        async all() {
          if (options.fail) throw new Error("synthetic d1 failure");
          runs.push({ sql, args: statement.args });
          return { success: true, meta: { changes: 0 }, results: [] };
        },
      };
      return statement;
    },
  };
  return { db, runs };
}

function makeFakeQueue(config: { fail?: boolean } = {}): {
  sent: Array<{ message: unknown; options?: { delaySeconds?: number } }>;
  queue: { send(message: unknown, options?: { delaySeconds?: number }): Promise<unknown> };
} {
  const sent: Array<{ message: unknown; options?: { delaySeconds?: number } }> = [];
  return {
    sent,
    queue: {
      async send(message: unknown, options?: { delaySeconds?: number }) {
        if (config.fail) throw new Error("synthetic queue failure");
        sent.push({ message, ...(options ? { options } : {}) });
        return { success: true };
      },
    },
  };
}

function makeFakeKV(): {
  store: Map<string, string>;
  calls: string[];
  kv: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
    delete(key: string): Promise<void>;
  };
} {
  const store = new Map<string, string>();
  const calls: string[] = [];
  return {
    store,
    calls,
    kv: {
      async get(key: string) {
        calls.push(`get:${key}`);
        return store.get(key) ?? null;
      },
      async put(key: string, value: string) {
        calls.push(`put:${key}`);
        store.set(key, value);
      },
      async delete(key: string) {
        calls.push(`del:${key}`);
        store.delete(key);
      },
    },
  };
}

function makeBatch(bodies: unknown[]): {
  batch: RetryBatchLike;
  acked: number[];
  retried: number[];
} {
  const acked: number[] = [];
  const retried: number[] = [];
  const messages = bodies.map((body, index) => ({
    body,
    ack() {
      acked.push(index);
    },
    retry() {
      retried.push(index);
    },
  }));
  return { batch: { messages }, acked, retried };
}

const bodyHash = "a".repeat(64);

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

describe("Workers Paid prep flags and retention clamps", () => {
  it("defaults closed and requires both master and feature flags", () => {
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
  });

  it("clamps capture retention and queue attempts", () => {
    expect(getCaptureRetentionDays({} as Env)).toBe(14);
    expect(getCaptureRetentionDays({ WORKERS_PAID_CAPTURE_RETENTION_DAYS: "999" } as Env)).toBe(30);
    expect(getCaptureRetentionDays({ WORKERS_PAID_CAPTURE_RETENTION_DAYS: "-5" } as Env)).toBe(1);
    expect(getCaptureRetentionDays({ WORKERS_PAID_CAPTURE_RETENTION_DAYS: "abc" } as Env)).toBe(14);
    expect(getWebhookRetryMaxAttempts({} as Env)).toBe(4);
    expect(getWebhookRetryMaxAttempts({ WORKERS_PAID_QUEUE_MAX_ATTEMPTS: "99" } as Env)).toBe(8);
    expect(getWebhookRetryMaxAttempts({ WORKERS_PAID_QUEUE_MAX_ATTEMPTS: "0" } as Env)).toBe(1);
  });
});

describe("privacy-safe D1 capture prep", () => {
  it("normalizes routes/fields and never carries raw payload or PII", async () => {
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

  it("never touches D1 when disabled or unconfigured", async () => {
    const { db, runs } = makeFakeD1();
    const disabled = await recordWorkerCapture(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_CAPTURES_ENABLED: "false",
        WORKER_CAPTURE_DB: db,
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
    expect(runs).toHaveLength(0);
  });

  it("inserts only sanitized metadata and dedupes duplicate rows", async () => {
    const { db, runs } = makeFakeD1({ changes: 1 });
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CAPTURES_ENABLED: "true",
      WORKER_CAPTURE_DB: db,
    } as unknown as Env;

    const first = await recordWorkerCapture(
      env,
      {
        kind: "request",
        route: "/webhooks/stripe?raw=secret",
        provider: "stripe",
        method: "POST",
        eventId: "evt_safe_1",
        bodySha256: bodyHash,
        status: 500,
        durationMs: 12,
        attempt: 1,
      },
      5000
    );
    expect(first).toEqual({ recorded: true });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.sql).toContain("INSERT OR IGNORE INTO worker_captures");
    expect(runs[0]!.args).toHaveLength(15);
    expect(runs[0]!.args[2]).toBe("/webhooks/stripe");
    expect(runs[0]!.args[6]).toBe(bodyHash);
    expect(runs[0]!.args[14]).toBe(5000);
    const serialized = JSON.stringify(runs[0]!.args);
    expect(serialized).not.toContain(RAW_PAYLOAD);
    expect(serialized).not.toContain(PII);
    expect(serialized).not.toContain("raw=secret");

    const duplicateD1 = makeFakeD1({ changes: 0 });
    const duplicate = await recordWorkerCapture(
      { ...env, WORKER_CAPTURE_DB: duplicateD1.db } as unknown as Env,
      { route: "/webhooks/stripe", provider: "stripe", eventId: "evt_safe_1" }
    );
    expect(duplicate).toEqual({ recorded: false, duplicate: true });
  });

  it("swallows D1 failures without throwing into webhook handling", async () => {
    const { db } = makeFakeD1({ fail: true });
    const result = await recordWorkerCapture(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_CAPTURES_ENABLED: "true",
        WORKER_CAPTURE_DB: db,
      } as unknown as Env,
      { route: "/webhooks/stripe", provider: "stripe", status: 200 }
    );
    expect(result).toEqual({ recorded: false, reason: "d1_error" });
  });

  it("hashes webhook bodies without retaining the body and ignores oversized bodies", async () => {
    const { db, runs } = makeFakeD1();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CAPTURES_ENABLED: "true",
      WORKER_CAPTURE_DB: db,
    } as unknown as Env;

    const request = new Request("https://worker.test/webhooks/paypal?token=query-secret", {
      method: "POST",
      body: RAW_PAYLOAD,
    });
    const pending = await beginRequestCapture(env, request, 1000);
    expect(pending).not.toBeNull();
    expect(pending?.route).toBe("/webhooks/paypal");
    expect(pending?.bodySha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(pending)).not.toContain(PII);
    expect(JSON.stringify(pending)).not.toContain("synthetic-signature");

    const response = Response.json({ received: true, eventId: "evt_safe_1" });
    const eventId = await extractSafeEventId(response);
    expect(eventId).toBe("evt_safe_1");
    const result = await finishRequestCapture(env, pending!, response, eventId, 1020);
    expect(result).toEqual({ recorded: true });
    expect(runs).toHaveLength(1);
    expect(JSON.stringify(runs[0]!.args)).not.toContain(PII);
    expect(JSON.stringify(runs[0]!.args)).not.toContain("query-secret");

    const sharedPending = await beginRequestCapture(
      env,
      new Request("https://worker.test/shared/token-value?x=1", { method: "GET" }),
      2000
    );
    expect(sharedPending?.route).toBe("/shared/:token");
    expect(sharedPending?.bodySha256).toBeNull();

    const oversized = new Request("https://worker.test/webhooks/stripe", {
      method: "POST",
      body: "x".repeat(64 * 1024 + 1),
    });
    const oversizedPending = await beginRequestCapture(env, oversized, 3000);
    expect(oversizedPending?.bodySha256).toBeNull();
  });

  it("classifies retryable statuses and safe event ids", async () => {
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
  it("is default-off and makes no queue/KV calls when disabled", async () => {
    const retry = makeFakeQueue();
    const state = makeFakeKV();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "false",
      WEBHOOK_RETRY_QUEUE: retry.queue,
      WEBHOOK_RETRY_STATE_KV: state.kv,
    } as unknown as Env;
    const result = await enqueueWebhookRetry(env, {
      provider: "stripe",
      route: "/webhooks/stripe",
      eventId: "evt_safe_1",
      bodySha256: bodyHash,
      status: 502,
    });
    expect(result).toEqual({ enqueued: false, reason: "disabled" });
    expect(retry.sent).toHaveLength(0);
    expect(state.calls).toHaveLength(0);

    const batch = makeBatch([await buildRetryMessage()]);
    const consumed = await handleWebhookRetryBatch(batch.batch, env, {
      replay: async () => ({ ok: true }),
      stateStore: state.kv,
    });
    expect(consumed.skipped).toBe(1);
    expect(consumed.reason).toBe("disabled");
    expect(batch.acked).toEqual([0]);
  });

  it("computes bounded exponential backoff and retryable decisions", () => {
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

  it("enqueues sanitized retry messages with idempotency and never retries 4xx/invalid signatures", async () => {
    const retry = makeFakeQueue();
    const state = makeFakeKV();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WEBHOOK_RETRY_QUEUE: retry.queue,
      WEBHOOK_RETRY_STATE_KV: state.kv,
    } as unknown as Env;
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

  it("fails closed on missing queue/state and queue send errors", async () => {
    const missingQueue = await enqueueWebhookRetry(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_QUEUES_ENABLED: "true",
      } as Env,
      { provider: "stripe", route: "/webhooks/stripe", bodySha256: bodyHash, status: 502 }
    );
    expect(missingQueue).toEqual({ enqueued: false, reason: "queue_not_configured" });

    const failingQueue = makeFakeQueue({ fail: true });
    const state = makeFakeKV();
    const sendFailed = await enqueueWebhookRetry(
      {
        WORKERS_PAID_ENABLED: "true",
        WORKERS_PAID_QUEUES_ENABLED: "true",
        WEBHOOK_RETRY_QUEUE: failingQueue.queue,
        WEBHOOK_RETRY_STATE_KV: state.kv,
      } as unknown as Env,
      {
        provider: "stripe",
        route: "/webhooks/stripe",
        bodySha256: bodyHash,
        status: 502,
      },
      { now: 1000 }
    );
    expect(sendFailed).toEqual({ enqueued: false, reason: "queue_send_error" });
    expect(state.calls.some((call) => call.startsWith("put:"))).toBe(false);
  });

  it("replays once, requeues retryable failures with backoff, and dead-letters after max attempts", async () => {
    const retry = makeFakeQueue();
    const dlq = makeFakeQueue();
    const state = makeFakeKV();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WEBHOOK_RETRY_QUEUE: retry.queue,
      WEBHOOK_DEAD_LETTER_QUEUE: dlq.queue,
    } as unknown as Env;

    const message = await buildRetryMessage();
    let seenDelivery: Record<string, unknown> | null = null;
    const replayOk = vi.fn(async (delivery: SafeWebhookDelivery) => {
      seenDelivery = delivery as unknown as Record<string, unknown>;
      return { ok: true };
    });
    const batch = makeBatch([message, message]);
    const consumed = await handleWebhookRetryBatch(batch.batch, env, {
      stateStore: state.kv,
      replay: replayOk,
      now: 20_000,
    });
    expect(consumed).toMatchObject({
      processed: 2,
      replayed: 1,
      requeued: 0,
      deadLettered: 0,
      skipped: 1,
    });
    expect(replayOk).toHaveBeenCalledTimes(1);
    expect(seenDelivery).not.toBeNull();
    expect(seenDelivery).not.toHaveProperty("version");
    expect(seenDelivery).not.toHaveProperty("kind");
    expect(JSON.stringify(seenDelivery)).not.toContain(PII);
    expect(batch.acked).toEqual([0, 1]);

    const retryBatch = makeBatch([message]);
    const replayRetry = vi.fn(async () => ({ ok: false, retryable: true }));
    const retried = await handleWebhookRetryBatch(retryBatch.batch, env, {
      stateStore: makeFakeKV().kv,
      replay: replayRetry,
      now: 21_000,
    });
    expect(retried).toMatchObject({ requeued: 1, replayed: 0, deadLettered: 0 });
    expect(retryBatch.acked).toEqual([0]);
    expect(retry.sent).toHaveLength(1);
    const nextMessage = retry.sent[0]!.message as WebhookRetryMessage;
    expect(nextMessage.attempt).toBe(2);
    expect(nextMessage.kind).toBe("retry");
    expect(retry.sent[0]!.options?.delaySeconds).toBe(120);

    const maxMessage = await buildRetryMessage({ attempt: 4 });
    const dlqBatch = makeBatch([maxMessage]);
    const deadLettered = await handleWebhookRetryBatch(dlqBatch.batch, env, {
      stateStore: makeFakeKV().kv,
      replay: async () => ({ ok: false, retryable: true }),
      now: 22_000,
    });
    expect(deadLettered).toMatchObject({
      replayed: 0,
      requeued: 0,
      deadLettered: 1,
      skipped: 0,
    });
    expect(dlq.sent).toHaveLength(1);
    const dead = dlq.sent[0]!.message as WebhookRetryMessage;
    expect(dead.kind).toBe("dead_letter");
    expect(dead.attempt).toBe(4);
    expect(dlqBatch.acked).toEqual([0]);

    const noAutoReplay = vi.fn(async () => ({ ok: true }));
    const deadBatch = makeBatch([dead]);
    const skippedDead = await handleWebhookRetryBatch(deadBatch.batch, env, {
      stateStore: makeFakeKV().kv,
      replay: noAutoReplay,
      now: 23_000,
    });
    expect(skippedDead).toMatchObject({ replayed: 0, skipped: 1 });
    expect(noAutoReplay).not.toHaveBeenCalled();
    expect(deadBatch.acked).toEqual([0]);
  });

  it("dead-letters non-retryable replay failures and retries on queue send failure", async () => {
    const dlq = makeFakeQueue();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WEBHOOK_DEAD_LETTER_QUEUE: dlq.queue,
    } as unknown as Env;
    const message = await buildRetryMessage();
    const batch = makeBatch([message]);
    const result = await handleWebhookRetryBatch(batch.batch, env, {
      stateStore: makeFakeKV().kv,
      replay: async () => ({ ok: false, retryable: false }),
      now: 30_000,
    });
    expect(result).toMatchObject({ deadLettered: 1, requeued: 0, replayed: 0 });
    expect(dlq.sent).toHaveLength(1);
    expect((dlq.sent[0]!.message as WebhookRetryMessage).kind).toBe("dead_letter");

    const failingRetry = makeFakeQueue({ fail: true });
    const state = makeFakeKV();
    const retryEnv = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WEBHOOK_RETRY_QUEUE: failingRetry.queue,
    } as unknown as Env;
    const retryBatch = makeBatch([message]);
    const failedSend = await handleWebhookRetryBatch(retryBatch.batch, retryEnv, {
      stateStore: state.kv,
      replay: async () => ({ ok: false, retryable: true }),
      now: 31_000,
    });
    expect(failedSend).toMatchObject({ requeued: 0, skipped: 1 });
    expect(retryBatch.retried).toEqual([0]);
    expect(retryBatch.acked).toEqual([]);
    expect(state.store.size).toBe(0);
  });

  it("fails closed without a replay adapter or state store", async () => {
    const noStoreEnv = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
    } as unknown as Env;
    const noStoreBatch = makeBatch([await buildRetryMessage()]);
    const noStore = await handleWebhookRetryBatch(noStoreBatch.batch, noStoreEnv, {
      replay: async () => ({ ok: true }),
    });
    expect(noStore).toMatchObject({
      skipped: 1,
      reason: "state_store_not_configured",
    });
    expect(noStoreBatch.acked).toEqual([0]);

    const noReplayEnv = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WEBHOOK_RETRY_STATE_KV: makeFakeKV().kv,
    } as unknown as Env;
    const noReplayBatch = makeBatch([await buildRetryMessage()]);
    const noReplay = await handleWebhookRetryBatch(noReplayBatch.batch, noReplayEnv);
    expect(noReplay).toMatchObject({
      skipped: 1,
      reason: "replay_adapter_not_configured",
    });
    expect(noReplayBatch.acked).toEqual([0]);
  });

  it("proves synthetic dual-write: capture + queue metadata only, no duplicates", async () => {
    const d1 = makeFakeD1({ changes: 1 });
    const retry = makeFakeQueue();
    const dlq = makeFakeQueue();
    const state = makeFakeKV();
    const env = {
      WORKERS_PAID_ENABLED: "true",
      WORKERS_PAID_CAPTURES_ENABLED: "true",
      WORKERS_PAID_QUEUES_ENABLED: "true",
      WORKER_CAPTURE_DB: d1.db,
      WEBHOOK_RETRY_QUEUE: retry.queue,
      WEBHOOK_DEAD_LETTER_QUEUE: dlq.queue,
      WEBHOOK_RETRY_STATE_KV: state.kv,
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
    expect(d1.runs).toHaveLength(1);
    expect(d1.runs[0]!.args[1]).toBe("queue_retry");

    const batch = makeBatch([retry.sent[0]!.message, retry.sent[0]!.message]);
    const replay = vi.fn(async () => ({ ok: true }));
    const consumed = await handleWebhookRetryBatch(batch.batch, env, {
      replay,
      now: 11_000,
    });
    expect(consumed).toMatchObject({ replayed: 1, skipped: 1, requeued: 0 });
    expect(replay).toHaveBeenCalledTimes(1);
    expect(retry.sent).toHaveLength(1);
    expect(d1.runs).toHaveLength(2);
    expect(d1.runs[1]!.args[1]).toBe("queue_retry");
    expect(d1.runs[1]!.args[8]).toBe("ok");

    const allEvidence = JSON.stringify({
      queue: retry.sent,
      dlq: dlq.sent,
      d1: d1.runs,
      kv: [...state.store.entries()],
    });
    expect(allEvidence).not.toContain(PII);
    expect(allEvidence).not.toContain("raw_payload");
    expect(allEvidence).not.toContain("whsec_");
    expect(allEvidence).not.toContain("raw=secret");
  });
});

describe("Cron reconciliation and health snapshot", () => {
  function makeReconcileD1(options: {
    total?: number;
    expired?: number;
    kinds?: Array<{ kind: string; count: number }>;
    changes?: number;
    fail?: boolean;
  }): { db: unknown; runs: D1Run[] } {
    const runs: D1Run[] = [];
    const db = {
      prepare(sql: string) {
        const statement = {
          args: [] as unknown[],
          bind(...args: unknown[]) {
            statement.args = args;
            return statement;
          },
          async all() {
            if (options.fail) throw new Error("synthetic d1 failure");
            runs.push({ sql, args: statement.args });
            if (sql.includes("GROUP BY")) {
              return { success: true, meta: { changes: 0 }, results: options.kinds ?? [] };
            }
            if (sql.includes("expires_at <=")) {
              return {
                success: true,
                meta: { changes: 0 },
                results: [{ count: options.expired ?? 0 }],
              };
            }
            return {
              success: true,
              meta: { changes: 0 },
              results: [{ count: options.total ?? 0 }],
            };
          },
          async run() {
            if (options.fail) throw new Error("synthetic d1 failure");
            runs.push({ sql, args: statement.args });
            return { success: true, meta: { changes: options.changes ?? 0 }, results: [] };
          },
        };
        return statement;
      },
    };
    return { db, runs };
  }

  it("does not call D1 unless cron is enabled, and never throws", async () => {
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

  it("reports aggregates and only prunes expired rows when retention is enabled", async () => {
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
    expect(d1.runs.some((run) => run.sql.startsWith("DELETE"))).toBe(false);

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
    const deleteRun = retentionD1.runs.find((run) => run.sql.startsWith("DELETE"));
    expect(deleteRun?.args).toEqual([5000]);
  });

  it("exposes only boolean/value health snapshot and leaves default health unchanged", async () => {
    const defaultEnv = {} as Env;
    const snapshot = getPaidHealthSnapshot(defaultEnv);
    expect(snapshot).toEqual({
      enabled: false,
      features: {
        captures: false,
        queues: false,
        cron: false,
        retention: false,
        dualWrite: false,
        cutover: false,
      },
      bindings: {
        captureDb: false,
        retryQueue: false,
        deadLetterQueue: false,
        retryStateKv: false,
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
