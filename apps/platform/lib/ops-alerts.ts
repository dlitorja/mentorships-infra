import { convexServerCall } from "@/lib/convex-server-call";

/**
 * Operator alerts (W6).
 *
 * Delivered to the Discord incoming webhook in `ALERT_WEBHOOK_URL` (D-3),
 * deliberately independent of Resend so an email outage can still alert.
 * Dedupe lives in Convex (`opsAlerts`), which also gives the Admin dashboard a
 * durable record; if Convex is unreachable the alert is still delivered
 * without dedupe — alerting must not depend on the system being healthy.
 *
 * Never throws: a broken alert channel must not break checkout or a webhook.
 */

export type OpsAlertSeverity = "critical" | "warning" | "info";

export type OpsAlertArgs = {
  severity: OpsAlertSeverity;
  /** Stable event name, e.g. `fulfilment.failed`. Shown in the alert. */
  event: string;
  message: string;
  source?: string;
  /** The order/payment/capture id this alert is about. */
  entityId?: string;
  /**
   * Overrides the default `event:entityId` key. Use when the same entity can
   * raise different alerts (or when there is no entity).
   */
  dedupeKey?: string;
  /** Defaults to 30 minutes. Use e.g. 24h for "once per order" crons. */
  dedupeWindowMs?: number;
  context?: Record<string, unknown>;
};

export type OpsAlertResult = {
  sent: boolean;
  deduped?: boolean;
  reason?: string;
};

const SENSITIVE_KEY =
  /(token|secret|password|authorization|cookie|api[-_]?key|credential)/i;
const MAX_CONTEXT_CHARS = 1200;
const MAX_CONTENT_CHARS = 1900;

const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    // Provider errors can echo the recipient. The domain is enough for
    // diagnosis; the mailbox is not.
    const scrubbed = value.replace(EMAIL_IN_TEXT, "[email]");
    return scrubbed.length > 300 ? `${scrubbed.slice(0, 300)}…` : scrubbed;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 4) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((entry) => redact(entry, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>
    )) {
      if (SENSITIVE_KEY.test(key)) continue;
      out[key] = redact(entry, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** Safe JSON for the alert body and the `opsAlerts` row. */
export function sanitizeAlertContext(
  context: Record<string, unknown> | undefined
): string | null {
  if (!context) return null;
  try {
    const serialized = JSON.stringify(redact(context));
    if (serialized === undefined) return null;
    return serialized.length > MAX_CONTEXT_CHARS
      ? `${serialized.slice(0, MAX_CONTEXT_CHARS)}…(truncated)`
      : serialized;
  } catch {
    return null;
  }
}

function hostOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw.startsWith("http") ? raw : `https://${raw}`).host;
  } catch {
    return null;
  }
}

export type DeploymentTag = {
  /** Custom environment name when Vercel sets one, else preview/production. */
  environment: string;
  /** Canonical app host when configured; otherwise the deployment host. */
  host: string;
  /** The immutable deployment host, when it differs from `host`. */
  deploymentHost?: string;
  /** Git branch, so a feature preview is distinguishable from staging. */
  branch?: string;
};

/**
 * Which deployment raised this alert. Staging and production share the Discord
 * channel; a branch-bound custom environment reports `VERCEL_ENV=preview`, so
 * `VERCEL_TARGET_ENV` (the custom environment name) plus the canonical host and
 * branch are what an operator actually needs. A feature preview that shares the
 * Inngest app is identifiable instead of looking like staging.
 */
export function deploymentTag(): DeploymentTag {
  const environment =
    process.env.VERCEL_TARGET_ENV ||
    process.env.VERCEL_ENV ||
    process.env.NODE_ENV ||
    "unknown";
  // `||`, not `??`: a blank preferred row must not hide a usable fallback.
  const canonical = process.env.NEXT_PUBLIC_URL || process.env.APP_URL || "";
  const deploymentHost = hostOf(process.env.VERCEL_URL);
  const host = hostOf(canonical) ?? deploymentHost ?? "unknown";
  const branch = process.env.VERCEL_GIT_COMMIT_REF || undefined;
  return {
    environment,
    host,
    ...(deploymentHost && deploymentHost !== host ? { deploymentHost } : {}),
    ...(branch ? { branch } : {}),
  };
}

const SEVERITY_PREFIX: Record<OpsAlertSeverity, string> = {
  critical: "🚨 CRITICAL",
  warning: "⚠️ WARNING",
  info: "ℹ️ INFO",
};

/** Exported for the payload test. */
export function buildDiscordPayload(args: OpsAlertArgs): {
  content: string;
  allowed_mentions: { parse: never[] };
} {
  const lines = [
    `${SEVERITY_PREFIX[args.severity]} · ${args.event}`,
    args.message,
  ];
  if (args.source) lines.push(`source: ${args.source}`);
  if (args.entityId) lines.push(`id: ${args.entityId}`);
  const context = sanitizeAlertContext(args.context);
  if (context) lines.push(context);

  let content = lines.join("\n");
  if (content.length > MAX_CONTENT_CHARS) {
    content = `${content.slice(0, MAX_CONTENT_CHARS - 1)}…`;
  }
  // Never ping @everyone/@here from an automated alert.
  return { content, allowed_mentions: { parse: [] } };
}

export function resolveDedupeKey(args: OpsAlertArgs): string {
  return (
    args.dedupeKey ?? `${args.event}:${args.entityId ?? "global"}`
  ).slice(0, 240);
}

export function isAlertWebhookConfigured(): boolean {
  return Boolean(process.env.ALERT_WEBHOOK_URL);
}

export type DigestAlertRecordResult = {
  recorded: boolean;
  deduped?: boolean;
  inFlight?: boolean;
  alertId?: string;
  reason?: string;
};

/**
 * Records a low-severity alert for the existing Tier 2 digest path without
 * posting to Discord per occurrence. Delivery to Discord remains the digest
 * job's responsibility; marking the row handled keeps Admin's undelivered
 * count focused on broken immediate delivery.
 */
export async function recordOpsAlertForDigest(
  args: OpsAlertArgs
): Promise<DigestAlertRecordResult> {
  const taggedArgs: OpsAlertArgs = {
    ...args,
    context: { ...deploymentTag(), ...args.context },
  };
  try {
    const record = await convexServerCall<{
      recorded: boolean;
      deduped: boolean;
      inFlight?: boolean;
      alertId?: string;
    }>("/ops-alerts/record", {
      severity: "warning",
      event: args.event,
      dedupeKey: resolveDedupeKey(args),
      message: taggedArgs.message.slice(0, 1000),
      source: taggedArgs.source,
      entityId: taggedArgs.entityId,
      context: sanitizeAlertContext(taggedArgs.context) ?? undefined,
      dedupeWindowMs: args.dedupeWindowMs ?? 24 * 60 * 60 * 1000,
    });
    if (record.recorded && record.alertId) {
      await markDelivered(record.alertId, true);
    }
    return record;
  } catch {
    return { recorded: false, deduped: false, reason: "record_failed" };
  }
}

/**
 * Fetch errors can include the request URL, which for Discord is the webhook
 * itself (a credential). Only ever store/display a coarse code.
 */
function deliveryFailureReason(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  return "network_error";
}

async function markDelivered(
  alertId: string | null,
  delivered: boolean,
  error?: string
): Promise<void> {
  if (!alertId) return;
  try {
    await convexServerCall("/ops-alerts/mark-delivered", {
      id: alertId,
      delivered,
      error,
    });
  } catch {
    // Best-effort bookkeeping only.
  }
}

export async function sendOpsAlert(args: OpsAlertArgs): Promise<OpsAlertResult> {
  let alertId: string | null = null;
  // Tag centrally so every call site (and every existing alert) says which
  // deployment it came from without each caller remembering to.
  const taggedArgs: OpsAlertArgs = {
    ...args,
    context: { ...deploymentTag(), ...args.context },
  };

  try {
    const record = await convexServerCall<{
      recorded: boolean;
      deduped: boolean;
      inFlight?: boolean;
      alertId?: string;
    }>("/ops-alerts/record", {
      severity: args.severity,
      event: args.event,
      dedupeKey: resolveDedupeKey(args),
      message: taggedArgs.message.slice(0, 1000),
      source: taggedArgs.source,
      entityId: taggedArgs.entityId,
      context: sanitizeAlertContext(taggedArgs.context) ?? undefined,
      dedupeWindowMs: taggedArgs.dedupeWindowMs,
    });

    if (!record.recorded) {
      // Another worker holds the delivery claim. Reporting this as `deduped`
      // would let a retrying worker treat the alert as finished and drop it if
      // that worker crashed; `in_flight` is retryable instead.
      if (record.inFlight) {
        return { sent: false, reason: "in_flight" };
      }
      return { sent: false, deduped: true };
    }
    alertId = record.alertId ?? null;
  } catch (error) {
    // Degraded but not fatal: deliver anyway, without dedupe.
    console.error(
      `[ops-alert] could not record ${args.event} in Convex; delivering without dedupe`,
      error instanceof Error ? error.message : String(error)
    );
  }

  const webhook = process.env.ALERT_WEBHOOK_URL;
  if (!webhook) {
    await markDelivered(alertId, false, "ALERT_WEBHOOK_URL not configured");
    return { sent: false, reason: "not_configured" };
  }

  try {
    const response = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildDiscordPayload(taggedArgs)),
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      const reason = `HTTP ${response.status}`;
      await markDelivered(alertId, false, reason);
      console.error(`[ops-alert] ${args.event} delivery failed: ${reason}`);
      return { sent: false, reason };
    }

    await markDelivered(alertId, true);
    return { sent: true };
  } catch (error) {
    const reason = deliveryFailureReason(error);
    await markDelivered(alertId, false, reason);
    console.error(`[ops-alert] ${args.event} delivery failed: ${reason}`);
    return { sent: false, reason };
  }
}
