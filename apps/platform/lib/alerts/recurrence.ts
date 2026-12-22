/**
 * PostHog issue resolution requires an explicit recurrence check.
 *
 * A quiet period alone is not evidence that an issue is resolved: a low-volume
 * error can simply not have happened yet. Resolution is allowed only after a
 * recurrence window has elapsed and a fresh check has recorded zero
 * occurrences. Any observed recurrence refuses resolution so the issue stays
 * open.
 */

export const DEFAULT_RECURRENCE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MIN_RECURRENCE_WINDOW_MS = 60 * 1000;
export const MAX_RECURRENCE_CHECK_AGE_MS = 5 * 60 * 1000;
const ISSUE_ID = /^[A-Za-z0-9_.:-]{1,160}$/;

export type PostHogRecurrenceCheck = {
  issueId: string;
  checkedAt: number;
  windowStart: number;
  windowEnd: number;
  lastSeenAt: number;
  observedOccurrences: number;
};

export type PostHogResolutionInput = {
  issueId: unknown;
  now: number;
  lastSeenAt: number;
  recurrenceWindowMs?: number;
  check?: Partial<PostHogRecurrenceCheck> | null;
};

export type PostHogResolutionReason =
  | "resolved_after_clean_window"
  | "invalid_issue_id"
  | "invalid_timestamps"
  | "window_not_elapsed"
  | "missing_recurrence_check"
  | "invalid_recurrence_check"
  | "stale_recurrence_check"
  | "recurrence_observed";

export type PostHogResolutionDecision =
  | {
      resolve: true;
      reason: "resolved_after_clean_window";
      recordedCheck: PostHogRecurrenceCheck;
    }
  | {
      resolve: false;
      reason: Exclude<PostHogResolutionReason, "resolved_after_clean_window">;
    };

function isSafeIssueId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    ISSUE_ID.test(value.trim()) &&
    !/^(?:null|undefined|unknown|placeholder)$/i.test(value.trim())
  );
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Deterministic resolution decision. `check` is the recorded recurrence-check
 * result; it must cover the full elapsed window and be fresh at `now`.
 */
export function evaluatePostHogResolution(
  input: PostHogResolutionInput
): PostHogResolutionDecision {
  if (!isSafeIssueId(input.issueId)) {
    return { resolve: false, reason: "invalid_issue_id" };
  }
  if (!validTimestamp(input.now) || !validTimestamp(input.lastSeenAt)) {
    return { resolve: false, reason: "invalid_timestamps" };
  }

  const requestedWindow =
    typeof input.recurrenceWindowMs === "number" &&
    Number.isFinite(input.recurrenceWindowMs)
      ? input.recurrenceWindowMs
      : DEFAULT_RECURRENCE_WINDOW_MS;
  const windowMs = Math.max(MIN_RECURRENCE_WINDOW_MS, requestedWindow);

  if (input.lastSeenAt > input.now) {
    return { resolve: false, reason: "invalid_timestamps" };
  }
  const windowEnd = input.lastSeenAt + windowMs;
  if (input.now < windowEnd) {
    return { resolve: false, reason: "window_not_elapsed" };
  }

  const check = input.check;
  if (!check || typeof check !== "object") {
    return { resolve: false, reason: "missing_recurrence_check" };
  }

  if (
    !isSafeIssueId(check.issueId) ||
    check.issueId.trim() !== input.issueId.trim() ||
    !validTimestamp(check.checkedAt) ||
    !validTimestamp(check.windowStart) ||
    !validTimestamp(check.windowEnd) ||
    !validTimestamp(check.lastSeenAt) ||
    typeof check.observedOccurrences !== "number" ||
    !Number.isInteger(check.observedOccurrences) ||
    check.observedOccurrences < 0
  ) {
    return { resolve: false, reason: "invalid_recurrence_check" };
  }

  if (
    check.lastSeenAt !== input.lastSeenAt ||
    check.windowStart > input.lastSeenAt ||
    check.windowEnd < windowEnd
  ) {
    return { resolve: false, reason: "invalid_recurrence_check" };
  }
  if (check.windowEnd > check.checkedAt) {
    return { resolve: false, reason: "invalid_recurrence_check" };
  }

  if (check.checkedAt > input.now) {
    return { resolve: false, reason: "invalid_recurrence_check" };
  }
  if (input.now - check.checkedAt > MAX_RECURRENCE_CHECK_AGE_MS) {
    return { resolve: false, reason: "stale_recurrence_check" };
  }
  if (check.checkedAt < windowEnd) {
    return { resolve: false, reason: "invalid_recurrence_check" };
  }
  if (check.observedOccurrences > 0) {
    return { resolve: false, reason: "recurrence_observed" };
  }

  return {
    resolve: true,
    reason: "resolved_after_clean_window",
    recordedCheck: {
      issueId: input.issueId.trim(),
      checkedAt: check.checkedAt,
      windowStart: check.windowStart,
      windowEnd: check.windowEnd,
      lastSeenAt: check.lastSeenAt,
      observedOccurrences: check.observedOccurrences,
    },
  };
}

/** Convenience predicate; resolution also requires `recordedCheck` storage. */
export function shouldResolvePostHogIssue(
  input: PostHogResolutionInput
): boolean {
  const decision = evaluatePostHogResolution(input);
  return decision.resolve && decision.recordedCheck.observedOccurrences === 0;
}
