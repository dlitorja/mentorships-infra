/**
 * Date-only formatting for user-facing access-review and pack surfaces.
 *
 * Access review is a **date**, not an instant. Pack `expiresAt` values are
 * written from `<input type="date">` as UTC midnight (`2026-12-04T00:00:00Z`).
 * Rendering them with `toLocaleDateString()` uses the runtime timezone:
 * a server component (UTC) shows 12/04 while a browser in UTC-5 shows
 * 12/03 for the same value. That is the HUC-194 12/3 vs 12/4 discrepancy.
 *
 * Always format access-review values through this module, with an explicit
 * timezone. The default is UTC because that is how the value is stored.
 */

export type DateValue = number | string | Date | null | undefined;

const DATE_ONLY_FORMATTER = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

function toMillis(value: DateValue): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Formats an access-review date without timezone drift.
 *
 * @param value epoch millis, ISO string, or Date
 * @param timeZone IANA timezone; defaults to UTC (the storage zone)
 */
export function formatAccessReviewDate(
  value: DateValue,
  timeZone: string = "UTC"
): string {
  const ms = toMillis(value);
  if (ms === null) return "—";

  if (timeZone === "UTC") {
    return DATE_ONLY_FORMATTER.format(new Date(ms));
  }

  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone,
  }).format(new Date(ms));
}

/**
 * `YYYY-MM-DD` for an `<input type="date">`, in UTC.
 * Returns an empty string for null/invalid values.
 */
export function toDateInputValue(value: DateValue): string {
  const ms = toMillis(value);
  if (ms === null) return "";
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Converts an `<input type="date">` value (`YYYY-MM-DD`) to UTC midnight.
 * Returns null for an empty or invalid value.
 */
export function dateInputToUtcMillis(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }

  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    // Reject impossible dates such as 2026-02-31 instead of rolling over.
    return null;
  }

  return ms;
}
