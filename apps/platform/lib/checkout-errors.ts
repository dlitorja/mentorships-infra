/**
 * Normalizes a provider SDK error into something safe to store and log.
 *
 * Checkout used to return only "Checkout failed" and write nothing to the
 * order, so a broken PayPal credential pair was diagnosable only from
 * deployment logs. This extracts the provider's own code/message (never the
 * request headers or credentials) so `orders.failureCode` records why.
 */
export type ProviderFailure = {
  code: string | null;
  message: string;
  statusCode: number | null;
};

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

export function describeProviderError(error: unknown): ProviderFailure {
  const candidate = error as
    | {
        statusCode?: unknown;
        status?: unknown;
        code?: unknown;
        message?: unknown;
        result?: Record<string, unknown>;
        body?: Record<string, unknown>;
        response?: Record<string, unknown>;
      }
    | null
    | undefined;

  const payload = candidate?.result ?? candidate?.body ?? candidate?.response ?? null;

  const details = Array.isArray((payload as { details?: unknown } | null)?.details)
    ? ((payload as { details: Array<Record<string, unknown>> }).details)
    : [];

  const code = firstString(
    (payload as Record<string, unknown> | null)?.name,
    (payload as Record<string, unknown> | null)?.error,
    details[0]?.issue,
    candidate?.code
  );

  const message =
    firstString(
      (payload as Record<string, unknown> | null)?.message,
      (payload as Record<string, unknown> | null)?.error_description,
      details[0]?.description,
      candidate?.message
    ) ?? "Provider request failed";

  const statusCode =
    typeof candidate?.statusCode === "number"
      ? candidate.statusCode
      : typeof candidate?.status === "number"
        ? candidate.status
        : null;

  return { code, message: message.slice(0, 500), statusCode };
}
