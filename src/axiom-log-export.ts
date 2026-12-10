/**
 * Resolve the Axiom OTLP log-export settings for the Trigger.dev worker.
 *
 * Trigger.dev task runs (including scheduled crons) are not visible in Axiom
 * today: `console.log` / `logger.*` output only reaches the Trigger.dev run
 * log. `trigger.config.ts` wires an `OTLPLogExporter` into
 * `telemetry.logExporters` so the same records are also shipped to the
 * deployment's Axiom dataset.
 *
 * The exporter must stay inert unless the deployment is configured. Two
 * failure modes are deliberately guarded here:
 *
 *   1. Missing configuration — a Trigger.dev environment without
 *      `AXIOM_TOKEN` / `AXIOM_DATASET` builds no exporter at all instead of
 *      pushing batches with `Bearer undefined`.
 *   2. The redacted local template — the repo's root `.env.local` stores
 *      `[SENSITIVE]` for secrets. A developer deploy (or `trigger dev`) with
 *      that file loaded would otherwise ship every log line to Axiom with a
 *      literal placeholder token, so those values are rejected.
 *
 * This module is intentionally dependency-free (no OTEL imports) so it can be
 * unit tested without building the Trigger.dev worker.
 */

export const AXIOM_REDACTED_PLACEHOLDER = "[SENSITIVE]";

export type AxiomLogExportSettings = {
  /** Absolute OTLP/HTTP logs endpoint, e.g. `https://api.axiom.co/v1/logs`. */
  url: string;
  /** Axiom API token with ingest permission for `dataset`. */
  token: string;
  /** Axiom dataset that receives the logs (per deployment). */
  dataset: string;
};

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Both values are sent as HTTP headers by the exporter. Reject anything that
 * could split or corrupt a header (whitespace, control characters) rather than
 * passing an operator typo through to the OTLP client.
 */
function isHeaderSafe(value: string): boolean {
  return /^[\x21-\x7e]+$/.test(value);
}

/**
 * Returns the Axiom OTLP log-export settings, or `null` when the deployment
 * is not configured (or is configured with the redacted local template).
 */
export function resolveAxiomLogExportSettings(
  env: Record<string, string | undefined>
): AxiomLogExportSettings | null {
  const token = clean(env.AXIOM_TOKEN);
  const dataset = clean(env.AXIOM_DATASET);

  if (!token || !dataset) {
    return null;
  }

  // The root `.env.local` in this repo is a partially redacted template.
  // Treat the placeholder as "not configured" rather than exporting to Axiom
  // with a bogus credential.
  if (token === AXIOM_REDACTED_PLACEHOLDER || dataset === AXIOM_REDACTED_PLACEHOLDER) {
    return null;
  }

  if (!isHeaderSafe(token) || !isHeaderSafe(dataset)) {
    return null;
  }

  const rawBase = clean(env.AXIOM_INGEST_URL) ?? clean(env.AXIOM_URL) ?? "https://api.axiom.co";

  let parsedBase: URL;
  try {
    parsedBase = new URL(rawBase);
  } catch {
    return null;
  }

  if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
    return null;
  }

  // Axiom's OTLP/HTTP logs endpoint lives at `{edge-domain}/v1/logs`.
  const base = rawBase.replace(/\/+$/, "");

  return {
    url: `${base}/v1/logs`,
    token,
    dataset,
  };
}
