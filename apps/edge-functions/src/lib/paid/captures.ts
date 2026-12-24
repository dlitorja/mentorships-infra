import type { Env } from "../env";
import { isPaidFeatureEnabled } from "./flags";

/**
 * Privacy-safe D1 capture/log writer for the edge Worker (staging prep).
 *
 * The capture row contains only bounded operational metadata:
 * route pattern, provider, method, delivery/event id or raw-body SHA-256,
 * status, outcome, timing, and attempt. Raw request/response bodies, query
 * strings, tokens, signatures, emails, file names, and signed URLs are never
 * accepted or stored. Dedupe is enforced by a unique SHA-256 dedupe key.
 *
 * Default-off: requires WORKERS_PAID_ENABLED=true and
 * WORKERS_PAID_CAPTURES_ENABLED=true plus an approved WORKER_CAPTURE_DB D1
 * binding. Missing bindings/flags fail closed with no D1 call.
 */

export const CAPTURE_RETENTION_DEFAULT_DAYS = 14;
export const CAPTURE_RETENTION_MIN_DAYS = 1;
export const CAPTURE_RETENTION_MAX_DAYS = 30;
export const MAX_BODY_HASH_BYTES = 64 * 1024;
const MAX_CAPTURE_DURATION_MS = 600_000;
const MAX_CAPTURE_ATTEMPT = 100;
const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,128}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;

export type CaptureKind =
  | "request"
  | "queue_retry"
  | "dead_letter"
  | "reconciliation";

export type CaptureOutcome =
  | "ok"
  | "client_error"
  | "retryable_error"
  | "server_error";

export type CaptureProvider =
  | "stripe"
  | "paypal"
  | "paypal-sandbox"
  | "daily"
  | "drive-share"
  | "worker"
  | "worker-internal"
  | "queue"
  | "cron"
  | "unknown";

const KNOWN_PROVIDERS: ReadonlySet<string> = new Set<CaptureProvider>([
  "stripe",
  "paypal",
  "paypal-sandbox",
  "daily",
  "drive-share",
  "worker",
  "worker-internal",
  "queue",
  "cron",
  "unknown",
]);

export type WorkerRouteInfo = {
  route: string;
  provider: CaptureProvider;
  webhook: boolean;
  queueEligible: boolean;
  hashBody: boolean;
};

export function resolveWorkerRoute(pathname: string): WorkerRouteInfo {
  if (pathname === "/health" || pathname === "/health/") {
    return {
      route: "/health",
      provider: "worker",
      webhook: false,
      queueEligible: false,
      hashBody: false,
    };
  }
  if (pathname === "/webhooks/stripe") {
    return {
      route: "/webhooks/stripe",
      provider: "stripe",
      webhook: true,
      queueEligible: true,
      hashBody: true,
    };
  }
  if (pathname === "/webhooks/paypal") {
    return {
      route: "/webhooks/paypal",
      provider: "paypal",
      webhook: true,
      queueEligible: true,
      hashBody: true,
    };
  }
  if (pathname === "/webhooks/paypal/sandbox") {
    return {
      route: "/webhooks/paypal/sandbox",
      provider: "paypal-sandbox",
      webhook: true,
      // Sandbox is verify+acknowledge only; never enqueue a production retry.
      queueEligible: false,
      hashBody: true,
    };
  }
  if (pathname === "/webhooks/daily") {
    return {
      route: "/webhooks/daily",
      provider: "daily",
      webhook: true,
      queueEligible: true,
      hashBody: true,
    };
  }
  if (/^\/shared\/[^/]+\/?$/.test(pathname)) {
    return {
      route: "/shared/:token",
      provider: "drive-share",
      webhook: false,
      queueEligible: false,
      hashBody: false,
    };
  }
  if (pathname === "/internal/cache/invalidate") {
    return {
      route: "/internal/cache/invalidate",
      provider: "worker-internal",
      webhook: false,
      queueEligible: false,
      hashBody: false,
    };
  }
  if (/^\/internal\/shares\/[^/]+\/revoke\/?$/.test(pathname)) {
    return {
      route: "/internal/shares/:token/revoke",
      provider: "worker-internal",
      webhook: false,
      queueEligible: false,
      hashBody: false,
    };
  }
  return {
    route: "/other",
    provider: "worker",
    webhook: false,
    queueEligible: false,
    hashBody: false,
  };
}

export function normalizeCaptureRoute(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/")) return "/other";
  const info = resolveWorkerRoute(value.split("?")[0] ?? "/other");
  return info.route;
}

export function normalizeCaptureProvider(
  value: unknown,
  fallback: CaptureProvider = "unknown"
): CaptureProvider {
  if (typeof value !== "string") return fallback;
  const lower = value.trim().toLowerCase();
  return KNOWN_PROVIDERS.has(lower) ? (lower as CaptureProvider) : fallback;
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export function classifyHttpOutcome(status: number): CaptureOutcome {
  if (status >= 200 && status < 400) return "ok";
  if (isRetryableHttpStatus(status)) return "retryable_error";
  if (status >= 400 && status < 500) return "client_error";
  return "server_error";
}

async function sha256HexBytes(value: Uint8Array): Promise<string> {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

export async function sha256Hex(value: string): Promise<string> {
  return sha256HexBytes(new TextEncoder().encode(value));
}

export function getCaptureRetentionDays(env: Env): number {
  const parsed = Number(env.WORKERS_PAID_CAPTURE_RETENTION_DAYS);
  if (!Number.isFinite(parsed)) return CAPTURE_RETENTION_DEFAULT_DAYS;
  return Math.min(
    CAPTURE_RETENTION_MAX_DAYS,
    Math.max(CAPTURE_RETENTION_MIN_DAYS, Math.floor(parsed))
  );
}

export type WorkerCaptureInput = {
  kind?: CaptureKind;
  route?: unknown;
  provider?: unknown;
  method?: unknown;
  eventId?: unknown;
  bodySha256?: unknown;
  /** Optional stable per-request dedupe seed (hashed only, never persisted). */
  requestId?: unknown;
  status?: unknown;
  outcome?: unknown;
  retryable?: unknown;
  durationMs?: unknown;
  attempt?: unknown;
  occurredAt?: unknown;
};

export type SanitizedCaptureRecord = {
  dedupeKey: string;
  kind: CaptureKind;
  route: string;
  provider: CaptureProvider;
  method: string;
  eventId: string | null;
  bodySha256: string | null;
  status: number | null;
  outcome: CaptureOutcome;
  retryable: boolean;
  durationMs: number | null;
  attempt: number;
  occurredAt: number;
  expiresAt: number;
  createdAt: number;
};

export type CaptureWriteResult = {
  recorded: boolean;
  duplicate?: boolean;
  reason?: "disabled" | "d1_not_configured" | "d1_error";
};

const KNOWN_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);
const KNOWN_KINDS = new Set<CaptureKind>([
  "request",
  "queue_retry",
  "dead_letter",
  "reconciliation",
]);
const KNOWN_OUTCOMES = new Set<CaptureOutcome>([
  "ok",
  "client_error",
  "retryable_error",
  "server_error",
]);
const PLACEHOLDER_TOKEN = /^(?:null|undefined|unknown|placeholder|redacted)$/i;

function safeEventId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || PLACEHOLDER_TOKEN.test(trimmed)) return null;
  return SAFE_TOKEN.test(trimmed) ? trimmed : null;
}

function safeBodyHash(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  return SHA256_HEX.test(lower) ? lower : null;
}

function safeRequestId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && SAFE_TOKEN.test(trimmed) ? trimmed : null;
}

function safeStatus(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value >= 0 && value <= 599 ? value : null;
}

function boundedInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function normalizeMethod(value: unknown): string {
  if (typeof value !== "string") return "UNKNOWN";
  const upper = value.trim().toUpperCase();
  return KNOWN_METHODS.has(upper) ? upper : "UNKNOWN";
}

export async function sanitizeCaptureRecord(
  env: Env,
  input: WorkerCaptureInput,
  now: number = Date.now()
): Promise<SanitizedCaptureRecord> {
  const occurredAt = boundedInteger(input.occurredAt, now, 0, Number.MAX_SAFE_INTEGER);
  const kind = KNOWN_KINDS.has(input.kind ?? "request")
    ? (input.kind ?? "request")
    : "request";
  const route = normalizeCaptureRoute(input.route);
  const routeInfo = resolveWorkerRoute(route);
  const provider = normalizeCaptureProvider(input.provider, routeInfo.provider);
  const method = normalizeMethod(input.method);
  const eventId = safeEventId(input.eventId);
  const bodySha256 = safeBodyHash(input.bodySha256);
  const status = safeStatus(input.status);
  const outcome = KNOWN_OUTCOMES.has(
    input.outcome as CaptureOutcome
  )
    ? (input.outcome as CaptureOutcome)
    : status !== null
      ? classifyHttpOutcome(status)
      : "server_error";
  const retryable =
    typeof input.retryable === "boolean"
      ? input.retryable
      : status !== null
        ? isRetryableHttpStatus(status)
        : false;
  const durationMs =
    typeof input.durationMs === "number" &&
    Number.isFinite(input.durationMs) &&
    input.durationMs >= 0
      ? Math.min(MAX_CAPTURE_DURATION_MS, Math.floor(input.durationMs))
      : null;
  const attempt = boundedInteger(input.attempt, 1, 1, MAX_CAPTURE_ATTEMPT);
  const requestId =
    eventId || bodySha256
      ? null
      : (safeRequestId(input.requestId) ?? crypto.randomUUID());
  const expiresAt =
    occurredAt + getCaptureRetentionDays(env) * 24 * 60 * 60 * 1000;

  const identity =
    eventId || bodySha256
      ? [
          kind,
          route,
          provider,
          eventId ?? "",
          bodySha256 ?? "",
          status ?? "",
          outcome,
          attempt,
        ].join("|")
      : [
          kind,
          route,
          provider,
          method,
          status ?? "",
          outcome,
          attempt,
          occurredAt,
          requestId ?? "",
        ].join("|");

  return {
    dedupeKey: await sha256Hex(identity),
    kind,
    route,
    provider,
    method,
    eventId,
    bodySha256,
    status,
    outcome,
    retryable,
    durationMs,
    attempt,
    occurredAt,
    expiresAt,
    createdAt: now,
  };
}

const INSERT_CAPTURE_SQL = `INSERT OR IGNORE INTO worker_captures (
  dedupe_key, kind, route, provider, method, event_id, body_sha256,
  status, outcome, retryable, duration_ms, attempt, occurred_at,
  expires_at, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Writes one sanitized capture row. Never throws into webhook handling. */
export async function recordWorkerCapture(
  env: Env,
  input: WorkerCaptureInput,
  now: number = Date.now()
): Promise<CaptureWriteResult> {
  if (!isPaidFeatureEnabled(env, "captures")) {
    return { recorded: false, reason: "disabled" };
  }
  const db = env.WORKER_CAPTURE_DB;
  if (!db) return { recorded: false, reason: "d1_not_configured" };

  try {
    const record = await sanitizeCaptureRecord(env, input, now);
    const result = await db
      .prepare(INSERT_CAPTURE_SQL)
      .bind(
        record.dedupeKey,
        record.kind,
        record.route,
        record.provider,
        record.method,
        record.eventId,
        record.bodySha256,
        record.status,
        record.outcome,
        record.retryable ? 1 : 0,
        record.durationMs,
        record.attempt,
        record.occurredAt,
        record.expiresAt,
        record.createdAt
      )
      .run();
    const changes =
      typeof result.meta?.changes === "number" ? result.meta.changes : 1;
    if (changes === 0) return { recorded: false, duplicate: true };
    return { recorded: true };
  } catch {
    return { recorded: false, reason: "d1_error" };
  }
}

export type PendingRequestCapture = {
  captureEnabled: boolean;
  queueEnabled: boolean;
  route: string;
  provider: CaptureProvider;
  webhook: boolean;
  queueEligible: boolean;
  method: string;
  bodySha256: string | null;
  startedAt: number;
};

/**
 * Reads at most `maxBytes` from a cloned request body stream. Returns null as
 * soon as more bytes arrive (cancelling the clone branch immediately) so a
 * large body is never fully buffered or hashed.
 */
async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        // Cancel without awaiting: tee'd request bodies can keep a branch
        // cancel promise pending until the other branch is consumed. The size
        // decision is already final and the original request remains usable.
        try {
          void reader.cancel().catch((): void => {});
        } catch {
          // Best-effort cancellation.
        }
        return null;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    try {
      void reader.cancel().catch((): void => {});
    } catch {
      // Ignore stream cancellation errors while failing closed.
    }
    return null;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancellation.
    }
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function bodyHashForRequest(
  request: Request,
  routeInfo: WorkerRouteInfo
): Promise<string | null> {
  if (request.method !== "POST" || !routeInfo.hashBody) return null;
  try {
    // Fast reject before cloning/reading when a valid Content-Length is over
    // the limit. Chunked/absent/invalid lengths still use the bounded reader.
    const contentLength = request.headers.get("content-length");
    if (contentLength !== null) {
      const declaredBytes = Number(contentLength);
      if (
        Number.isFinite(declaredBytes) &&
        declaredBytes > MAX_BODY_HASH_BYTES
      ) {
        return null;
      }
    }

    const clone = request.clone();
    const bytes = await readBoundedBody(clone.body, MAX_BODY_HASH_BYTES);
    if (!bytes) return null;
    return await sha256HexBytes(bytes);
  } catch {
    return null;
  }
}

/** Prepares bounded metadata only when captures or queues are enabled. */
export async function beginRequestCapture(
  env: Env,
  request: Request,
  now: number = Date.now()
): Promise<PendingRequestCapture | null> {
  const captureEnabled = isPaidFeatureEnabled(env, "captures");
  const queueEnabled = isPaidFeatureEnabled(env, "queues");
  if (!captureEnabled && !queueEnabled) return null;

  try {
    const url = new URL(request.url);
    const routeInfo = resolveWorkerRoute(url.pathname);
    if (!captureEnabled && !routeInfo.queueEligible) return null;

    return {
      captureEnabled,
      queueEnabled,
      route: routeInfo.route,
      provider: routeInfo.provider,
      webhook: routeInfo.webhook,
      queueEligible: routeInfo.queueEligible,
      method: request.method,
      bodySha256: await bodyHashForRequest(request, routeInfo),
      startedAt: now,
    };
  } catch {
    return null;
  }
}

export async function extractSafeEventId(response: Response): Promise<string | null> {
  try {
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) return null;
    const clone = response.clone();
    const text = await clone.text();
    if (text.length > 4096) return null;
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return null;
    return safeEventId((parsed as Record<string, unknown>).eventId);
  } catch {
    return null;
  }
}

export async function finishRequestCapture(
  env: Env,
  pending: PendingRequestCapture,
  response: Response,
  eventId: string | null = null,
  now: number = Date.now()
): Promise<CaptureWriteResult> {
  if (!pending.captureEnabled) return { recorded: false, reason: "disabled" };
  return await recordWorkerCapture(
    env,
    {
      kind: "request",
      route: pending.route,
      provider: pending.provider,
      method: pending.method,
      eventId,
      bodySha256: pending.bodySha256,
      status: response.status,
      outcome: classifyHttpOutcome(response.status),
      retryable: isRetryableHttpStatus(response.status),
      durationMs: Math.max(0, now - pending.startedAt),
      attempt: 1,
      occurredAt: pending.startedAt,
    },
    now
  );
}
