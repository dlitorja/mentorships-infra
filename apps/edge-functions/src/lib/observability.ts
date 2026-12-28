import { redactLogString, sanitizeLogContext } from "./log-redaction";

export function logInfo(
  source: string,
  message: string,
  context?: Record<string, unknown>
) {
  console.log(
    JSON.stringify({
      level: "info",
      source,
      message: redactLogString(message),
      context: context ? sanitizeLogContext(context) : undefined,
    })
  );
}

export function logError(
  source: string,
  error: unknown,
  message: string,
  context?: Record<string, unknown>
) {
  const errorMessage = error instanceof Error ? error.message : String(error);
  console.error(
    JSON.stringify({
      level: "error",
      source,
      message: redactLogString(message),
      error: redactLogString(errorMessage),
      context: context ? sanitizeLogContext(context) : undefined,
    })
  );
}
