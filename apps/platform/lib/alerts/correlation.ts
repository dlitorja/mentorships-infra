/**
 * Shared correlation metadata for PostHog events and Axiom logs/traces/alerts.
 *
 * The same request id, release SHA, and `$app_version` shape is attached to
 * both observability systems so an alert can be joined across them without
 * storing raw error bodies or customer data.
 */

export const REQUEST_ID_HEADER = "x-request-id";
export const POSTHOG_APP_VERSION_KEY = "$app_version";

const SAFE_CORRELATION_VALUE = /^[A-Za-z0-9_.:@/-]{1,160}$/;
const PLACEHOLDER_VALUE =
  /^(?:null|undefined|none|n\/a|na|unknown|placeholder|redacted|sensitive|\[sensitive\]|<[^<>]+>|your_[a-z0-9_]+)$/i;

export type CorrelationContext = {
  requestId: string;
  /** Release SHA when configured; `"unknown"` when the deployment has no SHA. */
  releaseSha: string;
  /** PostHog's `$app_version`; falls back to the release SHA, then `"unknown"`. */
  appVersion: string;
};

export type CorrelationInput = {
  requestId?: unknown;
  releaseSha?: unknown;
  appVersion?: unknown;
  /**
   * Values read directly from `process.env.NEXT_PUBLIC_*` in browser call
   * sites. Next.js only inlines direct member expressions, not an aliased
   * `env` object, so browser callers must pass these explicitly.
   */
  publicReleaseSha?: unknown;
  publicAppVersion?: unknown;
  headers?: Headers | Record<string, string | string[] | undefined> | null;
};

type CorrelationEnv = Record<string, string | undefined>;

function clean(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (PLACEHOLDER_VALUE.test(trimmed)) return null;
  if (!SAFE_CORRELATION_VALUE.test(trimmed)) return null;
  return trimmed;
}

function readHeader(
  headers: CorrelationInput["headers"],
  name: string
): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") {
    return clean((headers as Headers).get(name));
  }
  for (const [key, value] of Object.entries(
    headers as Record<string, string | string[] | undefined>
  )) {
    if (key.toLowerCase() !== name.toLowerCase()) continue;
    if (Array.isArray(value)) return clean(value[0]);
    return clean(value);
  }
  return null;
}

function generateRequestId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Fall through to the non-crypto id below when crypto is unavailable.
  }
  const random = Math.random().toString(36).slice(2, 12);
  return `req-${Date.now().toString(36)}-${random}`;
}

export function normalizeRequestId(value: unknown): string | null {
  return clean(value);
}

export function resolveReleaseIdentity(
  input: Pick<
    CorrelationInput,
    "releaseSha" | "appVersion" | "publicReleaseSha" | "publicAppVersion"
  > = {},
  env: CorrelationEnv = process.env
): { releaseSha: string; appVersion: string } {
  const releaseSha =
    clean(input.releaseSha) ??
    clean(env.VERCEL_GIT_COMMIT_SHA) ??
    clean(env.RELEASE_SHA) ??
    clean(input.publicReleaseSha) ??
    clean(env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA) ??
    clean(env.NEXT_PUBLIC_RELEASE_SHA) ??
    "unknown";

  const appVersion =
    clean(input.appVersion) ??
    clean(env.NEXT_PUBLIC_APP_VERSION) ??
    clean(env.APP_VERSION) ??
    clean(input.publicAppVersion) ??
    clean(env.npm_package_version) ??
    releaseSha;

  return { releaseSha, appVersion };
}

export function resolveCorrelation(
  input: CorrelationInput = {},
  env: CorrelationEnv = process.env
): CorrelationContext {
  const requestId =
    clean(input.requestId) ??
    readHeader(input.headers, REQUEST_ID_HEADER) ??
    generateRequestId();
  const { releaseSha, appVersion } = resolveReleaseIdentity(input, env);
  return { requestId, releaseSha, appVersion };
}

/** Properties attached to PostHog server/client exception and alert events. */
export function toPostHogCorrelationProperties(
  correlation: CorrelationContext
): {
  requestId: string;
  releaseSha: string;
  [POSTHOG_APP_VERSION_KEY]: string;
} {
  return {
    requestId: correlation.requestId,
    releaseSha: correlation.releaseSha,
    [POSTHOG_APP_VERSION_KEY]: correlation.appVersion,
  };
}

/** Fields attached to Axiom log/trace events and infra alert payloads. */
export function toAxiomCorrelationFields(
  correlation: CorrelationContext
): {
  requestId: string;
  releaseSha: string;
  [POSTHOG_APP_VERSION_KEY]: string;
} {
  return toPostHogCorrelationProperties(correlation);
}
