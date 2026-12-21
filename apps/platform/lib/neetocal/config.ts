/**
 * NeetoCal configuration (P1 scaffold).
 *
 * B2: NeetoCal is a projection. Nothing here decides whether a booking is
 * allowed; Convex remains authoritative. These values are read server-side
 * only, and the API key / webhook secret are never exposed to the client.
 */

import {
  buildNeetoCalTemplateCutoffConfig,
  type NeetoCalTemplateCutoffConfig,
} from "./session-change-cutoff";

export class NeetoCalNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NeetoCalNotConfiguredError";
  }
}

export type NeetoCalConfig = {
  subdomain: string;
  apiKey: string;
  webhookSecret: string;
  templateId: string | null;
  baseUrl: string;
};

function read(name: string): string {
  return (process.env[name] ?? "").trim();
}

/**
 * Whether the master NeetoCal kill switch is on. This is intentionally
 * separate from the PostHog phase flags: a flag cannot enable the vendor when
 * the environment switch is off, and vice versa.
 */
export function isNeetoCalEnvEnabled(): boolean {
  return read("NEETOCAL_ENABLED").toLowerCase() === "true";
}

export function isNeetoCalWebhookEnvEnabled(): boolean {
  return read("NEETOCAL_WEBHOOK_ENABLED").toLowerCase() === "true";
}

/**
 * P1 provisioning/sync kill switch. Outbound team-member/link provisioning and
 * availability pushes must remain off until an explicit staging canary
 * instructor is supplied and reviewed. Kept separate from the read-only P1
 * scaffold switches so turning on the scaffold cannot trigger vendor writes.
 */
export function isNeetoCalSyncEnvEnabled(): boolean {
  return read("NEETOCAL_SYNC_ENABLED").toLowerCase() === "true";
}

/**
 * Huckleberry-side email/invite suppression fallback kill switch (N3-A).
 * Default off; when enabled only exact allowlisted recipients may receive
 * Huckleberry-controlled booking/session-change/reminder emails.
 */
export function isNeetoCalEmailSuppressionEnvEnabled(): boolean {
  return read("NEETOCAL_EMAIL_SUPPRESSION_ENABLED").toLowerCase() === "true";
}

export function getNeetoCalEmailSuppressionAllowlistRaw(): string {
  return read("NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST");
}

export function getNeetoCalTemplateId(): string | null {
  return read("NEETOCAL_TEMPLATE_ID") || read("NEETOCAL_TEMPLATE") || null;
}

/**
 * Desired NeetoCal template cutoff fields (12h/720 minutes) keyed by the
 * configured `template_id`. Vendor confirms the fields exist in app/template
 * settings now; API write support is later and the API bypasses cutoff, so
 * this is a configuration/design target only. Huckleberry keeps enforcing the
 * 12h gate before any vendor cancel/reschedule call.
 */
export function getNeetoCalTemplateCutoffConfig(): NeetoCalTemplateCutoffConfig | null {
  const templateId = getNeetoCalTemplateId();
  if (!templateId) return null;
  return buildNeetoCalTemplateCutoffConfig(templateId);
}

export function hasNeetoCalApiConfig(): boolean {
  return Boolean(read("NEETOCAL_SUBDOMAIN") && read("NEETOCAL_API_KEY"));
}

export function hasNeetoCalWebhookConfig(): boolean {
  return Boolean(read("NEETOCAL_WEBHOOK_SECRET"));
}

export function getNeetoCalWebhookSecret(): string {
  const secret = read("NEETOCAL_WEBHOOK_SECRET");
  if (!secret) {
    throw new NeetoCalNotConfiguredError("NEETOCAL_WEBHOOK_SECRET is not set");
  }
  return secret;
}

/**
 * Returns the full config or throws. Callers that can run while the feature is
 * disabled must check the flags/env first; this throw is for the write path.
 */
export function getNeetoCalConfig(): NeetoCalConfig {
  const subdomain = read("NEETOCAL_SUBDOMAIN");
  const apiKey = read("NEETOCAL_API_KEY");
  const webhookSecret = read("NEETOCAL_WEBHOOK_SECRET");

  if (!subdomain) {
    throw new NeetoCalNotConfiguredError("NEETOCAL_SUBDOMAIN is not set");
  }
  if (!apiKey) {
    throw new NeetoCalNotConfiguredError("NEETOCAL_API_KEY is not set");
  }
  if (!webhookSecret) {
    throw new NeetoCalNotConfiguredError("NEETOCAL_WEBHOOK_SECRET is not set");
  }

  return {
    subdomain,
    apiKey,
    webhookSecret,
    // Canonical name is NEETOCAL_TEMPLATE_ID; accept the shorter
    // NEETOCAL_TEMPLATE alias used in the staging Vercel environment so we
    // do not have to rotate/rename a staging-only variable to unblock setup.
    templateId: getNeetoCalTemplateId(),
    baseUrl: `https://${subdomain}.neetocal.com/api/external/v2`,
  };
}
