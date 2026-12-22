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
 *
 * NeetoCal vendor/API update (2026-12-22, apidocs.neetocal.com):
 * - `cancellation_lead_time` and `rescheduling_lead_time` (integer minutes,
 *   min 0) are now writable through PATCH `/meetings/{meeting_sid}` and
 *   PATCH `/meeting-templates/{id}`. We configure 720 minutes for both.
 * - `template_id` propagates template settings to scheduling links.
 * - After cutoff the student cannot cancel/reschedule in NeetoCal UI; the
 *   **NeetoCal API bypasses cutoff** ("It doesn't apply to cancellations made
 *   through the API, which count as the host's"). Huckleberry must therefore
 *   keep enforcing the 12h cutoff before every cancel/reschedule API call,
 *   never relying on the vendor.
 */

export const SESSION_CHANGE_CUTOFF_HOURS = 12;
export const SESSION_CHANGE_CUTOFF_MINUTES = SESSION_CHANGE_CUTOFF_HOURS * 60;
export const SESSION_CHANGE_CUTOFF_MS =
  SESSION_CHANGE_CUTOFF_HOURS * 60 * 60 * 1000;

/**
 * Vendor field names for the 12h cutoff in NeetoCal meeting-link and
 * meeting-template PATCH payloads. API write support is available as of
 * 2026-12-22; Huckleberry still enforces the 12h cutoff before any API call
 * because the vendor documents that API cancellations bypass cutoff.
 */
export const NEETOCAL_TEMPLATE_CUTOFF_FIELDS = {
  cancel: "cancellation_lead_time",
  reschedule: "rescheduling_lead_time",
} as const;

export type NeetoCalCutoffPayload = {
  cancellation_lead_time: number;
  rescheduling_lead_time: number;
};

export type NeetoCalTemplateCutoffConfig = NeetoCalCutoffPayload & {
  template_id: string;
};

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

export class SessionChangeCutoffError extends Error {
  readonly code = SESSION_CHANGE_CUTOFF_ERROR_CODE;
  readonly data: {
    code: typeof SESSION_CHANGE_CUTOFF_ERROR_CODE;
    action: SessionChangeAction;
    scheduledAt: number;
    cutoffAt: number;
  };

  constructor(decision: SessionChangeCutoffDecision) {
    super(SESSION_CHANGE_CUTOFF_MESSAGE);
    this.name = "SessionChangeCutoffError";
    this.data = {
      code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
      action: decision.action,
      scheduledAt: decision.scheduledAt,
      cutoffAt: decision.cutoffAt,
    };
  }
}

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
  if (error instanceof SessionChangeCutoffError) return true;
  if (error === null || typeof error !== "object") return false;
  const withData = error as { data?: { code?: unknown } };
  if (withData.data?.code === SESSION_CHANGE_CUTOFF_ERROR_CODE) return true;
  if (error instanceof Error) {
    return error.message.includes(SESSION_CHANGE_CUTOFF_ERROR_CODE);
  }
  return false;
}

/**
 * Builds the cutoff fields for PATCH `/meetings/{meeting_sid}` and
 * PATCH `/meeting-templates/{id}` (12h = 720 minutes for both cancellation
 * and rescheduling). Validates the vendor's min-0 integer-minutes contract.
 * These API fields do not replace the Huckleberry pre-API gate: vendor docs
 * state API cancellations bypass cutoff.
 */
export function buildNeetoCalCutoffPayload(
  cutoffMinutes: number = SESSION_CHANGE_CUTOFF_MINUTES
): NeetoCalCutoffPayload {
  if (
    !Number.isInteger(cutoffMinutes) ||
    cutoffMinutes < 0
  ) {
    throw new RangeError(
      "cutoffMinutes must be a non-negative integer (NeetoCal API minutes)"
    );
  }
  return {
    cancellation_lead_time: cutoffMinutes,
    rescheduling_lead_time: cutoffMinutes,
  };
}

/**
 * Builds the desired NeetoCal template cutoff PATCH payload for
 * PATCH `/meeting-templates/{id}` (12h = 720 minutes for both cancellation
 * and rescheduling). API support is available now, but API cancellations
 * still bypass cutoff, so this never replaces the Huckleberry server gate.
 */
export function buildNeetoCalTemplateCutoffConfig(
  templateId: string | null | undefined,
  cutoffMinutes: number = SESSION_CHANGE_CUTOFF_MINUTES
): NeetoCalTemplateCutoffConfig {
  const id = (templateId ?? "").trim();
  if (!id) {
    throw new RangeError(
      "A NeetoCal template id is required to configure cancellation/rescheduling cutoff fields"
    );
  }
  return {
    template_id: id,
    ...buildNeetoCalCutoffPayload(cutoffMinutes),
  };
}

/**
 * Mandatory Huckleberry guard to call immediately before any NeetoCal
 * cancel/reschedule API request. Throws a typed cutoff error inside the 12h
 * window; vendor docs explicitly say API cancellations bypass cutoff, so
 * vendor API/UI behavior must never be trusted.
 */
export function assertSessionChangeAllowedForNeetoCalApi(args: {
  scheduledAt: number;
  now: number;
  action: SessionChangeAction;
}): SessionChangeCutoffDecision {
  const decision = evaluateSessionChangeCutoff(args);
  if (!decision.allowed) {
    throw new SessionChangeCutoffError(decision);
  }
  return decision;
}
