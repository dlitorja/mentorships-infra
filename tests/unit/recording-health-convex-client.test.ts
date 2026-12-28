import { describe, expect, it, vi } from "vitest";
import {
  fetchRecordingHealthCandidates,
  fetchRecordingHealthDayContext,
  fetchRecordingHealthSessionMetadata,
  persistRecordingHealthResult,
  triggerRecordingHealthDigestRun,
} from "../../src/trigger/lib/recording-health-convex-client";

const OPTIONS = {
  env: {
    CONVEX_SITE_URL: "https://convex.example",
    CONVEX_HTTP_KEY: "test-http-key-client",
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const CANDIDATE_RESPONSE = {
  generatedAt: 1_800_000_000_000,
  backfillDays: 30,
  backfillWindowMs: 30 * 24 * 60 * 60 * 1000,
  candidates: [
    {
      sessionId: "synthetic-session",
      sessionIdRef: `sha256:${"a".repeat(16)}`,
      recordingKeyHash: `sha256:${"b".repeat(64)}`,
      readyAt: 1_799_999_000_000,
      recordingDurationSeconds: 58,
      recordingExpiresAt: null,
      recordingTransferUpdatedAt: null,
    },
  ],
  excluded: {
    scannedRows: 1,
    deleted: 0,
    transferNotReady: 0,
    missingOrInvalidKey: 0,
    cleanupNotDone: 0,
    missingOrNonPositiveDuration: 0,
    missingArtifact: 0,
    outsideBackfillWindow: 0,
  },
  expiryHandling: "indexed future expiry",
  continueCursor: null,
  isDone: true,
};

const DAY_CONTEXT_RESPONSE = {
  generatedAt: 1_800_000_000_000,
  day: "2026-12-20",
  dayStart: 1_799_977_600_000,
  dayEnd: 1_800_064_000_000,
  dailyCheckCount: 0,
  checkedIdempotencyKeys: [],
  previouslyCheckedKeyHashes: [`sha256:${"c".repeat(64)}`],
  continueCursor: null,
  isDone: true,
};

describe("recording-health Convex client response validation", () => {
  it("parses valid candidate/day-context responses and sends bearer auth", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(CANDIDATE_RESPONSE))
      .mockResolvedValueOnce(jsonResponse(DAY_CONTEXT_RESPONSE));
    const candidates = await fetchRecordingHealthCandidates(
      { now: 1_800_000_000_000 },
      { ...OPTIONS, fetchImpl: fetchMock as unknown as typeof fetch }
    );
    expect(candidates.candidates).toHaveLength(1);
    expect(candidates.truncated).toBe(false);
    const context = await fetchRecordingHealthDayContext(
      { now: 1_800_000_000_000 },
      { ...OPTIONS, fetchImpl: fetchMock as unknown as typeof fetch }
    );
    expect(context.previouslyCheckedKeyHashes).toEqual([
      `sha256:${"c".repeat(64)}`,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("https://convex.example/recording-health/candidates?");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer test-http-key-client"
    );
  });

  it("loops caller-side cursor pages for candidate and day-context endpoints", async () => {
    const secondCandidate = {
      ...CANDIDATE_RESPONSE.candidates[0],
      sessionId: "synthetic-session-2",
      sessionIdRef: `sha256:${"d".repeat(16)}`,
      recordingKeyHash: `sha256:${"e".repeat(64)}`,
    };
    const candidateFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          ...CANDIDATE_RESPONSE,
          continueCursor: "candidate-cursor-2",
          isDone: false,
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ...CANDIDATE_RESPONSE,
          candidates: [secondCandidate],
          continueCursor: null,
          isDone: true,
        })
      );
    const candidates = await fetchRecordingHealthCandidates(
      { now: 1_800_000_000_000 },
      { ...OPTIONS, fetchImpl: candidateFetch as unknown as typeof fetch }
    );
    expect(candidates.candidates).toHaveLength(2);
    expect(candidates.truncated).toBe(false);
    expect(candidateFetch).toHaveBeenCalledTimes(2);
    expect(String(candidateFetch.mock.calls[1][0])).toContain(
      "cursor=candidate-cursor-2"
    );

    const secondHasKey = `sha256:${"f".repeat(64)}`;
    const contextFetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          ...DAY_CONTEXT_RESPONSE,
          continueCursor: "history-cursor-2",
          isDone: false,
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ...DAY_CONTEXT_RESPONSE,
          previouslyCheckedKeyHashes: [secondHasKey],
          continueCursor: null,
          isDone: true,
        })
      );
    const context = await fetchRecordingHealthDayContext(
      { now: 1_800_000_000_000 },
      { ...OPTIONS, fetchImpl: contextFetch as unknown as typeof fetch }
    );
    expect(context.previouslyCheckedKeyHashes).toHaveLength(2);
    expect(context.previouslyCheckedKeyHashes).toContain(secondHasKey);
    expect(context.historyTruncated).toBe(false);
    expect(contextFetch).toHaveBeenCalledTimes(2);
    expect(String(contextFetch.mock.calls[1][0])).toContain(
      "cursor=history-cursor-2"
    );
  });

  it("rejects malformed candidate/day-context responses instead of trusting casts", async () => {
    const badCandidates = { ...CANDIDATE_RESPONSE, candidates: [{ bad: true }] };
    await expect(
      fetchRecordingHealthCandidates(
        { now: 1_800_000_000_000 },
        {
          ...OPTIONS,
          fetchImpl: vi.fn(async () =>
            jsonResponse(badCandidates)
          ) as unknown as typeof fetch,
        }
      )
    ).rejects.toThrow(/candidate response failed validation/);

    const badContext = { ...DAY_CONTEXT_RESPONSE, isDone: "no" };
    await expect(
      fetchRecordingHealthDayContext(
        { now: 1_800_000_000_000 },
        {
          ...OPTIONS,
          fetchImpl: vi.fn(async () =>
            jsonResponse(badContext)
          ) as unknown as typeof fetch,
        }
      )
    ).rejects.toThrow(/day-context response failed validation/);
  });

  it("validates session metadata, persist results, and digest run responses", async () => {
    const metadataFetch = vi.fn(async () =>
      jsonResponse({
        sessionId: "synthetic-session",
        recordingUrl: "recordings/synthetic/key.mp4",
        recordingTransferStatus: "ready",
        recordingDurationSeconds: 58,
      })
    );
    const metadata = await fetchRecordingHealthSessionMetadata(
      { sessionId: "synthetic-session" },
      { ...OPTIONS, fetchImpl: metadataFetch as unknown as typeof fetch }
    );
    expect(metadata.recordingUrl).toBe("recordings/synthetic/key.mp4");

    const mismatchedMetadataFetch = vi.fn(async () =>
      jsonResponse({
        sessionId: "different-session",
        recordingUrl: "recordings/raw/sensitive.mp4",
      })
    );
    await expect(
      fetchRecordingHealthSessionMetadata(
        { sessionId: "synthetic-session" },
        {
          ...OPTIONS,
          fetchImpl: mismatchedMetadataFetch as unknown as typeof fetch,
        }
      )
    ).rejects.toThrow(/session metadata response was invalid/);

    await expect(
      persistRecordingHealthResult(
        {
          sessionIdRef: `sha256:${"a".repeat(16)}`,
          recordingKeyHash: `sha256:${"b".repeat(64)}`,
          sweepPath: "catchup",
          idempotencyKey: `recording-health:2026-12-20:sha256:${"b".repeat(64)}`,
          status: "pass",
          checks: [{ id: "recording_key", outcome: "pass", reason: "ok" }],
          checkedAt: 1_800_000_000_000,
          infrastructureFailure: false,
        },
        {
          ...OPTIONS,
          fetchImpl: vi.fn(async () =>
            jsonResponse({ inserted: "yes" })
          ) as unknown as typeof fetch,
        }
      )
    ).rejects.toThrow(/persistence response was invalid/);

    await expect(
      triggerRecordingHealthDigestRun({
        ...OPTIONS,
        fetchImpl: vi.fn(async () =>
          jsonResponse({ skipped: true })
        ) as unknown as typeof fetch,
      })
    ).rejects.toThrow(/digest response failed validation/);

    const validDigest = await triggerRecordingHealthDigestRun({
      ...OPTIONS,
      fetchImpl: vi.fn(async () =>
        jsonResponse({
          skipped: true,
          reason: "disabled",
          now: 1_800_000_000_000,
          day: "2026-12-20",
          windowStart: 1_799_999_000_000,
          windowEnd: 1_800_000_000_000,
          shadowStartedAt: null,
          shadowComplete: false,
          shadowAgeMs: null,
          counts: { total: 0, pass: 0, warn: 0, fail: 0 },
          digestEnabled: false,
          hardFailureGate: {
            allowed: false,
            reason: "digest_disabled",
            hardFailuresFlagEnabled: false,
          },
          digest: {
            recorded: false,
            deduped: false,
            attempted: false,
            delivered: false,
          },
          hardFailures: {
            eligible: 0,
            attempted: 0,
            sent: 0,
            failed: 0,
            deduped: 0,
            capped: 0,
            heldDuringShadow: 0,
            disabled: 0,
            noWebhook: 0,
          },
        })
      ) as unknown as typeof fetch,
    });
    expect(validDigest).toMatchObject({ skipped: true, reason: "disabled" });
  });
});
