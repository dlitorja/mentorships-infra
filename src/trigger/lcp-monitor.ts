import { logger, schedules } from "@trigger.dev/sdk";
import { Resend } from "resend";
import { resolveFrom } from "../../packages/emails/src/envelope";
import {
  DEFAULT_LCP_TARGETS,
  buildPageSpeedUrl,
  classifyLcp,
  effectiveLcp,
  evaluateLcp,
  extractLcpResult,
  parseMonitorUrls,
  type LcpRegression,
  type PageSpeedLcpResult,
} from "./lib/lcp";

/**
 * LCP monitoring via the PageSpeed Insights API.
 *
 * Why a scheduled Trigger.dev task rather than Lighthouse on the VM: the VM has
 * no usable Chrome, so a local Lighthouse run is not an option. PSI runs the
 * audit in Google's infrastructure and returns both the Lighthouse lab value
 * and CrUX field data (when the URL has enough traffic).
 *
 * The task checks the public entry points (marketing, platform, Drive) every
 * six hours and emails the ops recipient when the effective LCP crosses the
 * threshold. It never fails the run because CrUX has no data for a URL, and it
 * skips cleanly (logged) when `PAGESPEED_API_KEY` is not configured — a
 * scheduled task that hard-fails every six hours before the key exists is
 * noise, not signal.
 *
 * Required env:
 *   PAGESPEED_API_KEY      Google Cloud API key with the PageSpeed Insights API
 *                          enabled. This is the current blocker.
 * Optional env:
 *   LCP_MONITOR_URLS       comma-separated override (defaults to the three
 *                          production entry points)
 *   LCP_ALERT_THRESHOLD_MS default 4000 (the "poor" CWV boundary)
 *   LCP_ALERT_EMAIL        recipient; falls back to
 *                          CONVEX_BACKUP_ALERT_EMAIL
 *
 * Quota: PSI allows a small number of unauthenticated requests per day; always
 * send the key. Four runs/day × three URLs is well inside the free quota.
 */

const STRATEGY = "mobile" as const;
const DEFAULT_THRESHOLD_MS = 4000;
const FETCH_TIMEOUT_MS = 90_000;

function thresholdFromEnv(): number {
  const raw = process.env.LCP_ALERT_THRESHOLD_MS?.trim();
  if (!raw) return DEFAULT_THRESHOLD_MS;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_THRESHOLD_MS;
}

function formatMs(ms: number | null): string {
  return ms === null ? "—" : `${Math.round(ms)} ms`;
}

function describeResult(result: PageSpeedLcpResult): string {
  const { ms, source } = effectiveLcp(result);
  return [
    `<li><strong>${result.url}</strong>`,
    `— effective ${formatMs(ms)} (${source}), rating ${classifyLcp(ms)}`,
    `— lab ${formatMs(result.labLcpMs)}${result.labDisplayValue ? ` (${result.labDisplayValue})` : ""}`,
    `— field ${formatMs(result.fieldLcpMs)}${result.fieldCategory ? ` (${result.fieldCategory})` : ""}`,
    `— performance ${result.performanceScore === null ? "—" : `${result.performanceScore}/100`}</li>`,
  ].join(" ");
}

async function sendRegressionEmail(args: {
  regressions: LcpRegression[];
  results: PageSpeedLcpResult[];
  thresholdMs: number;
}): Promise<void> {
  const to =
    process.env.LCP_ALERT_EMAIL?.trim() ||
    process.env.CONVEX_BACKUP_ALERT_EMAIL?.trim();
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!to || !apiKey) {
    logger.warn("LCP regression detected but no email recipient/key is configured", {
      regressions: args.regressions.length,
    });
    return;
  }

  try {
    const resend = new Resend(apiKey);
    const rows = args.regressions
      .map(
        (regression) =>
          `<tr><td>${regression.url}</td><td>${regression.strategy}</td><td>${Math.round(
            regression.effectiveLcpMs,
          )} ms</td><td>${regression.source}</td><td>${regression.rating}</td></tr>`,
      )
      .join("");

    const result = await resend.emails.send({
      from: resolveFrom("transactional") || "noreply@mentorships.example.com",
      to,
      subject: `LCP regression: ${args.regressions.length} URL(s) over ${args.thresholdMs} ms`,
      headers: { "X-Email-Kind": "transactional" },
      html: `
        <h2>Largest Contentful Paint regression</h2>
        <p>The PageSpeed Insights check found ${args.regressions.length} URL(s)
          above the ${args.thresholdMs} ms threshold.</p>
        <table border="1" cellpadding="6" cellspacing="0">
          <thead><tr><th>URL</th><th>Strategy</th><th>LCP</th><th>Source</th><th>Rating</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <h3>All checks</h3>
        <ul>${args.results.map(describeResult).join("")}</ul>
        <p>Field data comes from CrUX and is the number users experience; lab data
          is the synthetic Lighthouse run. A URL with no CrUX data falls back to lab.</p>
        <p>Investigate the run in Trigger.dev, then re-run the task after a fix.
          See docs/runbooks/lcp-monitoring.md.</p>
      `,
    });
    if (result.error) {
      // Throw so the task fails and its configured retry runs: a silently
      // dropped regression email means ops never learn about the regression.
      throw new Error(
        `LCP alert email was rejected: ${result.error.message ?? String(result.error)}`,
      );
    }
  } catch (error) {
    logger.error("LCP alert email failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export const lcpMonitor = schedules.task({
  id: "lcp-monitor",
  cron: "0 */6 * * *",
  maxDuration: 600,
  retry: { maxAttempts: 2 },
  run: async (payload) => {
    // Manual Test-page triggers have no schedule payload; a scheduled run does.
    // Without this fallback, the manual verification run fails on
    // `payload.timestamp` before it can even report the missing-key state.
    const scheduledAt = new Date(payload?.timestamp ?? Date.now()).toISOString();
    const apiKey = process.env.PAGESPEED_API_KEY?.trim();
    const urls = parseMonitorUrls(process.env.LCP_MONITOR_URLS);
    const thresholdMs = thresholdFromEnv();

    if (!apiKey) {
      // Deliberately not an error: the task must be deployable before the
      // Google Cloud key exists. The warning is visible in the run log.
      logger.warn(
        "PAGESPEED_API_KEY is not configured; skipping LCP checks. " +
          "Create a Google Cloud API key with the PageSpeed Insights API enabled " +
          "and set it in the Trigger.dev environment.",
        { scheduledAt, targets: urls },
      );
      return {
        skipped: true,
        reason: "PAGESPEED_API_KEY not configured",
        scheduledAt,
        targets: urls,
      };
    }

    logger.info("Starting LCP checks", { scheduledAt, targets: urls, thresholdMs });

    const results: PageSpeedLcpResult[] = [];
    const failures: Array<{ url: string; error: string }> = [];

    for (const url of urls) {
      try {
        const response = await fetch(
          buildPageSpeedUrl({ url, apiKey, strategy: STRATEGY }),
          {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          },
        );
        const body = (await response.json().catch(() => null)) as
          | { error?: { message?: string } }
          | null;
        if (!response.ok) {
          const message = body?.error?.message ?? `http_${response.status}`;
          failures.push({ url, error: message });
          logger.error("PageSpeed Insights request failed", {
            url,
            status: response.status,
            error: message,
          });
          continue;
        }

        const result = extractLcpResult(url, STRATEGY, body);
        results.push(result);
        logger.info("LCP result", {
          url,
          labLcpMs: result.labLcpMs,
          fieldLcpMs: result.fieldLcpMs,
          performanceScore: result.performanceScore,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push({ url, error: message });
        logger.error("PageSpeed Insights request threw", { url, error: message });
      }
    }

    if (results.length === 0) {
      // Every URL failed: this is a real task failure (key revoked, API down),
      // not a "no data" case. Surface it in the run history.
      throw new Error(
        `LCP checks failed for every target (${failures.length}): ` +
          failures.map((failure) => `${failure.url}: ${failure.error}`).join("; "),
      );
    }

    const { regressions, unknown } = evaluateLcp(results, thresholdMs);
    if (unknown.length > 0) {
      logger.warn("No LCP value returned for some targets", {
        urls: unknown.map((result) => result.url),
      });
    }
    if (regressions.length > 0) {
      await sendRegressionEmail({ regressions, results, thresholdMs });
    }

    return {
      skipped: false,
      scheduledAt,
      thresholdMs,
      checked: results.length,
      failed: failures.length,
      failures,
      regressions,
      results,
    };
  },
});

/** Exported for tests / docs; the default list is also used above. */
export const lcpDefaultTargets = DEFAULT_LCP_TARGETS;
