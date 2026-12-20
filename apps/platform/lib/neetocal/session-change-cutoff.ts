/**
 * Huckleberry-enforced 12-hour free reschedule/cancel cutoff fallback (N3-A).
 *
 * The server (Convex mutation `Date.now()`) is authoritative; this module is
 * pure so both the mutation gate and API/UI paths/tests share one definition.
 * No client-supplied "now" is accepted by the authoritative gate.
 *
 * Boundary (approved Step79 N3 packet):
 *   cutoffAt = scheduledAt - 12h
 *   allowed  when now <= cutoffAt   (exactly 12h before is allowed)
 *   blocked  when now >  cutoffAt   (inside 12h is blocked)
 *
 * The 12h duration is absolute UTC milliseconds; display/DST behavior is
 * handled by the caller's timezone formatter (`apps/platform/lib/timezone.ts`).
 * No fee/refund/payment behavior is part of this cutoff.
 */

export const SESSION_CHANGE_CUTOFF_HOURS = 12;
export const SESSION_CHANGE_CUTOFF_MS =
  SESSION_CHANGE_CUTOFF_HOURS * 60 * 60 * 1000;

export const SESSION_CHANGE_CUTOFF_ERROR_CODE = "SESSION_CHANGE_CUTOFF" as const;
export const SESSION_CHANGE_CUTOFF_MESSAGE =
  "Changes are not allowed within 12 hours of the session start time. Please contact your instructor or administrator.";

export type SessionChangeAction = "reschedule" | "cancel";

export type SessionChangeCutoffDecision = {
  action: SessionChangeAction;
  scheduledAt: number;
  now: number;
  cutoffAt: number;
  /** Milliseconds until the cutoff (negative/zero if already inside cutoff). */
  msUntilCutoff: number;
  allowed: boolean;
  code?: typeof SESSION_CHANGE_CUTOFF_ERROR_CODE;
  message?: string;
};

export type SessionChangeCutoffBlockedResult = {
  ok: false;
  allowed: false;
  action: SessionChangeAction;
  scheduledAt: number;
  now: number;
  cutoffAt: number;
  code: typeof SESSION_CHANGE_CUTOFF_ERROR_CODE;
  message: string;
};

function assertFiniteTimestamp(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite epoch millisecond value`);
  }
}

/** Returns the UTC millisecond instant at which free changes stop being allowed. */
export function getSessionChangeCutoffAt(scheduledAt: number): number {
  assertFiniteTimestamp(scheduledAt, "scheduledAt");
  return scheduledAt - SESSION_CHANGE_CUTOFF_MS;
}

/**
 * Evaluates the cutoff. Allowed at/before `scheduledAt - 12h`; blocked after.
 * Callers must pass a trusted server time for `now` on authoritative paths.
 */
export function evaluateSessionChangeCutoff(args: {
  scheduledAt: number;
  now: number;
  action: SessionChangeAction;
}): SessionChangeCutoffDecision {
  assertFiniteTimestamp(args.scheduledAt, "scheduledAt");
  assertFiniteTimestamp(args.now, "now");
  const cutoffAt = getSessionChangeCutoffAt(args.scheduledAt);
  const allowed = args.now <= cutoffAt;
  const msUntilCutoff = cutoffAt - args.now;
  if (allowed) {
    return {
      action: args.action,
      scheduledAt: args.scheduledAt,
      now: args.now,
      cutoffAt,
      msUntilCutoff,
      allowed: true,
    };
  }
  return {
    action: args.action,
    scheduledAt: args.scheduledAt,
    now: args.now,
    cutoffAt,
    msUntilCutoff,
    allowed: false,
    code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
    message: SESSION_CHANGE_CUTOFF_MESSAGE,
  };
}

/**
 * Display/UI hint helper: true when changes are blocked (now is after cutoff).
 * Server mutation/API checks remain authoritative; a skewed client clock can
 * only affect the hint, never enforcement.
 */
export function isSessionChangeCutoffPassed(
  scheduledAt: number,
  now: number
): boolean {
  return !evaluateSessionChangeCutoff({
    scheduledAt,
    now,
    action: "reschedule",
  }).allowed;
}

export function buildSessionChangeCutoffBlockedResult(
  decision: SessionChangeCutoffDecision
): SessionChangeCutoffBlockedResult {
  if (decision.allowed) {
    throw new RangeError("Cannot build a blocked result from an allowed decision");
  }
  return {
    ok: false,
    allowed: false,
    action: decision.action,
    scheduledAt: decision.scheduledAt,
    now: decision.now,
    cutoffAt: decision.cutoffAt,
    code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
    message: SESSION_CHANGE_CUTOFF_MESSAGE,
  };
}

export function isSessionChangeCutoffBlockedResult(
  value: unknown
): value is SessionChangeCutoffBlockedResult {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<SessionChangeCutoffBlockedResult>;
  return (
    candidate.ok === false &&
    candidate.code === SESSION_CHANGE_CUTOFF_ERROR_CODE &&
    typeof candidate.message === "string" &&
    (candidate.action === "reschedule" || candidate.action === "cancel")
  );
}

/**
 * Recognizes a cutoff error thrown across a server boundary (including a
 * ConvexError carrying `data.code` or a serialized code prefix). Used so API
 * routes map either returned blocked results or thrown cutoff errors to 409.
 */
export function isSessionChangeCutoffError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const withData = error as { data?: { code?: unknown } };
  if (withData.data?.code === SESSION_CHANGE_CUTOFF_ERROR_CODE) return true;
  if (error instanceof Error) {
    return error.message.includes(SESSION_CHANGE_CUTOFF_ERROR_CODE);
  }
  return false;
}
