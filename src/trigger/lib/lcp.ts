/**
 * Pure helpers for the PageSpeed Insights LCP task.
 *
 * Kept dependency-free and outside the task file so unit tests can exercise the
 * parsing/threshold logic without booting the Trigger.dev runtime.
 */

/** Core Web Vitals thresholds for Largest Contentful Paint. */
export const LCP_GOOD_MS = 2500;
export const LCP_POOR_MS = 4000;
/** Alert when effective LCP is above the Core Web Vitals "good" boundary. */
export const DEFAULT_LCP_ALERT_THRESHOLD_MS = LCP_GOOD_MS;

export type LcpRating = "good" | "needs-improvement" | "poor" | "unknown";

export type PageSpeedLcpResult = {
  url: string;
  strategy: "mobile" | "desktop";
  /** Lighthouse lab value. */
  labLcpMs: number | null;
  labDisplayValue: string | null;
  /** CrUX field value (p75), when Google has enough traffic. */
  fieldLcpMs: number | null;
  fieldCategory: string | null;
  performanceScore: number | null;
  fetchedAt: string;
};

export type LcpRegression = {
  url: string;
  strategy: "mobile" | "desktop";
  effectiveLcpMs: number;
  source: "field" | "lab";
  rating: LcpRating;
  thresholdMs: number;
};

/**
 * Production target. Override with `LCP_MONITOR_URLS` (comma separated).
 *
 * The cutover moved the platform to the apex; `dev.` redirects and Drive is
 * served under the apex `/drive` path, so monitoring only the apex avoids
 * measuring redirects or duplicate surfaces.
 */
export const DEFAULT_LCP_TARGETS = [
  "https://mentorships.huckleberry.art/",
] as const;

/**
 * Normalize the schedule payload timestamp. A manual Test-page trigger has no
 * payload; falling back to now keeps the run from throwing before it can
 * report its configuration state.
 */
export function resolveScheduledAt(
  payload: { timestamp?: unknown } | undefined,
): string {
  const raw = payload?.timestamp;
  const date =
    raw instanceof Date
      ? raw
      : typeof raw === "string" || typeof raw === "number"
        ? new Date(raw)
        : new Date();
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

export function parseMonitorUrls(raw: string | undefined): string[] {
  const values = (raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.length === 0) return [...DEFAULT_LCP_TARGETS];

  const seen = new Set<string>();
  const urls: string[] = [];
  for (const value of values) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error(`LCP_MONITOR_URLS contains an invalid URL: ${value}`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`LCP_MONITOR_URLS only supports http(s): ${value}`);
    }
    const normalized = parsed.toString();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      urls.push(normalized);
    }
  }
  return urls;
}

export function buildPageSpeedUrl(args: {
  url: string;
  apiKey: string;
  strategy: "mobile" | "desktop";
}): string {
  const endpoint = new URL(
    "https://www.googleapis.com/pagespeedonline/v5/runPagespeed",
  );
  endpoint.searchParams.set("url", args.url);
  endpoint.searchParams.set("key", args.apiKey);
  endpoint.searchParams.set("strategy", args.strategy);
  endpoint.searchParams.set("category", "performance");
  return endpoint.toString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function numeric(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Accepts the PSI v5 response and tolerates missing CrUX/lab sections. */
export function extractLcpResult(
  url: string,
  strategy: "mobile" | "desktop",
  payload: unknown,
): PageSpeedLcpResult {
  const root = asRecord(payload);
  const lighthouse = asRecord(root?.lighthouseResult);
  const audits = asRecord(lighthouse?.audits);
  const lcpAudit = asRecord(audits?.["largest-contentful-paint"]);
  const categories = asRecord(lighthouse?.categories);
  const performance = asRecord(categories?.performance);

  const loading = asRecord(root?.loadingExperience);
  const metrics = asRecord(loading?.metrics);
  const field = asRecord(metrics?.LARGEST_CONTENTFUL_PAINT_MS);

  const score = numeric(performance?.score);

  return {
    url,
    strategy,
    labLcpMs: numeric(lcpAudit?.numericValue),
    labDisplayValue:
      typeof lcpAudit?.displayValue === "string" ? lcpAudit.displayValue : null,
    fieldLcpMs: numeric(field?.percentile),
    fieldCategory: typeof field?.category === "string" ? field.category : null,
    performanceScore: score === null ? null : Math.round(score * 100),
    fetchedAt: new Date().toISOString(),
  };
}

export function classifyLcp(ms: number | null): LcpRating {
  if (ms === null) return "unknown";
  if (ms <= LCP_GOOD_MS) return "good";
  if (ms <= LCP_POOR_MS) return "needs-improvement";
  return "poor";
}

/**
 * Prefer the field (real-user) value when CrUX has it; fall back to the lab
 * value. The field number is the one users experience, but a new/low-traffic
 * URL often has no CrUX data.
 */
export function effectiveLcp(result: PageSpeedLcpResult): {
  ms: number | null;
  source: "field" | "lab";
} {
  if (result.fieldLcpMs !== null) {
    return { ms: result.fieldLcpMs, source: "field" };
  }
  return { ms: result.labLcpMs, source: "lab" };
}

export function evaluateLcp(
  results: PageSpeedLcpResult[],
  thresholdMs: number,
): { regressions: LcpRegression[]; unknown: PageSpeedLcpResult[] } {
  const regressions: LcpRegression[] = [];
  const unknown: PageSpeedLcpResult[] = [];

  for (const result of results) {
    const { ms, source } = effectiveLcp(result);
    if (ms === null) {
      unknown.push(result);
      continue;
    }
    if (ms > thresholdMs) {
      regressions.push({
        url: result.url,
        strategy: result.strategy,
        effectiveLcpMs: ms,
        source,
        rating: classifyLcp(ms),
        thresholdMs,
      });
    }
  }

  return { regressions, unknown };
}
