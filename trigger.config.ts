import { defineConfig } from "@trigger.dev/sdk";
import {
  additionalFiles,
  additionalPackages,
  syncEnvVars,
} from "@trigger.dev/build/extensions/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { normalizeBaseUrl } from "./packages/emails/src/base-url";
import { resolveAxiomLogExportSettings } from "./src/axiom-log-export";

/**
 * Trigger.dev run logs (including scheduled task output) are not visible in
 * Axiom: they only reach the Trigger.dev run log. When the Trigger.dev
 * environment is configured with `AXIOM_TOKEN` and `AXIOM_DATASET`, mirror
 * every log record to the deployment's Axiom dataset so cron and job failures
 * can be diagnosed next to the Next.js app errors.
 *
 * This is intentionally inert when the variables are absent or still hold the
 * redacted `[SENSITIVE]` placeholder from the local `.env.local` template.
 * Activation is a dashboard-only operator step documented in
 * `docs/runbooks/axiom-convex-trigger-logs.md`; the token is never synced from
 * a developer machine.
 *
 * The exporter version (`@opentelemetry/exporter-logs-otlp-http`) is pinned to
 * the exact `@opentelemetry/sdk-logs` version used by the installed
 * `@trigger.dev/core`, so the `LogRecordExporter` type and the OTEL runtime
 * are the same instance.
 */
const axiomLogExport = resolveAxiomLogExportSettings(process.env);

export default defineConfig({
  project: "proj_fvyorgaijayllujsxzgb",
  runtime: "node-24",
  logLevel: "info",
  maxDuration: 3600,
  retries: {
    enabledInDev: true,
    default: {
      maxAttempts: 3,
      minTimeoutInMs: 1000,
      maxTimeoutInMs: 10000,
      factor: 2,
      randomize: true,
    },
  },
  dirs: ["./src/trigger"],
  telemetry: {
    logExporters: axiomLogExport
      ? [
          new OTLPLogExporter({
            url: axiomLogExport.url,
            // Keep a failed export from holding the run open; OTLP defaults to
            // 10s per batch.
            timeoutMillis: 3000,
            headers: {
              Authorization: `Bearer ${axiomLogExport.token}`,
              "X-Axiom-Dataset": axiomLogExport.dataset,
            },
          }),
        ]
      : [],
  },
  build: {
    extensions: [
      additionalFiles({
        files: [
          "packages/storage/**",
          "packages/db/**",
          "packages/emails/**",
          "packages/schemas/**",
          "packages/payments/**",
        ],
      }),
      // `convex-database-backup` shells out to `convex export`. The
      // CLI is not imported by task code, so esbuild does not bundle
      // it; install it in the image and pin the version the repo's
      // Convex client uses. Bump together with `convex` in
      // package.json (see scripts/check-convex-version.mjs).
      additionalPackages({ packages: ["convex@1.51.2"] }),
      // PR #4b-fix: sync the env vars the workspace-export task
      // reads. Without these, `process.env.NEXT_PUBLIC_CONVEX_URL`,
      // `CONVEX_HTTP_KEY`, and the B2 credentials are undefined at
      // runtime in deploy builds and the task fails with
      // "Convex deployment URL or HTTP key not configured".
      //
      // IMPORTANT: `syncEnvVars` defaults to `override: true`, which
      // would overwrite any existing production secret with an empty
      // string on a deploy from a machine that lacks the secret in
      // its local env. We guard against that by only emitting a row
      // when the local process.env value is non-empty. CI deploys
      // that have these secrets in env still push them; a developer
      // deploy from a machine without them leaves production env
      // untouched. Defaults that have safe public fallbacks (B2
      // bucket name, B2 region, B2 download host) are still emitted
      // because they're not secrets.
      syncEnvVars(async () => {
        const emitted: Array<{ name: string; value: string }> = [];
        const pushIfPresent = (name: string, raw: string | undefined) => {
          const value = raw?.trim();
          if (value && value.length > 0) {
            emitted.push({ name, value });
          }
        };
        pushIfPresent("NEXT_PUBLIC_CONVEX_URL", process.env.NEXT_PUBLIC_CONVEX_URL);
        // Convex HTTP actions live on the `.convex.site` host; the
        // export tasks normalize `NEXT_PUBLIC_CONVEX_URL` themselves,
        // but an explicit value avoids relying on that rewrite.
        pushIfPresent("CONVEX_SITE_URL", process.env.CONVEX_SITE_URL);
        pushIfPresent("CONVEX_HTTP_KEY", process.env.CONVEX_HTTP_KEY);
        // `convex-database-backup` runs `convex export`, which needs
        // admin access to the deployment. Convex has no read-only
        // deploy key, so this is the deployment-level key — the same
        // trust level CI already holds. It is a secret: never log it,
        // and rotate it if the Trigger environment is compromised.
        pushIfPresent("CONVEX_DEPLOY_KEY", process.env.CONVEX_DEPLOY_KEY);
        // Optional recipient for "backup failed" alerts. Without it the
        // task still fails loudly in the Trigger run history.
        pushIfPresent(
          "CONVEX_BACKUP_ALERT_EMAIL",
          process.env.CONVEX_BACKUP_ALERT_EMAIL
        );
        // Storage-specific alert recipient + orphan-report grace window.
        // Neither is a secret; the recipient falls back to the shared
        // backup alert address when unset.
        pushIfPresent(
          "CONVEX_STORAGE_BACKUP_ALERT_EMAIL",
          process.env.CONVEX_STORAGE_BACKUP_ALERT_EMAIL
        );
        pushIfPresent(
          "CONVEX_STORAGE_ORPHAN_MIN_AGE_DAYS",
          process.env.CONVEX_STORAGE_ORPHAN_MIN_AGE_DAYS
        );
        pushIfPresent("B2_KEY_ID", process.env.B2_KEY_ID);
        pushIfPresent("B2_APPLICATION_KEY", process.env.B2_APPLICATION_KEY);
        // Workspace Storage scoped key pair (Bitwarden
        // `mentorships-convex-workspace-prod`). Drive keeps B2_*. Synced
        // only when BOTH halves are present and valid locally (e.g. exported
        // from Bitwarden at deploy time). Missing or redacted values, and
        // template placeholders such as `<COPY_FROM_BITWARDEN>` (a copied
        // `.env.example`), are never synced: syncing one half of the pair
        // would overwrite one dashboard value and leave a mismatched or
        // half-set pair, breaking workspace exports/backups/cleanup. When
        // either half is missing/invalid both dashboard values are left
        // untouched so the transitional B2_* fallback keeps working.
        const parseSyncedSecret = (raw: string | undefined): string | null => {
          const value = raw?.trim();
          if (!value || value === "[SENSITIVE]") return null;
          if (/^<[^<>]+>$/.test(value) || /^your_[a-z0-9_]+$/i.test(value)) {
            return null;
          }
          return value;
        };
        {
          const keyName = "WORKSPACE_STORAGE_B2_KEY_ID";
          const secretName = "WORKSPACE_STORAGE_B2_APPLICATION_KEY";
          const rawKey = process.env[keyName];
          const rawSecret = process.env[secretName];
          const key = parseSyncedSecret(rawKey);
          const secret = parseSyncedSecret(rawSecret);
          if (key && secret) {
            emitted.push({ name: keyName, value: key });
            emitted.push({ name: secretName, value: secret });
          } else if (rawKey?.trim() || rawSecret?.trim()) {
            console.warn(
              `[trigger.config] Skipping ${keyName}/${secretName} sync: ` +
                "only one valid credential is present (the other is missing, " +
                "redacted, or a template placeholder). Both Trigger.dev " +
                "dashboard values are left untouched."
            );
          }
        }
        // B2_ENDPOINT is bucket configuration — emitted only in the
        // opt-in block below, so it cannot drift from the dashboard value
        // (it was previously emitted twice).
        pushIfPresent("RESEND_API_KEY", process.env.RESEND_API_KEY);
        // PageSpeed Insights key for the LCP monitor. The API returns
        // `[SENSITIVE]` when the local template is copied verbatim; syncing
        // that placeholder would make every PSI request 400, so skip it the
        // same way NEXT_PUBLIC_URL is skipped.
        const pageSpeedKey = process.env.PAGESPEED_API_KEY?.trim();
        const pageSpeedPlaceholders = new Set([
          "[SENSITIVE]",
          "your_pagespeed_insights_key",
        ]);
        if (pageSpeedKey && !pageSpeedPlaceholders.has(pageSpeedKey)) {
          emitted.push({ name: "PAGESPEED_API_KEY", value: pageSpeedKey });
        }
        // Non-secret LCP monitor configuration. Safe to sync when present;
        // absent values leave the dashboard configuration untouched.
        pushIfPresent("LCP_MONITOR_URLS", process.env.LCP_MONITOR_URLS);
        pushIfPresent("LCP_ALERT_THRESHOLD_MS", process.env.LCP_ALERT_THRESHOLD_MS);
        pushIfPresent("LCP_ALERT_EMAIL", process.env.LCP_ALERT_EMAIL);
        // Where the reconciliation job emails its drift report. Safe to
        // sync whenever present (not bucket configuration).
        pushIfPresent(
          "RECORDING_RECONCILIATION_ALERT_EMAIL",
          process.env.RECORDING_RECONCILIATION_ALERT_EMAIL
        );
        pushIfPresent("EMAIL_FROM", process.env.EMAIL_FROM);
        pushIfPresent("EMAIL_FROM_TRANSACTIONAL", process.env.EMAIL_FROM_TRANSACTIONAL);
        pushIfPresent("EMAIL_FROM_MARKETING", process.env.EMAIL_FROM_MARKETING);
        pushIfPresent("EMAIL_FROM_STAGING", process.env.EMAIL_FROM_STAGING);
        pushIfPresent("EMAIL_REPLY_TO", process.env.EMAIL_REPLY_TO);
        // NEXT_PUBLIC_URL is the base for EVERY link in every email a
        // task sends, so it gets a stricter guard than the `pushIfPresent`
        // "is it non-empty?" check. `syncEnvVars` runs with
        // `override: true` and the Trigger.dev CLI loads `.env` /
        // `.env.local` into `process.env` before deploying, so a deploy
        // from a checkout whose `.env.local` is the redacted template
        // copied `NEXT_PUBLIC_URL="[SENSITIVE]"` into production. Every
        // email then shipped `[SENSITIVE]/auth-redirect?redirect_url=…`,
        // which no mail client can render as a clickable link.
        //
        // A malformed value is therefore SKIPPED (dashboard value kept,
        // warning printed) rather than pushed. Combined with
        // `getBaseUrl()`'s validation, a bad value can no longer reach
        // production silently: the sync refuses it, and if one is set by
        // hand the sending task fails loudly instead of emailing a dead
        // link.
        const rawEmailBaseUrl = process.env.NEXT_PUBLIC_URL?.trim();
        if (rawEmailBaseUrl) {
          const normalizedEmailBaseUrl = normalizeBaseUrl(rawEmailBaseUrl);
          if (normalizedEmailBaseUrl) {
            emitted.push({ name: "NEXT_PUBLIC_URL", value: normalizedEmailBaseUrl });
          } else {
            console.warn(
              `[trigger.config] Skipping NEXT_PUBLIC_URL sync: "${rawEmailBaseUrl}" ` +
                "is not an absolute http(s) URL. The Trigger.dev dashboard value " +
                "is left untouched. A redacted .env.local puts `[SENSITIVE]` here.",
            );
          }
        }
        pushIfPresent("DAILY_API_KEY", process.env.DAILY_API_KEY);
        pushIfPresent(
          "CONVEX_TRIGGER_CALLBACK_SECRET",
          process.env.CONVEX_TRIGGER_CALLBACK_SECRET
        );
        // Bucket configuration is OPT-IN. `syncEnvVars` uses
        // `override: true`, so emitting these on every deploy means a
        // developer whose local `.env.local` still says
        // `instructor-uploads` / `us-west-002` silently reverts the
        // corrected dashboard values and re-breaks video-editor uploads,
        // bulk downloads and recordings. Guarding on "is it set locally"
        // is not enough — a *stale but present* value is just as harmful.
        //
        // The dashboard is therefore the source of truth. Set
        // SYNC_BUCKET_ENV_TO_TRIGGER=1 to deliberately push the local
        // bucket config (e.g. from CI when rotating buckets).
        if (process.env.SYNC_BUCKET_ENV_TO_TRIGGER === "1") {
          pushIfPresent("B2_BUCKET_NAME", process.env.B2_BUCKET_NAME);
          pushIfPresent("B2_REGION", process.env.B2_REGION);
          pushIfPresent("B2_ENDPOINT", process.env.B2_ENDPOINT);
          pushIfPresent("B2_DOWNLOAD_HOST", process.env.B2_DOWNLOAD_HOST);
          pushIfPresent(
            "RECORDINGS_BUCKET_NAME",
            process.env.RECORDINGS_BUCKET_NAME
          );
          pushIfPresent(
            "WORKSPACE_STORAGE_BUCKET_NAME",
            process.env.WORKSPACE_STORAGE_BUCKET_NAME
          );
          pushIfPresent(
            "CONVEX_STORAGE_BACKUP_BUCKET",
            process.env.CONVEX_STORAGE_BACKUP_BUCKET
          );
          pushIfPresent(
            "WORKSPACE_STORAGE_BUCKET_REGION",
            process.env.WORKSPACE_STORAGE_BUCKET_REGION
          );
          pushIfPresent(
            "WORKSPACE_STORAGE_BUCKET_ENDPOINT",
            process.env.WORKSPACE_STORAGE_BUCKET_ENDPOINT
          );
        }
        return emitted;
      }),
    ],
    external: [
      "archiver",
      "@aws-sdk/client-s3",
      "@aws-sdk/lib-storage",
      "@aws-sdk/s3-request-presigner",
      "pdfkit",
      "@react-email/render",
    ],
    autoDetectExternal: true,
    keepNames: true,
    minify: false,
  },
});
