import { RateLimiter, HOUR, MINUTE, isRateLimitError } from "@convex-dev/rate-limiter";
import type { RateLimitConfig } from "@convex-dev/rate-limiter";
import { ConvexError } from "convex/values";
import { components } from "./_generated/api";
import { env, type MutationCtx } from "./_generated/server";

/**
 * Staging-only Convex Rate Limiter pilot for Tech Queue #74.
 *
 * These are the durable, transactional caps for the three public write paths
 * that can be called directly through Convex and therefore bypass the Next.js
 * Upstash limiter:
 *   - bookings.createPending
 *   - orders.createOrderInternal via bearer-gated POST /orders/create
 *   - contacts.addContact
 *
 * No webhook limits, async updates, or sharding are part of phase 1: exact
 * caps are required and the pilot volume is low. Keys are always prefixed
 * SHA-256 digests (never raw emails, Clerk ids, IPs, or other identifiers).
 * Component errors fail closed: the surrounding mutation rolls back and
 * callers receive a structured RATE_LIMITED error with a retryAfter value.
 *
 * The entire pilot is default-off. Production throttling requires the Convex
 * deployment env `RATE_LIMIT_PILOT_ENABLED` to be exact `"true"`; when unset,
 * false, or any other value, all three enforcement helpers return without
 * calling the limiter component or consuming a bucket.
 */

export const RATE_LIMIT_PILOT_ENABLED_FLAG = "RATE_LIMIT_PILOT_ENABLED" as const;

export function isRateLimitPilotEnabled(): boolean {
  return env.RATE_LIMIT_PILOT_ENABLED === "true";
}

export const RATE_LIMIT_ERROR_CODE: "RATE_LIMITED" = "RATE_LIMITED";
const DEFAULT_LIMIT_ERROR_RETRY_AFTER_SECONDS = 60;
const CHECKOUT_BUYER_KEY_PATTERN = /^checkout:(?:user|guest):[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const rateLimitConfigs = {
  bookingCreateShort: {
    kind: "token bucket",
    rate: 5,
    period: MINUTE,
    capacity: 5,
  },
  bookingCreateLong: {
    kind: "fixed window",
    rate: 20,
    period: HOUR,
  },
  checkoutCreateShort: {
    kind: "token bucket",
    rate: 3,
    period: MINUTE,
    capacity: 3,
  },
  checkoutCreateLong: {
    kind: "fixed window",
    rate: 10,
    period: HOUR,
  },
  checkoutGuestGlobal: {
    kind: "fixed window",
    rate: 300,
    period: HOUR,
  },
  contactAddShort: {
    kind: "token bucket",
    rate: 3,
    period: MINUTE,
    capacity: 3,
  },
  contactAddLong: {
    kind: "fixed window",
    rate: 10,
    period: HOUR,
  },
  contactGlobal: {
    kind: "fixed window",
    rate: 200,
    period: HOUR,
  },
} satisfies Record<string, RateLimitConfig>;

export type RateLimitName = keyof typeof rateLimitConfigs;

const rateLimiter = new RateLimiter(components.rateLimiter, rateLimitConfigs);

type RateLimitOperation =
  | "booking.createPending"
  | "checkout.createOrder"
  | "contact.addContact";

type RateLimitOutcome = "allowed" | "limited" | "error";

interface RateLimitRequest {
  name: RateLimitName;
  key: string;
}

/**
 * Minimal safe structured telemetry. It intentionally contains only aggregate
 * labels and timings: no raw or hashed keys, emails, IPs, or route payloads.
 */
function emitRateLimitTelemetry(entry: {
  operation: RateLimitOperation;
  limit: RateLimitName;
  outcome: RateLimitOutcome;
  durationMs: number;
  retryAfterMs?: number;
}): void {
  console.info(
    JSON.stringify({
      event: "rate_limit_decision",
      metric: "convex_rate_limiter_pilot",
      operation: entry.operation,
      limit: entry.limit,
      outcome: entry.outcome,
      durationMs: Math.max(0, Math.round(entry.durationMs)),
      ...(entry.retryAfterMs !== undefined
        ? { retryAfterMs: Math.max(0, Math.round(entry.retryAfterMs)) }
        : {}),
    }),
  );
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function hashRateLimitKey(prefix: string, value: string): Promise<string> {
  return `${prefix}:${await sha256Hex(value)}`;
}

function getComponentRateLimitRetryAfterMs(error: unknown): number | null {
  if (isRateLimitError(error)) {
    const retryAfter = error.data.retryAfter;
    return typeof retryAfter === "number" && Number.isFinite(retryAfter)
      ? retryAfter
      : null;
  }
  if (isRecord(error)) {
    const data = error.data;
    if (isRecord(data) && data.kind === "RateLimited") {
      const retryAfter = data.retryAfter;
      if (typeof retryAfter === "number" && Number.isFinite(retryAfter)) {
        return retryAfter;
      }
    }
  }
  return null;
}

/**
 * Reads the retry delay (seconds) from our structured RATE_LIMITED ConvexError.
 * Used by the Convex HTTP action and tests; accepts errors from nested
 * mutations where `.data` is the serialized ConvexError payload.
 */
export function getRateLimitRetryAfterSeconds(error: unknown): number | null {
  if (!isRecord(error) || !isRecord(error.data)) {
    return null;
  }
  const data = error.data;
  if (data.code !== RATE_LIMIT_ERROR_CODE) {
    return null;
  }
  const retryAfter = data.retryAfter;
  const seconds =
    typeof retryAfter === "number" && Number.isFinite(retryAfter)
      ? retryAfter
      : DEFAULT_LIMIT_ERROR_RETRY_AFTER_SECONDS;
  return Math.max(1, Math.ceil(seconds));
}

async function enforceRateLimitGroup(
  ctx: MutationCtx,
  operation: RateLimitOperation,
  requests: readonly RateLimitRequest[],
): Promise<void> {
  if (!isRateLimitPilotEnabled()) return;
  const allowed: Array<{ limit: RateLimitName; durationMs: number }> = [];

  for (const request of requests) {
    const startedAt = Date.now();
    try {
      await rateLimiter.limit(ctx, request.name, {
        key: request.key,
        throws: true,
      });
      allowed.push({
        limit: request.name,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const retryAfterMs = getComponentRateLimitRetryAfterMs(error);
      if (retryAfterMs !== null) {
        emitRateLimitTelemetry({
          operation,
          limit: request.name,
          outcome: "limited",
          durationMs,
          retryAfterMs,
        });
        throw new ConvexError({
          code: RATE_LIMIT_ERROR_CODE,
          limit: request.name,
          retryAfter: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        });
      }

      // Fail closed without logging the underlying error/key. The mutation
      // transaction rolls back any earlier limit consumption and side effects.
      emitRateLimitTelemetry({
        operation,
        limit: request.name,
        outcome: "error",
        durationMs,
      });
      throw new ConvexError({
        code: RATE_LIMIT_ERROR_CODE,
        limit: request.name,
        retryAfter: DEFAULT_LIMIT_ERROR_RETRY_AFTER_SECONDS,
      });
    }
  }

  for (const entry of allowed) {
    emitRateLimitTelemetry({
      operation,
      limit: entry.limit,
      outcome: "allowed",
      durationMs: entry.durationMs,
    });
  }
}

export async function enforceBookingCreateRateLimit(
  ctx: MutationCtx,
  identitySubject: string,
): Promise<void> {
  const key = await hashRateLimitKey("booking", identitySubject);
  await enforceRateLimitGroup(ctx, "booking.createPending", [
    { name: "bookingCreateShort", key },
    { name: "bookingCreateLong", key },
  ]);
}

export async function enforceCheckoutCreateRateLimits(
  ctx: MutationCtx,
  buyerKey: string,
): Promise<void> {
  if (!CHECKOUT_BUYER_KEY_PATTERN.test(buyerKey)) {
    throw new Error("Invalid checkout rate-limit key");
  }

  const requests: RateLimitRequest[] = [
    { name: "checkoutCreateShort", key: buyerKey },
    { name: "checkoutCreateLong", key: buyerKey },
  ];
  if (buyerKey.startsWith("checkout:guest:")) {
    requests.push({
      name: "checkoutGuestGlobal",
      key: await hashRateLimitKey("global", "checkoutGuestGlobal"),
    });
  }
  await enforceRateLimitGroup(ctx, "checkout.createOrder", requests);
}

export async function enforceContactAddRateLimits(
  ctx: MutationCtx,
  normalizedEmail: string,
): Promise<void> {
  const key = await hashRateLimitKey("contact", normalizedEmail);
  await enforceRateLimitGroup(ctx, "contact.addContact", [
    { name: "contactAddShort", key },
    { name: "contactAddLong", key },
    {
      name: "contactGlobal",
      key: await hashRateLimitKey("global", "contactGlobal"),
    },
  ]);
}
