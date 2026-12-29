/**
 * Web-side helpers for the Convex 12-hour session change cutoff.
 *
 * Keep in sync with apps/platform/lib/neetocal/session-change-cutoff.ts.
 * Convex remains authoritative; the web route only needs the shared code and
 * result/error predicates so it can return 409 before queueing notifications
 * or deleting a Google Calendar event when a mutation is blocked.
 */

export const SESSION_CHANGE_CUTOFF_ERROR_CODE = "SESSION_CHANGE_CUTOFF" as const;
export const SESSION_CHANGE_CUTOFF_MESSAGE =
  "Changes are not allowed within 12 hours of the session start time. Please contact your instructor or administrator.";

export type SessionChangeCutoffBlockedResult = {
  ok: false;
  allowed: false;
  action: "reschedule" | "cancel";
  scheduledAt: number;
  now: number;
  cutoffAt: number;
  code: typeof SESSION_CHANGE_CUTOFF_ERROR_CODE;
  message: string;
};

export function isSessionChangeCutoffBlockedResult(
  value: unknown
): value is SessionChangeCutoffBlockedResult {
  if (value === null || typeof value !== "object") return false;
  if (!("ok" in value) || value.ok !== false) return false;
  if (!("code" in value) || value.code !== SESSION_CHANGE_CUTOFF_ERROR_CODE) {
    return false;
  }
  if (!("message" in value) || typeof value.message !== "string") return false;
  if (!("action" in value)) return false;
  return value.action === "reschedule" || value.action === "cancel";
}

/**
 * Recognizes a cutoff error thrown across a server boundary (including a
 * ConvexError carrying `data.code` or a serialized code prefix).
 */
export function isSessionChangeCutoffError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  if ("data" in error && typeof error.data === "object" && error.data !== null) {
    if ("code" in error.data && error.data.code === SESSION_CHANGE_CUTOFF_ERROR_CODE) {
      return true;
    }
  }
  if (error instanceof Error) {
    return error.message.includes(SESSION_CHANGE_CUTOFF_ERROR_CODE);
  }
  return false;
}
