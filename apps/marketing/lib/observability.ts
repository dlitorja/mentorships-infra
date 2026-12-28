import {
  isDroppedLogKey,
  redactLogString,
  sanitizeLogContext,
  sanitizeLogValue,
} from "./log-redaction";

export type ObservabilityLevel = "debug" | "info" | "warn" | "error";

type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };

type ObservabilityEvent = {
  message: string;
  level: ObservabilityLevel;
  timestamp: string;
  source: string;
  context?: Record<string, JsonValue>;
};

function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  const ac = new AbortController();
  const id = setTimeout(() => ac.abort(new DOMException("Timeout", "TimeoutError")), ms);
  return ac.signal;
}

function toJsonValue(value: unknown): JsonValue {
  return sanitizeLogValue(value) as JsonValue;
}

const MAX_ERROR_PROPERTY_CHARS = 4000;

function errorProperties(error: Error): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(error as unknown as Record<string, unknown>)) {
    if (key === "name" || key === "message" || key === "stack") continue;
    if (isDroppedLogKey(key)) continue;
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
      out[key] = redactLogString(String(value));
    }
  }
  return out;
}

function errorToContext(error: unknown): Record<string, JsonValue> {
  if (error === null || error === undefined) {
    return {};
  }

  if (error instanceof Error) {
    return {
      errorName: redactLogString(error.name),
      errorMessage: redactLogString(error.message),
      // Stack can contain paths; keep it, but redact and truncate.
      errorStack:
        typeof error.stack === "string"
          ? redactLogString(error.stack.slice(0, 4000))
          : null,
      ...errorProperties(error),
    };
  }

  return {
    errorName: "UnknownError",
    errorMessage: redactLogString(
      typeof error === "string" ? error : JSON.stringify(toJsonValue(error))
    ),
  };
}

async function sendToAxiom(event: ObservabilityEvent): Promise<void> {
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
  return sanitizeLogContext(context) as Record<string, JsonValue>;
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
  context?: Record<string, unknown>;
}): Promise<void> {
  const timestamp = new Date().toISOString();
  const level: ObservabilityLevel = args.level ?? "error";

  const context: Record<string, JsonValue> = sanitizeLogContext({
    ...errorToContext(args.error),
    ...(args.context ?? {}),
  }) as Record<string, JsonValue>;

  const event: ObservabilityEvent = {
    source: args.source,
    message: redactLogString(args.message ?? "Unhandled error"),
    level,
    timestamp,
    context,
  };

  try {
    await sendToAxiom(event);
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
  context?: Record<string, unknown>;
}): Promise<void> {
  const timestamp = new Date().toISOString();

  const event: ObservabilityEvent = {
    source: args.source,
    message: redactLogString(args.message),
    level: args.level ?? "info",
    timestamp,
    context: args.context ? serializeContext(args.context) : undefined,
  };

  try {
    await sendToAxiom(event);
  } catch {
    // Fail closed: observability must never break production traffic.
  }
}
