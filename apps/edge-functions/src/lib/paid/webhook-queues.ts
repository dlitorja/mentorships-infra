import type { Env } from "../env";
import {
  isRetryableHttpStatus,
  normalizeCaptureRoute,
  recordWorkerCapture,
  resolveWorkerRoute,
  sha256Hex,
} from "./captures";
import { isPaidFeatureEnabled } from "./flags";

/**
 * Cloudflare Queues webhook retry/dead-letter scaffolding (staging prep).
 *
 * Default-off: requires WORKERS_PAID_ENABLED=true,
 * WORKERS_PAID_QUEUES_ENABLED=true, WORKERS_PAID_REPLAY_ENABLED=true (an
 * explicit approved-replay-adapter gate), approved retry/DLQ queue bindings,
 * and an approved D1 state binding. No raw webhook payload, signature, token,
 * or PII is carried in messages.
 *
 * Dedupe and processed markers use atomic D1 claim rows (INSERT OR IGNORE /
 * conditional lease takeover) instead of non-atomic KV get-then-put. An
 * in-flight claim has a short lease that expires after interruption; completed
 * markers are only written after replay or a durable queue handoff succeeds.
 *
 * Retryable downstream failures only; invalid signatures, validation errors,
 * 4xx responses, and 2xx responses are never enqueued. Bounded attempts and
 * exponential backoff; after max attempts the message moves to a separate
 * dead-letter queue and is never automatically replayed.
 */

export const WEBHOOK_RETRY_MESSAGE_VERSION = 1;
export const DEFAULT_WEBHOOK_RETRY_MAX_ATTEMPTS = 4;
export const MIN_WEBHOOK_RETRY_MAX_ATTEMPTS = 1;
export const MAX_WEBHOOK_RETRY_MAX_ATTEMPTS = 8;
export const RETRY_BACKOFF_BASE_SECONDS = 60;
export const MAX_RETRY_BACKOFF_SECONDS = 3600;
export const RETRY_STATE_TTL_SECONDS = 24 * 60 * 60;
export const RETRY_CLAIM_LEASE_SECONDS = 120;
export const RETRY_ENQUEUE_CLAIM_LEASE_SECONDS = 60;

export type WebhookRetryProvider = "stripe" | "paypal" | "daily";

const RETRY_PROVIDERS: ReadonlySet<string> = new Set<WebhookRetryProvider>([
  "stripe",
  "paypal",
  "daily",
]);

const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,160}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const FAILURE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const RETRYABLE_FAILURE_CODES = new Set([
  "network_error",
  "timeout",
  "dns_error",
  "connection_error",
  "downstream_unavailable",
  "http_408",
  "http_429",
  "http_5xx",
]);
const NON_RETRYABLE_FAILURE_CODES = new Set([
  "invalid_signature",
  "validation_error",
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "http_400",
  "http_401",
  "http_403",
  "http_404",
  "http_422",
]);

export type WebhookRetryMessage = {
  version: 1;
  kind: "retry" | "dead_letter";
  provider: WebhookRetryProvider;
  route: string;
  eventId: string | null;
  bodySha256: string | null;
  idempotencyKey: string;
  status: number | null;
  failureCode: string | null;
  attempt: number;
  firstFailedAt: number;
  lastFailedAt: number;
};

export type WebhookFailureInput = {
  provider?: unknown;
  route?: unknown;
  eventId?: unknown;
  bodySha256?: unknown;
  status?: unknown;
  failureCode?: unknown;
  attempt?: unknown;
  now?: unknown;
  firstFailedAt?: unknown;
};

export type SafeWebhookDelivery = Omit<
  WebhookRetryMessage,
  "version" | "kind"
>;

export type WebhookReplayFn = (
  delivery: SafeWebhookDelivery
) => Promise<{ ok: boolean; retryable?: boolean }> | { ok: boolean; retryable?: boolean };

export type WebhookRetryClaimResult = "claimed" | "active" | "completed";

/**
 * Store contract needed for once-only producer/consumer coordination. `claim`
 * must be a single atomic operation (D1 unique-key claim in production), and
 * an expired in-flight lease must be reclaimable after interruption.
 */
export type WebhookRetryStateStore = {
  claim(
    key: string,
    now: number,
    leaseSeconds: number
  ): Promise<WebhookRetryClaimResult>;
  complete(key: string, now: number, ttlSeconds: number): Promise<void>;
  release(key: string): Promise<void>;
};

export type WebhookRetryQueueLike = {
  send(
    message: WebhookRetryMessage,
    options?: { delaySeconds?: number }
  ): Promise<unknown>;
};

export type RetryMessageLike = {
  body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};

export type RetryBatchLike = {
  messages: readonly RetryMessageLike[];
};

export type WebhookQueueDeps = {
  queue?: WebhookRetryQueueLike;
  deadLetterQueue?: WebhookRetryQueueLike;
  stateStore?: WebhookRetryStateStore;
  maxAttempts?: number;
  now?: number;
  /** Injectable clock for tests that advance time between batch messages. */
  clock?: () => number;
};

function readNow(deps: WebhookQueueDeps): number {
  if (deps.clock) return deps.clock();
  return deps.now ?? Date.now();
}

export type WebhookEnqueueResult = {
  enqueued: boolean;
  duplicate?: boolean;
  reason?: string;
  message?: WebhookRetryMessage;
  delaySeconds?: number;
};

export type WebhookRetryBatchResult = {
  processed: number;
  replayed: number;
  requeued: number;
  deadLettered: number;
  skipped: number;
  deferred: number;
  reason?: string;
};

const CLAIM_INSERT_SQL = `INSERT OR IGNORE INTO worker_queue_claims (
  claim_key, status, lease_expires_at, updated_at
) VALUES (?, 'inflight', ?, ?)`;

const CLAIM_TAKEOVER_SQL = `UPDATE worker_queue_claims
  SET status = 'inflight', lease_expires_at = ?, updated_at = ?
  WHERE claim_key = ? AND lease_expires_at <= ?`;

const CLAIM_STATUS_SQL = `SELECT status FROM worker_queue_claims WHERE claim_key = ?`;

const CLAIM_COMPLETE_SQL = `INSERT INTO worker_queue_claims (
  claim_key, status, lease_expires_at, updated_at
) VALUES (?, 'completed', ?, ?)
ON CONFLICT(claim_key) DO UPDATE SET
  status = 'completed',
  lease_expires_at = excluded.lease_expires_at,
  updated_at = excluded.updated_at`;

const CLAIM_RELEASE_SQL = `DELETE FROM worker_queue_claims WHERE claim_key = ?`;

/**
 * Atomic D1-backed claim store. Uses the approved `WORKER_CAPTURE_DB` binding
 * so no new live resource/ID is required beyond the prep D1 database.
 */
export function createD1RetryStateStore(
  db: D1Database
): WebhookRetryStateStore {
  return {
    async claim(
      key: string,
      now: number,
      leaseSeconds: number
    ): Promise<WebhookRetryClaimResult> {
      const leaseExpiresAt =
        now + Math.max(1, Math.floor(leaseSeconds)) * 1000;
      const inserted = await db
        .prepare(CLAIM_INSERT_SQL)
        .bind(key, leaseExpiresAt, now)
        .run();
      if (inserted.meta.changes > 0) return "claimed";

      const takenOver = await db
        .prepare(CLAIM_TAKEOVER_SQL)
        .bind(leaseExpiresAt, now, key, now)
        .run();
      if (takenOver.meta.changes > 0) return "claimed";

      const statusResult = await db
        .prepare(CLAIM_STATUS_SQL)
        .bind(key)
        .all<{ status?: unknown }>();
      return statusResult.results?.[0]?.status === "completed"
        ? "completed"
        : "active";
    },

    async complete(
      key: string,
      now: number,
      ttlSeconds: number
    ): Promise<void> {
      const expiresAt = now + Math.max(1, Math.floor(ttlSeconds)) * 1000;
      await db
        .prepare(CLAIM_COMPLETE_SQL)
        .bind(key, expiresAt, now)
        .run();
    },

    async release(key: string): Promise<void> {
      await db.prepare(CLAIM_RELEASE_SQL).bind(key).run();
    },
  };
}

function normalizeProvider(value: unknown): WebhookRetryProvider | null {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  return RETRY_PROVIDERS.has(lower) ? (lower as WebhookRetryProvider) : null;
}

function cleanEventId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_TOKEN.test(trimmed)) return null;
  if (/^(?:null|undefined|unknown|placeholder|redacted)$/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function cleanBodySha(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  return SHA256_HEX.test(lower) ? lower : null;
}

function cleanStatus(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value >= 0 && value <= 599 ? value : null;
}

function cleanFailureCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed && FAILURE_CODE.test(trimmed) ? trimmed : null;
}

function clampAttempt(value: unknown, fallback: number = 1): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(9999, Math.max(1, Math.floor(value)));
}

export function getWebhookRetryMaxAttempts(
  env: Env,
  override?: number
): number {
  const candidate =
    typeof override === "number" && Number.isFinite(override)
      ? Math.floor(override)
      : Number(env.WORKERS_PAID_QUEUE_MAX_ATTEMPTS);
  if (!Number.isFinite(candidate)) return DEFAULT_WEBHOOK_RETRY_MAX_ATTEMPTS;
  return Math.min(
    MAX_WEBHOOK_RETRY_MAX_ATTEMPTS,
    Math.max(MIN_WEBHOOK_RETRY_MAX_ATTEMPTS, candidate)
  );
}

/** Deterministic exponential backoff, in seconds, capped at 1 hour. */
export function computeRetryDelaySeconds(attempt: number): number {
  const safeAttempt = clampAttempt(attempt, 1);
  return Math.min(
    MAX_RETRY_BACKOFF_SECONDS,
    RETRY_BACKOFF_BASE_SECONDS * 2 ** (safeAttempt - 1)
  );
}

export function shouldRetryWebhookFailure(
  input: Pick<WebhookFailureInput, "status" | "failureCode">
): boolean {
  const status = cleanStatus(input.status);
  if (status !== null) {
    if (isRetryableHttpStatus(status)) return true;
    if (status >= 400 && status < 500) return false;
    if (status >= 200 && status < 400) return false;
  }
  const failureCode = cleanFailureCode(input.failureCode);
  if (!failureCode) return false;
  if (NON_RETRYABLE_FAILURE_CODES.has(failureCode)) return false;
  return RETRYABLE_FAILURE_CODES.has(failureCode);
}

export async function buildWebhookRetryMessage(
  input: WebhookFailureInput,
  now: number = Date.now()
): Promise<WebhookRetryMessage | null> {
  const provider = normalizeProvider(input.provider);
  if (!provider) return null;

  const routeInfo = resolveWorkerRoute(normalizeCaptureRoute(input.route));
  if (
    !routeInfo.webhook ||
    !routeInfo.queueEligible ||
    routeInfo.provider !== provider
  ) {
    return null;
  }
  if (!shouldRetryWebhookFailure(input)) return null;

  const eventId = cleanEventId(input.eventId);
  const bodySha256 = cleanBodySha(input.bodySha256);
  if (!eventId && !bodySha256) return null;

  const status = cleanStatus(input.status);
  const failureCode =
    cleanFailureCode(input.failureCode) ??
    (status !== null ? `http_${status}` : null);
  const attempt = clampAttempt(input.attempt, 1);
  const firstFailedAt =
    typeof input.firstFailedAt === "number" &&
    Number.isFinite(input.firstFailedAt) &&
    input.firstFailedAt >= 0
      ? Math.floor(input.firstFailedAt)
      : now;
  const idempotencyKey = `whretry:${await sha256Hex(
    [provider, routeInfo.route, eventId ?? "", bodySha256 ?? ""].join("|")
  )}`;

  return {
    version: WEBHOOK_RETRY_MESSAGE_VERSION,
    kind: "retry",
    provider,
    route: routeInfo.route,
    eventId,
    bodySha256,
    idempotencyKey: idempotencyKey.slice(0, 160),
    status,
    failureCode,
    attempt,
    firstFailedAt,
    lastFailedAt: now,
  };
}

function resolveStateStore(
  env: Env,
  deps: WebhookQueueDeps
): WebhookRetryStateStore | null {
  if (deps.stateStore) return deps.stateStore;
  if (env.WORKER_CAPTURE_DB) {
    return createD1RetryStateStore(env.WORKER_CAPTURE_DB);
  }
  return null;
}

async function releaseClaimBestEffort(
  store: WebhookRetryStateStore,
  key: string
): Promise<void> {
  try {
    await store.release(key);
  } catch {
    // The short in-flight lease will expire and allow a later takeover.
  }
}

async function completeClaim(
  store: WebhookRetryStateStore,
  key: string,
  now: number
): Promise<boolean> {
  try {
    await store.complete(key, now, RETRY_STATE_TTL_SECONDS);
    return true;
  } catch {
    return false;
  }
}

function retryDelivery(item: RetryMessageLike): void {
  // Delay redelivery long enough for an interrupted in-flight lease to expire
  // instead of spinning immediately until Cloudflare max_retries is hit.
  item.retry({ delaySeconds: RETRY_CLAIM_LEASE_SECONDS });
}

/** Producer: enqueues only retryable downstream failures, default-off/deduped. */
export async function enqueueWebhookRetry(
  env: Env,
  input: WebhookFailureInput,
  deps: WebhookQueueDeps = {}
): Promise<WebhookEnqueueResult> {
  if (!isPaidFeatureEnabled(env, "queues")) {
    return { enqueued: false, reason: "disabled" };
  }
  if (!shouldRetryWebhookFailure(input)) {
    return { enqueued: false, reason: "not_retryable" };
  }
  const queue = deps.queue ?? env.WEBHOOK_RETRY_QUEUE;
  if (!queue) return { enqueued: false, reason: "queue_not_configured" };
  if (!isPaidFeatureEnabled(env, "replay")) {
    return { enqueued: false, reason: "replay_adapter_not_approved" };
  }
  const deadLetter = deps.deadLetterQueue ?? env.WEBHOOK_DEAD_LETTER_QUEUE;
  if (!deadLetter) {
    return { enqueued: false, reason: "dead_letter_queue_not_configured" };
  }
  const store = resolveStateStore(env, deps);
  if (!store) return { enqueued: false, reason: "state_store_not_configured" };

  const now = readNow(deps);
  const message = await buildWebhookRetryMessage(input, now);
  if (!message) return { enqueued: false, reason: "invalid_message" };

  const maxAttempts = getWebhookRetryMaxAttempts(env, deps.maxAttempts);
  if (message.attempt > maxAttempts) {
    return { enqueued: false, reason: "attempt_cap_exceeded" };
  }

  const dedupeKey = `enqueue:${message.idempotencyKey}:${message.attempt}`;
  let claim: WebhookRetryClaimResult;
  try {
    claim = await store.claim(
      dedupeKey,
      now,
      RETRY_ENQUEUE_CLAIM_LEASE_SECONDS
    );
  } catch {
    return { enqueued: false, reason: "state_store_error" };
  }
  if (claim === "completed") {
    return { enqueued: false, duplicate: true, reason: "duplicate" };
  }
  if (claim === "active") {
    return { enqueued: false, duplicate: true, reason: "in_flight" };
  }

  const delaySeconds = computeRetryDelaySeconds(message.attempt);
  try {
    await queue.send(message, { delaySeconds });
  } catch {
    await releaseClaimBestEffort(store, dedupeKey);
    return { enqueued: false, reason: "queue_send_error" };
  }

  const stateRecorded = await completeClaim(store, dedupeKey, readNow(deps));

  if (isPaidFeatureEnabled(env, "captures")) {
    await recordWorkerCapture(env, {
      kind: "queue_retry",
      route: message.route,
      provider: message.provider,
      eventId: message.eventId,
      bodySha256: message.bodySha256,
      status: message.status,
      outcome: "retryable_error",
      retryable: true,
      attempt: message.attempt,
      occurredAt: now,
    });
  }

  return {
    enqueued: true,
    ...(stateRecorded ? {} : { reason: "state_write_failed" }),
    message,
    delaySeconds,
  };
}

function parseWebhookRetryMessage(value: unknown): WebhookRetryMessage | null {
  if (typeof value !== "object" || value === null) return null;
  const obj = value as Record<string, unknown>;
  if (obj.version !== WEBHOOK_RETRY_MESSAGE_VERSION) return null;
  if (obj.kind !== "retry" && obj.kind !== "dead_letter") return null;
  const provider = normalizeProvider(obj.provider);
  if (!provider) return null;
  if (typeof obj.route !== "string") return null;
  const routeInfo = resolveWorkerRoute(normalizeCaptureRoute(obj.route));
  if (
    !routeInfo.webhook ||
    !routeInfo.queueEligible ||
    routeInfo.provider !== provider
  ) {
    return null;
  }
  const eventId = cleanEventId(obj.eventId);
  const bodySha256 = cleanBodySha(obj.bodySha256);
  if (!eventId && !bodySha256) return null;
  if (typeof obj.idempotencyKey !== "string" || !SAFE_TOKEN.test(obj.idempotencyKey)) {
    return null;
  }
  const status = cleanStatus(obj.status);
  const failureCode = cleanFailureCode(obj.failureCode);
  if (
    typeof obj.attempt !== "number" ||
    !Number.isInteger(obj.attempt) ||
    obj.attempt < 1 ||
    obj.attempt > 9999
  ) {
    return null;
  }
  if (
    typeof obj.firstFailedAt !== "number" ||
    !Number.isFinite(obj.firstFailedAt) ||
    typeof obj.lastFailedAt !== "number" ||
    !Number.isFinite(obj.lastFailedAt)
  ) {
    return null;
  }
  return {
    version: 1,
    kind: obj.kind,
    provider,
    route: routeInfo.route,
    eventId,
    bodySha256,
    idempotencyKey: obj.idempotencyKey,
    status,
    failureCode,
    attempt: obj.attempt,
    firstFailedAt: Math.floor(obj.firstFailedAt),
    lastFailedAt: Math.floor(obj.lastFailedAt),
  };
}

type HandoffResult =
  | { outcome: "requeued" | "dead_lettered" }
  | { outcome: "deferred"; reason: string };

async function handoffFailedAttempt(
  env: Env,
  message: WebhookRetryMessage,
  store: WebhookRetryStateStore,
  deps: WebhookQueueDeps,
  now: number,
  retryable: boolean
): Promise<HandoffResult> {
  const maxAttempts = getWebhookRetryMaxAttempts(env, deps.maxAttempts);
  const shouldDeadLetter = !retryable || message.attempt >= maxAttempts;

  if (shouldDeadLetter) {
    const deadLetter = deps.deadLetterQueue ?? env.WEBHOOK_DEAD_LETTER_QUEUE;
    if (!deadLetter) {
      return { outcome: "deferred", reason: "dead_letter_not_configured" };
    }
    try {
      await deadLetter.send({
        ...message,
        kind: "dead_letter",
        lastFailedAt: now,
      });
    } catch {
      return { outcome: "deferred", reason: "queue_error" };
    }
    return { outcome: "dead_lettered" };
  }

  const retryQueue = deps.queue ?? env.WEBHOOK_RETRY_QUEUE;
  if (!retryQueue) {
    return { outcome: "deferred", reason: "queue_not_configured" };
  }
  const nextAttempt = message.attempt + 1;
  const nextMessage: WebhookRetryMessage = {
    ...message,
    attempt: nextAttempt,
    lastFailedAt: now,
  };
  const nextEnqueueKey = `enqueue:${message.idempotencyKey}:${nextAttempt}`;

  let nextClaim: WebhookRetryClaimResult;
  try {
    nextClaim = await store.claim(
      nextEnqueueKey,
      now,
      RETRY_ENQUEUE_CLAIM_LEASE_SECONDS
    );
  } catch {
    return { outcome: "deferred", reason: "state_store_error" };
  }
  if (nextClaim === "completed") {
    // The next attempt was already durably enqueued; current handoff is done.
    return { outcome: "requeued" };
  }
  if (nextClaim === "active") {
    return { outcome: "deferred", reason: "next_attempt_in_flight" };
  }

  try {
    await retryQueue.send(nextMessage, {
      delaySeconds: computeRetryDelaySeconds(nextAttempt),
    });
  } catch {
    await releaseClaimBestEffort(store, nextEnqueueKey);
    return { outcome: "deferred", reason: "queue_error" };
  }
  // The message is durably enqueued; complete the enqueue claim best-effort.
  // A failed write leaves a short lease that expires without blocking work.
  await completeClaim(store, nextEnqueueKey, readNow(deps));
  return { outcome: "requeued" };
}

/**
 * Consumer: validates the safe message, atomically claims (idempotencyKey,
 * attempt) with an expiring in-flight lease, invokes an approved replay
 * adapter, and marks the attempt complete only after replay or a durable
 * queue handoff succeeds. State/queue errors request redelivery instead of
 * acknowledging valid retries. Dead-letter messages are never auto-replayed.
 */
export async function handleWebhookRetryBatch(
  batch: RetryBatchLike,
  env: Env,
  deps: WebhookQueueDeps & { replay?: WebhookReplayFn } = {}
): Promise<WebhookRetryBatchResult> {
  const counters: WebhookRetryBatchResult = {
    processed: 0,
    replayed: 0,
    requeued: 0,
    deadLettered: 0,
    skipped: 0,
    deferred: 0,
  };

  if (!isPaidFeatureEnabled(env, "queues")) {
    for (const message of batch.messages) message.ack();
    return { ...counters, skipped: batch.messages.length, reason: "disabled" };
  }

  const store = resolveStateStore(env, deps);
  const replay = deps.replay;

  for (const item of batch.messages) {
    counters.processed += 1;
    const message = parseWebhookRetryMessage(item.body);
    if (!message) {
      item.ack();
      counters.skipped += 1;
      continue;
    }
    // A dead-letter message is never auto-replayed. Explicit admin replay is
    // a separate approved operation.
    if (message.kind === "dead_letter") {
      item.ack();
      counters.skipped += 1;
      continue;
    }
    if (!isPaidFeatureEnabled(env, "replay")) {
      // Replay off is a kill switch for both producers and consumers: never
      // claim or invoke an adapter while disabled; leave valid retries for
      // redelivery after replay is re-enabled.
      retryDelivery(item);
      counters.deferred += 1;
      counters.reason = "replay_disabled";
      continue;
    }
    if (!replay) {
      retryDelivery(item);
      counters.deferred += 1;
      counters.reason = "replay_adapter_not_configured";
      continue;
    }
    if (!store) {
      retryDelivery(item);
      counters.deferred += 1;
      counters.reason = "state_store_not_configured";
      continue;
    }

    const processedKey = `processed:${message.idempotencyKey}:${message.attempt}`;
    let claim: WebhookRetryClaimResult;
    try {
      claim = await store.claim(
        processedKey,
        readNow(deps),
        RETRY_CLAIM_LEASE_SECONDS
      );
    } catch {
      retryDelivery(item);
      counters.deferred += 1;
      counters.reason = "state_store_error";
      continue;
    }
    if (claim === "completed") {
      item.ack();
      counters.skipped += 1;
      continue;
    }
    if (claim === "active") {
      // Another delivery holds the in-flight lease (or its worker died).
      // Do not acknowledge: request redelivery so an expired lease can be
      // taken over and unfinished work is never skipped.
      retryDelivery(item);
      counters.deferred += 1;
      counters.reason = "in_flight";
      continue;
    }

    let replayResult: { ok: boolean; retryable?: boolean };
    try {
      const { version: _version, kind: _kind, ...delivery } = message;
      replayResult = await replay(delivery);
    } catch {
      replayResult = { ok: false, retryable: true };
    }

    if (replayResult.ok) {
      const completedAt = readNow(deps);
      if (!(await completeClaim(store, processedKey, completedAt))) {
        await releaseClaimBestEffort(store, processedKey);
        retryDelivery(item);
        counters.deferred += 1;
        counters.reason = "state_store_error";
        continue;
      }
      item.ack();
      counters.replayed += 1;
      if (isPaidFeatureEnabled(env, "captures")) {
        await recordWorkerCapture(env, {
          kind: "queue_retry",
          route: message.route,
          provider: message.provider,
          eventId: message.eventId,
          bodySha256: message.bodySha256,
          status: message.status,
          outcome: "ok",
          retryable: false,
          attempt: message.attempt,
          occurredAt: completedAt,
        });
      }
      continue;
    }

    const handoff = await handoffFailedAttempt(
      env,
      message,
      store,
      deps,
      readNow(deps),
      replayResult.retryable !== false
    );

    if (handoff.outcome === "deferred") {
      await releaseClaimBestEffort(store, processedKey);
      retryDelivery(item);
      counters.deferred += 1;
      counters.reason = handoff.reason;
      continue;
    }

    const completedAt = readNow(deps);
    if (!(await completeClaim(store, processedKey, completedAt))) {
      await releaseClaimBestEffort(store, processedKey);
      retryDelivery(item);
      counters.deferred += 1;
      counters.reason = "state_store_error";
      continue;
    }

    item.ack();
    if (handoff.outcome === "requeued") {
      counters.requeued += 1;
      continue;
    }

    counters.deadLettered += 1;
    if (isPaidFeatureEnabled(env, "captures")) {
      await recordWorkerCapture(env, {
        kind: "dead_letter",
        route: message.route,
        provider: message.provider,
        eventId: message.eventId,
        bodySha256: message.bodySha256,
        status: message.status,
        outcome: replayResult.retryable === false ? "server_error" : "retryable_error",
        retryable: replayResult.retryable !== false,
        attempt: message.attempt,
        occurredAt: completedAt,
      });
    }
  }

  return counters;
}
