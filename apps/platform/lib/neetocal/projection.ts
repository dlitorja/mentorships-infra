/**
 * Projection state machine for the B2 NeetoCal mirror.
 *
 * A Convex session is the truth; projecting it to the vendor can fail without
 * changing the session. This module keeps the retry policy pure so it can be
 * tested without a vendor account.
 */

export type CalendarSyncStatus = "pending" | "synced" | "failed" | "skipped";

export type ProjectionOutcome =
  | "success"
  | "slot_conflict"
  | "retryable"
  | "permanent";

export type ProjectionState = {
  status: CalendarSyncStatus;
  attempts: number;
  error?: string;
};

export const MAX_PROJECTION_ATTEMPTS = 5;
const BASE_RETRY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60 * 1000;

/**
 * Applies a projection outcome.
 *
 * - success: synced, attempts retained for diagnostics.
 * - slot_conflict: skipped (the Convex session should be rolled back by the
 *   booking coordinator, not retried forever).
 * - retryable: failed, attempts + 1; retry while under the cap.
 * - permanent: failed at the cap, so no further automatic retry.
 */
export function applyProjectionOutcome(
  state: ProjectionState,
  outcome: ProjectionOutcome,
  error?: string
): ProjectionState {
  switch (outcome) {
    case "success":
      return { status: "synced", attempts: state.attempts };
    case "slot_conflict":
      return {
        status: "skipped",
        attempts: state.attempts + 1,
        error: error ?? "Vendor slot conflict",
      };
    case "retryable":
      return {
        status: "failed",
        attempts: state.attempts + 1,
        error: error ?? "Vendor projection failed",
      };
    case "permanent":
      return {
        status: "failed",
        attempts: MAX_PROJECTION_ATTEMPTS,
        error: error ?? "Vendor projection failed permanently",
      };
  }
}

export function shouldRetryProjection(state: ProjectionState): boolean {
  return (
    (state.status === "pending" || state.status === "failed") &&
    state.attempts < MAX_PROJECTION_ATTEMPTS
  );
}

/** 1m, 2m, 4m, 8m, capped at 1h. */
export function projectionRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 10));
  return Math.min(BASE_RETRY_MS * 2 ** exponent, MAX_RETRY_MS);
}
