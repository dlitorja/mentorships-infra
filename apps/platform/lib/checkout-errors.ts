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
  /**
   * The field-level issue from `details[0].issue`, when the provider supplies
   * one. PayPal returns `name: "UNPROCESSABLE_ENTITY"` for a declined capture
   * with the actionable reason (e.g. `INSTRUMENT_DECLINED`) here.
   */
  issue: string | null;
  message: string;
  statusCode: number | null;
  /** Provider field-level issues, e.g. `return_url: invalid_uri`. */
  details: string[];
  /** PayPal `debug_id` / Stripe request id, for support escalation. */
  debugId: string | null;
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

  const rawDetails = (payload as { details?: unknown } | null)?.details;
  const detailEntries: Array<Record<string, unknown>> = Array.isArray(rawDetails)
    ? (rawDetails as Array<Record<string, unknown>>)
    : [];

  const issue = firstString(detailEntries[0]?.issue);

  const code = firstString(
    (payload as Record<string, unknown> | null)?.name,
    (payload as Record<string, unknown> | null)?.error,
    detailEntries[0]?.issue,
    candidate?.code
  );

  const message =
    firstString(
      (payload as Record<string, unknown> | null)?.message,
      (payload as Record<string, unknown> | null)?.error_description,
      detailEntries[0]?.description,
      candidate?.message
    ) ?? "Provider request failed";

  const statusCode =
    typeof candidate?.statusCode === "number"
      ? candidate.statusCode
      : typeof candidate?.status === "number"
        ? candidate.status
        : null;

  const details = detailEntries.slice(0, 5).map((row) => {
    const field = firstString(row.field, row.parameter);
    const fieldIssue = firstString(row.issue, row.code);
    const description = firstString(row.description, row.message);
    return [field, fieldIssue, description].filter(Boolean).join(": ");
  });

  const debugId = firstString(
    (payload as Record<string, unknown> | null)?.debug_id,
    (payload as Record<string, unknown> | null)?.request_id,
    (candidate as { requestId?: unknown } | null)?.requestId
  );

  return {
    code,
    issue,
    message: message.slice(0, 500),
    statusCode,
    details,
    debugId,
  };
}
