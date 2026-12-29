/**
 * PostHog alert policy → existing Discord ops-alert path.
 *
 * Scope (staging-first, default-off):
 * - Page only for production new issues, regressions, spikes, and
 *   checkout/booking/workspace/payment errors.
 * - Low-severity relevant signals are batched into a digest; unrelated noise
 *   is ignored.
 * - Payloads contain validated IDs, an allowlisted error code, and shared
 *   correlation fields only. Raw messages, emails, bodies, tokens, and signed
 *   URLs are never accepted into the alert payload.
 * - Delivery requires explicit opt-in flags and stays dry-run by default.
 */

import { sendOpsAlert, type OpsAlertArgs } from "@/lib/ops-alerts";
import {
  resolveCorrelation,
  toPostHogCorrelationProperties,
  type CorrelationContext,
} from "./correlation";
import {
  normalizeAlertEntityId,
  validateAlertEntityIds,
} from "./entity-guards";
import { addDigestItem, type DigestEntry } from "./digest";

export const POSTHOG_ALERT_ENV = {
  enabled: "POSTHOG_ALERTS_ENABLED",
  dryRun: "POSTHOG_ALERTS_DRY_RUN",
  discordEnabled: "POSTHOG_ALERTS_DISCORD_ENABLED",
  recurrenceWindowMs: "POSTHOG_ALERTS_RECURRENCE_WINDOW_MS",
} as const;

export const POSTHOG_ALERT_DEDUPE_MS = 15 * 60 * 1000;
export const POSTHOG_DIGEST_DEDUPE_MS = 24 * 60 * 60 * 1000;

export type PostHogAlertCategory =
  | "new_issue"
  | "regression"
  | "spike"
  | "checkout_error"
  | "booking_error"
  | "workspace_error"
  | "payment_error";

export type PostHogAlertSignal = {
  /** Deployment environment; only exact `production` may page. */
  environment?: unknown;
  /** new | regression | spike | error (common synonyms accepted). */
  issueKind?: unknown;
  /** checkout | booking | workspace | payment. */
  domain?: unknown;
  eventName?: unknown;
  severity?: unknown;
  issueId?: unknown;
  errorCode?: unknown;
  productId?: unknown;
  workspaceId?: unknown;
  occurrenceCount?: unknown;
  requestId?: unknown;
  releaseSha?: unknown;
  appVersion?: unknown;
  occurredAt?: unknown;
};

export type SafePostHogAlertContext = {
  category: PostHogAlertCategory;
  issueId: string;
  productId: string;
  workspaceId?: string;
  domain?: "checkout" | "booking" | "workspace" | "payment";
  errorCode?: string;
  eventName?: string;
  occurrenceCount: number;
  environment: "production";
  requestId: string;
  releaseSha: string;
  $app_version: string;
};

export type PostHogAlertDecision =
  | {
      route: "drop";
      reason: string;
      correlation: CorrelationContext;
    }
  | {
      route: "ignore";
      reason: "unrelated_noise";
      correlation: CorrelationContext;
    }
  | {
      route: "digest";
      category: PostHogAlertCategory;
      dedupeKey: string;
      dedupeWindowMs: number;
      digestItem: DigestEntry;
      safeContext: SafePostHogAlertContext;
      correlation: CorrelationContext;
    }
  | {
      route: "page";
      category: PostHogAlertCategory;
      dedupeKey: string;
      dedupeWindowMs: number;
      opsAlertArgs: OpsAlertArgs;
      safeContext: SafePostHogAlertContext;
      correlation: CorrelationContext;
    };

type SeverityBand = "high" | "warning" | "low";
type IssueKind = "new" | "regression" | "spike" | "error";
type AlertDomain = "checkout" | "booking" | "workspace" | "payment";

const ISSUE_LABEL: Record<PostHogAlertCategory, string> = {
  new_issue: "new production issue",
  regression: "production regression",
  spike: "production error spike",
  checkout_error: "checkout error",
  booking_error: "booking error",
  workspace_error: "workspace error",
  payment_error: "payment error",
};

const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function token(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed || null;
}

function normalizeKind(value: unknown): IssueKind | null {
  const raw = token(value);
  if (!raw) return null;
  if (raw === "new" || raw.includes("new_issue") || raw.includes("issue_new") || raw.includes("created") || raw.includes("opened")) {
    return "new";
  }
  if (raw.includes("regression") || raw.includes("regressed") || raw.includes("reopen")) {
    return "regression";
  }
  if (raw.includes("spike") || raw.includes("spiking")) return "spike";
  if (raw.includes("error") || raw.includes("exception") || raw.includes("failure")) {
    return "error";
  }
  return null;
}

function normalizeDomain(input: PostHogAlertSignal): AlertDomain | null {
  const explicit = token(input.domain);
  const haystack = `${explicit ?? ""} ${token(input.eventName) ?? ""}`.toLowerCase();
  if (haystack.includes("checkout")) return "checkout";
  if (haystack.includes("booking")) return "booking";
  if (haystack.includes("workspace")) return "workspace";
  if (
    haystack.includes("payment") ||
    haystack.includes("billing") ||
    haystack.includes("refund") ||
    haystack.includes("charge") ||
    haystack.includes("capture") ||
    haystack.includes("invoice") ||
    haystack.includes("stripe") ||
    haystack.includes("paypal")
  ) {
    return "payment";
  }
  return null;
}

function severityBand(value: unknown): SeverityBand | null {
  const raw = token(value);
  if (!raw) return null;
  if (
    raw === "critical" ||
    raw === "fatal" ||
    raw === "error" ||
    raw === "high" ||
    raw === "severe"
  ) {
    return "high";
  }
  if (raw === "warning" || raw === "warn" || raw === "medium") {
    return "warning";
  }
  if (raw === "info" || raw === "low" || raw === "debug" || raw === "notice") {
    return "low";
  }
  return null;
}

function safeErrorCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_CODE.test(trimmed)) return undefined;
  if (/^(?:null|undefined|unknown|placeholder|\[sensitive\])$/i.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function safeEventName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_CODE.test(trimmed)) return undefined;
  if (/@|https?:\/\//i.test(trimmed)) return undefined;
  return trimmed;
}

function positiveOccurrenceCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  const floored = Math.floor(value);
  if (floored < 1) return 1;
  return Math.min(floored, 1_000_000_000);
}

function categoryFor(
  kind: IssueKind | null,
  domain: AlertDomain | null
): PostHogAlertCategory | null {
  if (kind === "new") return "new_issue";
  if (kind === "regression") return "regression";
  if (kind === "spike") return "spike";
  if (domain) return `${domain}_error`;
  return null;
}

function isProductionEnvironment(
  signal: PostHogAlertSignal,
  env: Record<string, string | undefined>
): boolean {
  const raw = token(
    signal.environment ??
      env.VERCEL_TARGET_ENV ??
      env.VERCEL_ENV ??
      env.NODE_ENV
  );
  return raw === "production";
}

export function buildPostHogAlertDecision(
  signal: PostHogAlertSignal,
  options: {
    now?: number;
    env?: Record<string, string | undefined>;
  } = {}
): PostHogAlertDecision {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const correlation = resolveCorrelation(
    {
      requestId: signal.requestId,
      releaseSha: signal.releaseSha,
      appVersion: signal.appVersion,
    },
    env
  );

  const kind = normalizeKind(signal.issueKind);
  const domain = normalizeDomain(signal);
  const category = categoryFor(kind, domain);
  if (!category) {
    return {
      route: "ignore",
      reason: "unrelated_noise",
      correlation,
    };
  }

  if (!isProductionEnvironment(signal, env)) {
    return {
      route: "drop",
      reason: "non_production",
      correlation,
    };
  }

  const issueId = normalizeAlertEntityId(signal.issueId);
  if (!issueId) {
    return {
      route: "drop",
      reason: "missing_or_invalid_issue_id",
      correlation,
    };
  }

  const entity = validateAlertEntityIds({
    productId: signal.productId,
    workspaceId: signal.workspaceId,
    requireProductId: true,
    requireWorkspaceId: domain !== null,
  });
  if (!entity.ok) {
    return {
      route: "drop",
      reason: entity.reason,
      correlation,
    };
  }

  const explicitSeverity = severityBand(signal.severity);
  const severity: SeverityBand = explicitSeverity ?? "high";

  const eventName = safeEventName(signal.eventName);
  const errorCode = safeErrorCode(signal.errorCode);
  const occurrenceCount = positiveOccurrenceCount(signal.occurrenceCount);
  const safeContext: SafePostHogAlertContext = {
    category,
    issueId,
    productId: entity.productId,
    ...(entity.workspaceId ? { workspaceId: entity.workspaceId } : {}),
    ...(domain ? { domain } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(eventName ? { eventName } : {}),
    occurrenceCount,
    environment: "production",
    requestId: correlation.requestId,
    releaseSha: correlation.releaseSha,
    $app_version: correlation.appVersion,
  };
  const occurredAt =
    typeof signal.occurredAt === "number" &&
    Number.isFinite(signal.occurredAt) &&
    signal.occurredAt >= 0
      ? Math.floor(signal.occurredAt)
      : now;
  const scope = `${entity.productId}:${entity.workspaceId ?? "product"}`;
  const groupKey = `posthog:${category}:${scope}:${issueId}`;

  if (severity !== "high") {
    const [digestItem] = addDigestItem(
      [],
      {
        groupKey,
        event: `posthog.digest.${category}`,
        occurredAt,
        severity: severity === "low" ? "info" : "warning",
      },
      now
    );
    return {
      route: "digest",
      category,
      dedupeKey: `posthog.digest:${groupKey}`,
      dedupeWindowMs: POSTHOG_DIGEST_DEDUPE_MS,
      digestItem,
      safeContext,
      correlation,
    };
  }

  const dedupeKey = `posthog.page:${groupKey}`;
  const opsAlertArgs: OpsAlertArgs = {
    severity: "critical",
    event: `posthog.${category}`,
    message: `PostHog production alert: ${ISSUE_LABEL[category]}`,
    source: "posthog.alert-policy",
    entityId: entity.workspaceId ?? entity.productId,
    dedupeKey,
    dedupeWindowMs: POSTHOG_ALERT_DEDUPE_MS,
    context: safeContext,
  };

  return {
    route: "page",
    category,
    dedupeKey,
    dedupeWindowMs: POSTHOG_ALERT_DEDUPE_MS,
    opsAlertArgs,
    safeContext,
    correlation,
  };
}

export function isPostHogAlertingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.POSTHOG_ALERTS_ENABLED === "true";
}

/** Defaults true; real delivery requires explicitly setting this to "false". */
export function isPostHogAlertingDryRun(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.POSTHOG_ALERTS_DRY_RUN !== "false";
}

export function isPostHogDiscordConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (
    env.POSTHOG_ALERTS_DISCORD_ENABLED === "true" &&
    Boolean(env.ALERT_WEBHOOK_URL)
  );
}

export type PostHogAlertDispatchDeps = {
  env?: Record<string, string | undefined>;
  now?: number;
  sendAlert?: (args: OpsAlertArgs) => Promise<{
    sent: boolean;
    deduped?: boolean;
    reason?: string;
  }>;
  recordDigest?: (entry: DigestEntry) => Promise<unknown> | unknown;
};

export type PostHogAlertDispatchResult =
  | { route: "drop" | "ignore"; delivered: false; reason: string }
  | {
      route: "digest";
      delivered: false;
      queued: boolean;
      reason?: string;
      digestItem: DigestEntry;
    }
  | {
      route: "page";
      delivered: boolean;
      dryRun: boolean;
      reason?: string;
      opsAlertArgs: OpsAlertArgs;
      result?: { sent: boolean; deduped?: boolean; reason?: string };
    };

/**
 * Staging-first dispatch. Default-off and dry-run default true; no Discord
 * request is made unless all explicit gates are open and the webhook exists.
 */
export async function dispatchPostHogAlertSignal(
  signal: PostHogAlertSignal,
  deps: PostHogAlertDispatchDeps = {}
): Promise<PostHogAlertDispatchResult> {
  const env = deps.env ?? process.env;
  const decision = buildPostHogAlertDecision(signal, {
    env,
    now: deps.now,
  });

  if (decision.route === "drop" || decision.route === "ignore") {
    return {
      route: decision.route,
      delivered: false,
      reason: decision.reason,
    };
  }

  if (decision.route === "digest") {
    if (!isPostHogAlertingEnabled(env) || isPostHogAlertingDryRun(env)) {
      return {
        route: "digest",
        delivered: false,
        queued: false,
        reason: !isPostHogAlertingEnabled(env)
          ? "disabled"
          : "dry_run",
        digestItem: decision.digestItem,
      };
    }
    if (!deps.recordDigest) {
      return {
        route: "digest",
        delivered: false,
        queued: false,
        reason: "digest_sink_not_configured",
        digestItem: decision.digestItem,
      };
    }
    try {
      await deps.recordDigest(decision.digestItem);
      return {
        route: "digest",
        delivered: false,
        queued: true,
        digestItem: decision.digestItem,
      };
    } catch {
      return {
        route: "digest",
        delivered: false,
        queued: false,
        reason: "digest_sink_failed",
        digestItem: decision.digestItem,
      };
    }
  }

  if (!isPostHogAlertingEnabled(env)) {
    return {
      route: "page",
      delivered: false,
      dryRun: true,
      reason: "disabled",
      opsAlertArgs: decision.opsAlertArgs,
    };
  }
  if (isPostHogAlertingDryRun(env)) {
    return {
      route: "page",
      delivered: false,
      dryRun: true,
      reason: "dry_run",
      opsAlertArgs: decision.opsAlertArgs,
    };
  }
  if (!isPostHogDiscordConfigured(env)) {
    return {
      route: "page",
      delivered: false,
      dryRun: true,
      reason: "discord_not_configured",
      opsAlertArgs: decision.opsAlertArgs,
    };
  }

  const sendAlert = deps.sendAlert ?? sendOpsAlert;
  try {
    const result = await sendAlert(decision.opsAlertArgs);
    return {
      route: "page",
      delivered: result.sent,
      dryRun: false,
      ...(result.reason ? { reason: result.reason } : {}),
      opsAlertArgs: decision.opsAlertArgs,
      result,
    };
  } catch {
    return {
      route: "page",
      delivered: false,
      dryRun: false,
      reason: "send_failed",
      opsAlertArgs: decision.opsAlertArgs,
    };
  }
}

/** Convenience helper for code paths that also emit PostHog properties. */
export function buildPostHogAlertEventProperties(
  signal: PostHogAlertSignal
): Record<string, unknown> {
  const correlation = resolveCorrelation(
    {
      requestId: signal.requestId,
      releaseSha: signal.releaseSha,
      appVersion: signal.appVersion,
    },
    process.env
  );
  const domain = normalizeDomain(signal);
  const productId = normalizeAlertEntityId(signal.productId);
  const workspaceId = normalizeAlertEntityId(signal.workspaceId);
  const issueId = normalizeAlertEntityId(signal.issueId);
  return {
    ...toPostHogCorrelationProperties(correlation),
    ...(issueId ? { issue_id: issueId } : {}),
    ...(productId ? { product_id: productId } : {}),
    ...(workspaceId ? { workspace_id: workspaceId } : {}),
    ...(domain ? { alert_domain: domain } : {}),
  };
}
