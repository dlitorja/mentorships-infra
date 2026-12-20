/**
 * Authenticated internal HTTP client for Tech Queue #52 recording-health
 * scheduling. Mirrors the existing Trigger → Convex `CONVEX_HTTP_KEY` bearer
 * pattern used by recording retention/reconciliation tasks.
 *
 * Every endpoint response is validated at runtime with Zod before use; the
 * only payload containing a raw `recordingUrl` is
 * `fetchRecordingHealthSessionMetadata`, whose result is consumed in process
 * memory by the child check task and must never be logged, stored, or returned
 * in task output/reports.
 */

import { z } from "zod";
import { getConvexSiteUrl } from "./convex-urls";
import type {
  RecordingHealthCandidateResponse,
  RecordingHealthDayContext,
  SanitizedRecordingHealthResultInput,
} from "./recording-health-scheduling";

export type RecordingHealthConvexOptions = {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

const candidateSchema = z.object({
  sessionId: z.string().min(1),
  sessionIdRef: z.string().regex(/^sha256:[a-f0-9]{16}$/),
  recordingKeyHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  readyAt: z.number(),
  recordingDurationSeconds: z.number(),
  recordingExpiresAt: z.number().nullable(),
  recordingTransferUpdatedAt: z.number().nullable().optional(),
});

const exclusionsSchema = z.object({
  scannedRows: z.number(),
  deleted: z.number(),
  transferNotReady: z.number(),
  missingOrInvalidKey: z.number(),
  cleanupNotDone: z.number(),
  missingOrNonPositiveDuration: z.number(),
  missingArtifact: z.number(),
  outsideBackfillWindow: z.number(),
});

const candidatePageSchema = z.object({
  generatedAt: z.number(),
  backfillDays: z.number(),
  backfillWindowMs: z.number(),
  candidates: z.array(candidateSchema),
  excluded: exclusionsSchema,
  expiryHandling: z.string(),
  continueCursor: z.string().nullable(),
  isDone: z.boolean(),
});

const dayContextPageSchema = z.object({
  generatedAt: z.number(),
  day: z.string(),
  dayStart: z.number(),
  dayEnd: z.number(),
  dailyCheckCount: z.number(),
  checkedIdempotencyKeys: z.array(z.string()),
  previouslyCheckedKeyHashes: z.array(z.string()),
  continueCursor: z.string().nullable(),
  isDone: z.boolean(),
});

const sessionMetadataSchema = z.object({
  sessionId: z.string(),
  recordingUrl: z.string().optional(),
  recordingTransferStatus: z.string().optional(),
  recordingExpiresAt: z.number().optional(),
  recordingDurationSeconds: z.number().optional(),
  recordingDailyCleanupStatus: z.string().optional(),
  recordingDailyCleanupUpdatedAt: z.number().optional(),
});

const persistResponseSchema = z.object({
  inserted: z.boolean(),
  id: z.string().optional(),
});

const digestRunResponseSchema = z
  .object({
    skipped: z.boolean(),
    reason: z.string().optional(),
    now: z.number(),
    day: z.string(),
    windowStart: z.number(),
    windowEnd: z.number(),
    shadowStartedAt: z.number().nullable(),
    shadowComplete: z.boolean(),
    shadowAgeMs: z.number().nullable(),
    counts: z.object({
      total: z.number(),
      pass: z.number(),
      warn: z.number(),
      fail: z.number(),
    }),
    digestEnabled: z.boolean(),
    hardFailureGate: z.object({
      allowed: z.boolean(),
      reason: z.string(),
      hardFailuresFlagEnabled: z.boolean(),
    }),
    digest: z.object({
      recorded: z.boolean(),
      deduped: z.boolean(),
      attempted: z.boolean(),
      delivered: z.boolean(),
      skippedReason: z.string().optional(),
      deliveryError: z.string().optional(),
    }),
    hardFailures: z.object({
      eligible: z.number(),
      attempted: z.number(),
      sent: z.number(),
      failed: z.number(),
      deduped: z.number(),
      capped: z.number(),
      heldDuringShadow: z.number(),
      disabled: z.number(),
      noWebhook: z.number(),
    }),
  })
  .passthrough();

export type RecordingHealthDigestRunResponse = z.infer<
  typeof digestRunResponseSchema
>;

function resolveConfig(options: RecordingHealthConvexOptions): {
  siteUrl: string;
  httpKey: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
} {
  const explicitEnv = options.env;
  const siteUrl = explicitEnv
    ? (() => {
        const direct = explicitEnv.CONVEX_SITE_URL?.trim();
        if (direct) return direct.replace(/\/+$/, "");
        const base = (
          explicitEnv.CONVEX_CLOUD_URL ||
          explicitEnv.NEXT_PUBLIC_CONVEX_URL ||
          explicitEnv.CONVEX_DEPLOYMENT_URL ||
          ""
        )
          .trim()
          .replace(/\/+$/, "");
        if (!base) return null;
        return base
          .replace(/\.convex\.site$/, ".convex.cloud")
          .replace(/\.convex\.cloud$/, ".convex.site");
      })()
    : getConvexSiteUrl();
  const httpKey = (explicitEnv ?? process.env).CONVEX_HTTP_KEY;
  if (!siteUrl || !httpKey) {
    throw new Error("Convex deployment URL or HTTP key not configured");
  }
  return {
    siteUrl,
    httpKey,
    fetchImpl: options.fetchImpl ?? fetch,
    timeoutMs: options.timeoutMs ?? 30_000,
  };
}

async function requestJson(
  path: string,
  init: RequestInit,
  options: RecordingHealthConvexOptions
): Promise<unknown> {
  const config = resolveConfig(options);
  const response = await config.fetchImpl(`${config.siteUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.httpKey}`,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Convex ${path} failed: HTTP ${response.status}`);
  }
  return await response.json();
}

const MAX_CANDIDATE_PAGES = 50;
const MAX_DAY_CONTEXT_PAGES = 20;

function parseCandidatePage(raw: unknown): z.infer<typeof candidatePageSchema> {
  const parsed = candidatePageSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("Recording health candidate response failed validation");
  }
  return parsed.data;
}

function parseDayContextPage(raw: unknown): z.infer<typeof dayContextPageSchema> {
  const parsed = dayContextPageSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("Recording health day-context response failed validation");
  }
  return parsed.data;
}

export async function fetchRecordingHealthCandidates(
  args: { now: number },
  options: RecordingHealthConvexOptions = {}
): Promise<RecordingHealthCandidateResponse> {
  const buildQuery = (cursor: string | null): URLSearchParams => {
    const query = new URLSearchParams({ now: String(args.now) });
    if (cursor) query.set("cursor", cursor);
    return query;
  };
  const firstPage = parseCandidatePage(
    await requestJson(
      `/recording-health/candidates?${buildQuery(null).toString()}`,
      { method: "GET" },
      options
    )
  );
  const candidates = [...firstPage.candidates];
  const excluded = { ...firstPage.excluded };
  let nextCursor = firstPage.continueCursor;
  let isDone = firstPage.isDone;
  let pages = 1;
  let truncated = false;

  while (!isDone) {
    if (pages >= MAX_CANDIDATE_PAGES) {
      truncated = true;
      break;
    }
    if (!nextCursor) {
      truncated = true;
      break;
    }
    const page = parseCandidatePage(
      await requestJson(
        `/recording-health/candidates?${buildQuery(nextCursor).toString()}`,
        { method: "GET" },
        options
      )
    );
    candidates.push(...page.candidates);
    excluded.scannedRows += page.excluded.scannedRows;
    excluded.deleted += page.excluded.deleted;
    excluded.transferNotReady += page.excluded.transferNotReady;
    excluded.missingOrInvalidKey += page.excluded.missingOrInvalidKey;
    excluded.cleanupNotDone += page.excluded.cleanupNotDone;
    excluded.missingOrNonPositiveDuration +=
      page.excluded.missingOrNonPositiveDuration;
    excluded.missingArtifact += page.excluded.missingArtifact;
    excluded.outsideBackfillWindow += page.excluded.outsideBackfillWindow;
    nextCursor = page.continueCursor;
    isDone = page.isDone;
    pages += 1;
  }

  return {
    generatedAt: firstPage.generatedAt,
    backfillDays: firstPage.backfillDays,
    backfillWindowMs: firstPage.backfillWindowMs,
    candidates,
    excluded,
    truncated,
    expiryHandling: firstPage.expiryHandling,
  };
}

export async function fetchRecordingHealthDayContext(
  args: { now: number },
  options: RecordingHealthConvexOptions = {}
): Promise<RecordingHealthDayContext> {
  const buildQuery = (cursor: string | null): URLSearchParams => {
    const query = new URLSearchParams({ now: String(args.now) });
    if (cursor) query.set("cursor", cursor);
    return query;
  };
  const firstPage = parseDayContextPage(
    await requestJson(
      `/recording-health/day-context?${buildQuery(null).toString()}`,
      { method: "GET" },
      options
    )
  );
  const historyKeys = new Set(firstPage.previouslyCheckedKeyHashes);
  let nextCursor = firstPage.continueCursor;
  let isDone = firstPage.isDone;
  let pages = 1;
  let historyTruncated = false;

  while (!isDone) {
    if (pages >= MAX_DAY_CONTEXT_PAGES) {
      historyTruncated = true;
      break;
    }
    if (!nextCursor) {
      historyTruncated = true;
      break;
    }
    const page = parseDayContextPage(
      await requestJson(
        `/recording-health/day-context?${buildQuery(nextCursor).toString()}`,
        { method: "GET" },
        options
      )
    );
    for (const keyHash of page.previouslyCheckedKeyHashes) {
      historyKeys.add(keyHash);
    }
    nextCursor = page.continueCursor;
    isDone = page.isDone;
    pages += 1;
  }

  return {
    generatedAt: firstPage.generatedAt,
    day: firstPage.day,
    dayStart: firstPage.dayStart,
    dayEnd: firstPage.dayEnd,
    dailyCheckCount: firstPage.dailyCheckCount,
    checkedIdempotencyKeys: firstPage.checkedIdempotencyKeys,
    previouslyCheckedKeyHashes: Array.from(historyKeys),
    historyTruncated,
  };
}

export type RecordingHealthSessionMetadataResponse = {
  sessionId: string;
  recordingUrl?: string;
  recordingTransferStatus?: string;
  recordingExpiresAt?: number;
  recordingDurationSeconds?: number;
  recordingDailyCleanupStatus?: string;
  recordingDailyCleanupUpdatedAt?: number;
};

export async function fetchRecordingHealthSessionMetadata(
  args: { sessionId: string },
  options: RecordingHealthConvexOptions = {}
): Promise<RecordingHealthSessionMetadataResponse> {
  const raw = await requestJson(
    "/recording-health/session-metadata",
    {
      method: "POST",
      body: JSON.stringify({ sessionId: args.sessionId }),
    },
    options
  );
  const parsed = sessionMetadataSchema.safeParse(raw);
  if (!parsed.success || parsed.data.sessionId !== args.sessionId) {
    throw new Error("Recording health session metadata response was invalid");
  }
  return parsed.data;
}

export async function persistRecordingHealthResult(
  result: SanitizedRecordingHealthResultInput,
  options: RecordingHealthConvexOptions = {}
): Promise<{ inserted: boolean; id?: string }> {
  const raw = await requestJson(
    "/recording-health/results",
    { method: "POST", body: JSON.stringify(result) },
    options
  );
  const parsed = persistResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("Recording health result persistence response was invalid");
  }
  return parsed.data;
}

export async function triggerRecordingHealthDigestRun(
  options: RecordingHealthConvexOptions = {}
): Promise<RecordingHealthDigestRunResponse> {
  const raw = await requestJson(
    "/recording-health/digest/run",
    { method: "POST", body: JSON.stringify({}) },
    options
  );
  const parsed = digestRunResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("Recording health digest response failed validation");
  }
  return parsed.data;
}
