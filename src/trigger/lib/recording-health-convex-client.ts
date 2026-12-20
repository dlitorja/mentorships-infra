/**
 * Authenticated internal HTTP client for Tech Queue #52 recording-health
 * scheduling. Mirrors the existing Trigger → Convex `CONVEX_HTTP_KEY` bearer
 * pattern used by recording retention/reconciliation tasks.
 *
 * Only sanitized payloads are returned to callers except
 * `fetchRecordingHealthSessionMetadata`, whose raw `recordingUrl` is consumed
 * in process memory by the child check task and must never be logged, stored,
 * or returned in task output/reports.
 */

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

async function requestJson<T>(
  path: string,
  init: RequestInit,
  options: RecordingHealthConvexOptions
): Promise<T> {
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
    throw new Error(
      `Convex ${path} failed: HTTP ${response.status}`
    );
  }
  return (await response.json()) as T;
}

export async function fetchRecordingHealthCandidates(
  args: { now: number },
  options: RecordingHealthConvexOptions = {}
): Promise<RecordingHealthCandidateResponse> {
  const query = new URLSearchParams({ now: String(args.now) });
  return requestJson<RecordingHealthCandidateResponse>(
    `/recording-health/candidates?${query.toString()}`,
    { method: "GET" },
    options
  );
}

export async function fetchRecordingHealthDayContext(
  args: { now: number },
  options: RecordingHealthConvexOptions = {}
): Promise<RecordingHealthDayContext> {
  const query = new URLSearchParams({ now: String(args.now) });
  return requestJson<RecordingHealthDayContext>(
    `/recording-health/day-context?${query.toString()}`,
    { method: "GET" },
    options
  );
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
  const result = await requestJson<RecordingHealthSessionMetadataResponse>(
    "/recording-health/session-metadata",
    {
      method: "POST",
      body: JSON.stringify({ sessionId: args.sessionId }),
    },
    options
  );
  if (
    !result ||
    typeof result !== "object" ||
    typeof result.sessionId !== "string"
  ) {
    throw new Error("Recording health session metadata response was invalid");
  }
  return result;
}

export async function persistRecordingHealthResult(
  result: SanitizedRecordingHealthResultInput,
  options: RecordingHealthConvexOptions = {}
): Promise<{ inserted: boolean; id?: string }> {
  const persisted = await requestJson<{ inserted: boolean; id?: string }>(
    "/recording-health/results",
    { method: "POST", body: JSON.stringify(result) },
    options
  );
  if (!persisted || typeof persisted.inserted !== "boolean") {
    throw new Error("Recording health result persistence response was invalid");
  }
  return persisted;
}

export async function triggerRecordingHealthDigestRun(
  options: RecordingHealthConvexOptions = {}
): Promise<unknown> {
  return requestJson<unknown>(
    "/recording-health/digest/run",
    { method: "POST", body: JSON.stringify({}) },
    options
  );
}
