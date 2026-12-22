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
 * WORKERS_PAID_QUEUES_ENABLED=true, an approved retry queue binding, an
 * approved dedupe state binding, and an approved replay adapter. No raw
 * webhook payload, signature, token, or PII is carried in messages.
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

export type WebhookRetryStateStore = {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number }
  ): Promise<void>;
  delete?(key: string): Promise<void>;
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
  retry?(options?: { delaySeconds?: number }): void;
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
};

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
  reason?: string;
};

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

function clampAttempt(value: unknown, fallback = 1): number {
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

function kvStateStore(kv: KVNamespace): WebhookRetryStateStore {
  return {
    async get(key: string): Promise<string | null> {
      const value = await kv.get(key);
      return typeof value === "string" ? value : null;
    },
    async put(
      key: string,
      value: string,
      options?: { expirationTtl?: number }
    ): Promise<void> {
      await kv.put(
        key,
        value,
        options?.expirationTtl
          ? { expirationTtl: options.expirationTtl }
          : undefined
      );
    },
    async delete(key: string): Promise<void> {
      await kv.delete(key);
    },
  };
}

function resolveStateStore(
  env: Env,
  deps: WebhookQueueDeps
): WebhookRetryStateStore | null {
  if (deps.stateStore) return deps.stateStore;
  if (env.WEBHOOK_RETRY_STATE_KV) return kvStateStore(env.WEBHOOK_RETRY_STATE_KV);
  return null;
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
  const queue = deps.queue ?? env.WEBHOOK_RETRY_QUEUE;
  if (!queue) return { enqueued: false, reason: "queue_not_configured" };
  if (!shouldRetryWebhookFailure(input)) {
    return { enqueued: false, reason: "not_retryable" };
  }
  const store = resolveStateStore(env, deps);
  if (!store) return { enqueued: false, reason: "state_store_not_configured" };

  const now = deps.now ?? Date.now();
  const message = await buildWebhookRetryMessage(input, now);
  if (!message) return { enqueued: false, reason: "invalid_message" };

  const maxAttempts = getWebhookRetryMaxAttempts(env, deps.maxAttempts);
  if (message.attempt > maxAttempts) {
    return { enqueued: false, reason: "attempt_cap_exceeded" };
  }

  const dedupeKey = `enqueue:${message.idempotencyKey}:${message.attempt}`;
  try {
    const existing = await store.get(dedupeKey);
    if (existing !== null) {
      return { enqueued: false, duplicate: true, reason: "duplicate" };
    }
  } catch {
    return { enqueued: false, reason: "state_store_error" };
  }

  const delaySeconds = computeRetryDelaySeconds(message.attempt);
  try {
    await queue.send(message, { delaySeconds });
  } catch {
    return { enqueued: false, reason: "queue_send_error" };
  }

  let stateRecorded = true;
  try {
    await store.put(dedupeKey, "1", {
      expirationTtl: RETRY_STATE_TTL_SECONDS,
    });
  } catch {
    stateRecorded = false;
  }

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

async function sendRetryOrDeadLetter(
  env: Env,
  message: WebhookRetryMessage,
  deps: WebhookQueueDeps,
  now: number
): Promise<{
  outcome: "requeued" | "dead_lettered" | "dead_letter_not_configured" | "duplicate" | "queue_error";
  nextAttempt?: number;
}> {
  const maxAttempts = getWebhookRetryMaxAttempts(env, deps.maxAttempts);
  const retryQueue = deps.queue ?? env.WEBHOOK_RETRY_QUEUE;

  if (message.attempt >= maxAttempts) {
    const deadLetter = deps.deadLetterQueue ?? env.WEBHOOK_DEAD_LETTER_QUEUE;
    if (!deadLetter) return { outcome: "dead_letter_not_configured" };
    try {
      await deadLetter.send({ ...message, kind: "dead_letter", lastFailedAt: now });
    } catch {
      return { outcome: "queue_error" };
    }
    if (isPaidFeatureEnabled(env, "captures")) {
      await recordWorkerCapture(env, {
        kind: "dead_letter",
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
    return { outcome: "dead_lettered" };
  }

  if (!retryQueue) return { outcome: "queue_error" };
  const nextAttempt = message.attempt + 1;
  const nextMessage: WebhookRetryMessage = {
    ...message,
    attempt: nextAttempt,
    lastFailedAt: now,
  };
  const stateStore = resolveStateStore(env, deps);
  const key = `enqueue:${message.idempotencyKey}:${nextAttempt}`;
  if (stateStore) {
    try {
      const existing = await stateStore.get(key);
      if (existing !== null) return { outcome: "duplicate", nextAttempt };
    } catch {
      return { outcome: "queue_error", nextAttempt };
    }
  }
  try {
    await retryQueue.send(nextMessage, {
      delaySeconds: computeRetryDelaySeconds(nextAttempt),
    });
  } catch {
    return { outcome: "queue_error", nextAttempt };
  }
  if (stateStore) {
    try {
      await stateStore.put(key, "1", {
        expirationTtl: RETRY_STATE_TTL_SECONDS,
      });
    } catch {
      // At-least-once delivery + consumer processed keys still bound duplicates.
    }
  }
  return { outcome: "requeued", nextAttempt };
}

/**
 * Consumer: validates the safe message, dedupes by (idempotencyKey, attempt),
 * invokes an approved replay adapter, and either requeues with backoff or
 * dead-letters after max attempts. Never auto-replays dead-letter messages.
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
  };

  if (!isPaidFeatureEnabled(env, "queues")) {
    for (const message of batch.messages) message.ack();
    return { ...counters, skipped: batch.messages.length, reason: "disabled" };
  }

  const store = resolveStateStore(env, deps);
  const replay = deps.replay;
  if (!store || !replay) {
    for (const message of batch.messages) message.ack();
    return {
      ...counters,
      skipped: batch.messages.length,
      reason: !store
        ? "state_store_not_configured"
        : "replay_adapter_not_configured",
    };
  }

  const now = deps.now ?? Date.now();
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

    const processedKey = `processed:${message.idempotencyKey}:${message.attempt}`;
    try {
      const existing = await store.get(processedKey);
      if (existing !== null) {
        item.ack();
        counters.skipped += 1;
        continue;
      }
      await store.put(processedKey, "1", {
        expirationTtl: RETRY_STATE_TTL_SECONDS,
      });
    } catch {
      item.ack();
      counters.skipped += 1;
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
          occurredAt: now,
        });
      }
      continue;
    }

    if (replayResult.retryable === false) {
      const deadLetter = deps.deadLetterQueue ?? env.WEBHOOK_DEAD_LETTER_QUEUE;
      if (deadLetter) {
        try {
          await deadLetter.send({
            ...message,
            kind: "dead_letter",
            lastFailedAt: now,
          });
          counters.deadLettered += 1;
        } catch {
          // Leave the original acked below; admin sees no false retry loop.
        }
      }
      item.ack();
      if (isPaidFeatureEnabled(env, "captures")) {
        await recordWorkerCapture(env, {
          kind: "dead_letter",
          route: message.route,
          provider: message.provider,
          eventId: message.eventId,
          bodySha256: message.bodySha256,
          status: message.status,
          outcome: "server_error",
          retryable: false,
          attempt: message.attempt,
          occurredAt: now,
        });
      }
      continue;
    }

    const next = await sendRetryOrDeadLetter(env, message, deps, now);
    if (next.outcome === "requeued") {
      counters.requeued += 1;
      item.ack();
    } else if (next.outcome === "dead_lettered") {
      counters.deadLettered += 1;
      item.ack();
    } else if (next.outcome === "queue_error") {
      // Queue/DLQ send failed: clear the processed marker and let the
      // platform re-deliver instead of silently acknowledging and losing it.
      try {
        await store.delete?.(processedKey);
      } catch {
        // Best effort; downstream idempotency still applies.
      }
      if (item.retry) item.retry();
      else item.ack();
      counters.skipped += 1;
    } else {
      counters.skipped += 1;
      item.ack();
    }
  }

  return counters;
}
