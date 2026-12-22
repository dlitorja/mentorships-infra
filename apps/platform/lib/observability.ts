import { resolveCorrelation } from "./alerts/correlation";

export type ObservabilityLevel = "debug" | "info" | "warn" | "error";

type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };

type ObservabilityEvent = {
  message: string;
  level: ObservabilityLevel;
  timestamp: string;
  source: string;
  requestId: string;
  releaseSha: string;
  "$app_version": string;
  context?: Record<string, JsonValue>;
};

/**
 * Creates an AbortSignal that aborts after the given timeout.
 */
function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  const ac = new AbortController();
  setTimeout(() => ac.abort(new DOMException("Timeout", "TimeoutError")), ms);
  return ac.signal;
}

/**
 * Properties that must never be forwarded to Axiom, at any nesting depth.
 */
const SENSITIVE_ERROR_KEY =
  /(token|secret|password|authorization|cookie|api[-_]?key|credential)/i;

/**
 * Recursively serializes an unknown value into a JSON-safe value.
 *
 * Depth-limited so an error that carries a cyclic or pathologically deep
 * provider payload cannot hang the logger.
 */
function toJsonValue(value: unknown, depth = 0): JsonValue {
  if (value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean") return value;
  if (depth >= 6) return "[truncated]";
  if (Array.isArray(value)) return value.map((entry) => toJsonValue(entry, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Redact at every depth, not just the error's own properties: provider
      // SDKs bury credentials in `config.headers.Authorization` or
      // `cause.request`.
      if (SENSITIVE_ERROR_KEY.test(k)) continue;
      out[k] = toJsonValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

const MAX_ERROR_PROPERTY_CHARS = 4000;

/**
 * Browser bundles cannot read server env through an aliased `process.env`
 * object. Read the public values directly here so Next.js inlines them before
 * they are passed into the shared correlation helper.
 */
function clientPublicReleaseInput(): {
  publicReleaseSha: string | undefined;
  publicAppVersion: string | undefined;
} {
  return {
    publicReleaseSha:
      process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA ??
      process.env.NEXT_PUBLIC_RELEASE_SHA,
    publicAppVersion: process.env.NEXT_PUBLIC_APP_VERSION,
  };
}

/**
 * Own enumerable properties of an error, minus identity/stack and anything
 * sensitive. Provider SDK errors put the useful part here (`statusCode`,
 * `code`, `result`, `debugId`); dropping them is why a PayPal 422 produced an
 * Axiom entry with an empty message and no provider body.
 */
function errorProperties(error: Error): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};

  for (const [key, value] of Object.entries(error as unknown as Record<string, unknown>)) {
    if (key === "name" || key === "message" || key === "stack") continue;
    if (SENSITIVE_ERROR_KEY.test(key)) continue;
    if (value === undefined) continue;

    try {
      const json =
        value instanceof Error
          ? toJsonValue({
              name: value.name,
              message: value.message,
              ...(value as unknown as Record<string, unknown>),
            })
          : toJsonValue(value);
      const serialized = JSON.stringify(json);
      if (serialized === undefined) continue;
      out[key] =
        serialized.length > MAX_ERROR_PROPERTY_CHARS
          ? `${serialized.slice(0, MAX_ERROR_PROPERTY_CHARS)}…(truncated)`
          : json;
    } catch {
      out[key] = String(value);
    }
  }

  return out;
}

/**
 * Converts an error value into a JSON-serializable context object.
 *
 * Exported so the shape is covered by a unit test; `reportError` uses it for
 * every log line.
 */
export function errorToContext(error: unknown): Record<string, JsonValue> {
  if (error === null || error === undefined) {
    return {};
  }

  if (error instanceof Error) {
    return {
      errorName: error.name,
      errorMessage: error.message,
      // Stack can contain paths; keep it, but truncate to avoid huge payloads.
      errorStack: typeof error.stack === "string" ? error.stack.slice(0, 4000) : null,
      ...errorProperties(error),
    };
  }

  return {
    errorName: "UnknownError",
    errorMessage: typeof error === "string" ? error : JSON.stringify(toJsonValue(error)),
  };
}

/**
 * Sends a single observability event to Axiom ingest.
 */
let warnedMissingAxiom = false;

/**
 * A production deployment without Axiom is silently dropping every log.
 * Warn once per instance (not per request) so the omission is visible in the
 * first place an operator looks after a deploy. The alert channel is
 * independent of Axiom (Discord), so this cannot loop through reportError.
 */
function warnIfAxiomMissing(): void {
  if (warnedMissingAxiom) return;
  if (typeof window !== "undefined") return;
  if (process.env.NODE_ENV !== "production") return;
  warnedMissingAxiom = true;
  if (!process.env.AXIOM_TOKEN || !process.env.AXIOM_DATASET) {
    console.error(
      "[observability] AXIOM_TOKEN/AXIOM_DATASET are not configured in production; log events are being dropped"
    );
  }
}

/**
 * Browser-side events cannot read the server-only AXIOM_TOKEN, so
 * `reportError` forwards them to `/api/observability/client`, which
 * re-emits them server-side. Without this branch every client call
 * failure was silently dropped (Greptile P1 on the screenshare PR).
 */
async function sendToClientEndpoint(event: ObservabilityEvent): Promise<void> {
  await fetch("/api/observability/client", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      source: event.source,
      message: event.message,
      level: event.level,
      timestamp: event.timestamp,
      requestId: event.requestId,
      releaseSha: event.releaseSha,
      "$app_version": event["$app_version"],
      context: event.context ?? {},
    }),
    signal: timeoutSignal(3000),
    keepalive: true,
  });
}

async function sendToAxiom(event: ObservabilityEvent): Promise<void> {
  warnIfAxiomMissing();
  const token = process.env.AXIOM_TOKEN;
  const dataset = process.env.AXIOM_DATASET;
  if (!token || !dataset) return;

  // Axiom ingest uses your EDGE deployment base domain (not api.axiom.co).
  // Ref: https://axiom.co/docs/restapi/introduction
  const baseUrl =
    process.env.AXIOM_INGEST_URL ||
    process.env.AXIOM_URL ||
    "https://api.axiom.co";

  // Axiom ingest expects an array of events.
  await fetch(`${baseUrl}/v1/ingest/${encodeURIComponent(dataset)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify([
      {
        ...event,
        // Preferred timestamp field for Axiom queries
        _time: event.timestamp,
      },
    ]),
    signal: timeoutSignal(3000),
  });
}

/**
 * Safe serialization helper that narrows the type properly
 */
function serializeContext(context: unknown): Record<string, JsonValue> {
  const serialized = toJsonValue(context);
  if (serialized !== null && typeof serialized === "object" && !Array.isArray(serialized)) {
    return serialized as Record<string, JsonValue>;
  }
  // If context is not a proper object, wrap it
  return { rawContext: serialized };
}

/**
 * Best-effort error reporting. Never throws.
 * Designed to be safe to call from middleware/edge.
 */
export async function reportError(args: {
  source: string;
  error: unknown;
  message?: string;
  level?: ObservabilityLevel;
  requestId?: string;
  releaseSha?: string;
  appVersion?: string;
  context?: Record<string, unknown>;
}): Promise<void> {
  const timestamp = new Date().toISOString();
  const level: ObservabilityLevel = args.level ?? "error";

  const correlation = resolveCorrelation({
    requestId:
      args.requestId ??
      (args.context as Record<string, unknown> | undefined)?.requestId,
    releaseSha:
      args.releaseSha ??
      (args.context as Record<string, unknown> | undefined)?.releaseSha,
    appVersion:
      args.appVersion ??
      (args.context as Record<string, unknown> | undefined)?.appVersion ??
      (args.context as Record<string, unknown> | undefined)?.["$app_version"],
    ...clientPublicReleaseInput(),
  });

  const context: Record<string, JsonValue> = {
    ...errorToContext(args.error),
    ...(args.context ? serializeContext(args.context) : {}),
  };

  const event: ObservabilityEvent = {
    source: args.source,
    message: args.message ?? "Unhandled error",
    level,
    timestamp,
    requestId: correlation.requestId,
    releaseSha: correlation.releaseSha,
    "$app_version": correlation.appVersion,
    context,
  };

  try {
    if (typeof window !== "undefined") {
      await sendToClientEndpoint(event);
    } else {
      await sendToAxiom(event);
    }
  } catch {
    // Fail closed: observability must never break production traffic.
  }
}

/**
 * Info-level logging without error context.
 * Use for successful operations that should still be tracked.
 */
export async function reportInfo(args: {
  source: string;
  message: string;
  level?: "info" | "warn";
  requestId?: string;
  releaseSha?: string;
  appVersion?: string;
  context?: Record<string, unknown>;
}): Promise<void> {
  const timestamp = new Date().toISOString();
  const correlation = resolveCorrelation({
    requestId:
      args.requestId ??
      (args.context as Record<string, unknown> | undefined)?.requestId,
    releaseSha:
      args.releaseSha ??
      (args.context as Record<string, unknown> | undefined)?.releaseSha,
    appVersion:
      args.appVersion ??
      (args.context as Record<string, unknown> | undefined)?.appVersion ??
      (args.context as Record<string, unknown> | undefined)?.["$app_version"],
    ...clientPublicReleaseInput(),
  });

  const event: ObservabilityEvent = {
    source: args.source,
    message: args.message,
    level: args.level ?? "info",
    timestamp,
    requestId: correlation.requestId,
    releaseSha: correlation.releaseSha,
    "$app_version": correlation.appVersion,
    context: args.context ? serializeContext(args.context) : undefined,
  };

  try {
    if (typeof window !== "undefined") {
      await sendToClientEndpoint(event);
    } else {
      await sendToAxiom(event);
    }
  } catch {
    // Fail closed: observability must never break production traffic.
  }
}
