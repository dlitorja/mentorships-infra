import { inngest } from "../client";
import { convexServerCall } from "@/lib/convex-server-call";
import { reportError } from "@/lib/observability";
import { emitInngestCronHeartbeat } from "../heartbeat";
import {
  SUPPORT_INBOX_DAILY_DIGEST_CRON_PLACEHOLDER,
  SUPPORT_INBOX_LIST_PAGE_SIZE,
  SUPPORT_INBOX_MAX_DETAIL_FETCHES_PER_POLL,
  SUPPORT_INBOX_MAX_LIST_PAGES,
  SUPPORT_INBOX_POLL_CRON,
  SUPPORT_INBOX_POLL_INTERVAL_MINUTES,
  classifySupportInboxMessage,
  detectSupportInboxRecipient,
  isSupportInboxPollingEnabled,
  sha256HexForSupportInbox,
  supportInboxGroupKey,
  type SupportInboxPriority,
  type SupportInboxSignalCode,
} from "../../../../convex/lib/supportInboxPolicy";

/**
 * Tech Queue #55 — support inbox alerting shadow poll (staging-ready).
 *
 * Read-only polling of the Resend received-email inbox every 15 minutes using
 * the existing Vercel server env `RESEND_RECEIVING_API_KEY`. No mark-read,
 * send, reply, or inbox mutation calls exist here. Only sanitized metadata
 * (hashed IDs/group keys, sanitized sender/subject, priority, flags) is sent
 * to Convex; bodies/HTML/attachments/links/credentials are inspected
 * transiently for deterministic local classification and never persisted,
 * logged, digested, or sent.
 *
 * Strict default-off kill switch: when `SUPPORT_INBOX_ALERTING_ENABLED` is not
 * exact "true", the handler returns before any heartbeat, Convex call, or
 * Resend fetch.
 */

const RESEND_API_URL = "https://api.resend.com";
const RESEND_FETCH_MAX_ATTEMPTS = 3;
const RESEND_FETCH_RETRY_DELAY_MS = 100;
const RESEND_FETCH_MAX_RETRY_DELAY_MS = 1000;
const RESEND_FETCH_TIMEOUT_MS = 10_000;

type ReceivedEmailSummary = {
  id?: string;
  from?: string;
  to?: string | string[];
  subject?: string;
  created_at?: string;
  headers?: unknown;
};

type ReceivedEmailDetail = {
  id?: string;
  from?: string;
  to?: string | string[];
  subject?: string;
  created_at?: string;
  text?: string | null;
  html?: string | null;
  headers?: unknown;
};

type SupportInboxIngestMessage = {
  emailIdHash: string;
  groupKey: string;
  sender: string;
  subject: string;
  receivedAt: number;
  priority: SupportInboxPriority;
  urgent: boolean;
  quarantined: boolean;
  signalCode: SupportInboxSignalCode;
};

type PollSummary = {
  skipped?: "disabled";
  listed: number;
  detailsFetched: number;
  skippedByWatermark: number;
  supportMatched: number;
  ignoredNonSupport: number;
  inserted: number;
  duplicates: number;
  urgent: number;
  quarantined: number;
  capHit: boolean;
  pagesScanned: number;
};

function resendReceivingKey(): string {
  const key = process.env.RESEND_RECEIVING_API_KEY?.trim();
  if (!key) {
    throw new Error(
      "support-inbox-shadow-poll: RESEND_RECEIVING_API_KEY is not configured"
    );
  }
  return key;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(status: number | null, retryAfterHeader: string | null, attempt: number): number {
  const baseDelay = Math.min(
    RESEND_FETCH_MAX_RETRY_DELAY_MS,
    RESEND_FETCH_RETRY_DELAY_MS * attempt
  );
  if (status !== 429 || !retryAfterHeader) return baseDelay;
  const retryAfterSeconds = Number(retryAfterHeader.trim());
  if (!Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0) {
    return baseDelay;
  }
  return Math.min(
    RESEND_FETCH_MAX_RETRY_DELAY_MS,
    Math.max(RESEND_FETCH_RETRY_DELAY_MS, Math.trunc(retryAfterSeconds * 1000))
  );
}

async function resendGet<T>(path: string, key: string): Promise<T> {
  if (!path.startsWith("/emails/receiving")) {
    throw new Error("support-inbox-shadow-poll: unsupported Resend path");
  }
  const safePath =
    path === "/emails/receiving" || path.startsWith("/emails/receiving?")
      ? "/emails/receiving"
      : "/emails/receiving/<id>";
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= RESEND_FETCH_MAX_ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(`${RESEND_API_URL}${path}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(RESEND_FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      const reason =
        error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : "network_error";
      lastError = new Error(
        `support-inbox-shadow-poll: Resend ${safePath} ${reason}`
      );
      if (attempt < RESEND_FETCH_MAX_ATTEMPTS) {
        await sleep(retryDelayMs(null, null, attempt));
        continue;
      }
      throw lastError;
    }
    if (response.ok) {
      return (await response.json()) as T;
    }
    const retryable = response.status === 429 || response.status >= 500;
    lastError = new Error(
      `support-inbox-shadow-poll: Resend ${safePath} returned ${response.status}`
    );
    if (retryable && attempt < RESEND_FETCH_MAX_ATTEMPTS) {
      await sleep(
        retryDelayMs(
          response.status,
          response.headers.get("retry-after"),
          attempt
        )
      );
      continue;
    }
    throw lastError;
  }
  throw lastError ?? new Error("support-inbox-shadow-poll: Resend fetch failed");
}

function parseReceivedAt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function safeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

export const supportInboxShadowPoll = inngest.createFunction(
  {
    id: "support-inbox-shadow-poll",
    name: "Support inbox alerting shadow poll",
    retries: 2,
    triggers: [
      { cron: SUPPORT_INBOX_POLL_CRON },
      { event: "support-inbox/shadow.poll" },
    ],
  },
  async ({ event, step }): Promise<PollSummary> => {
    if (!isSupportInboxPollingEnabled(process.env)) {
      return {
        skipped: "disabled",
        listed: 0,
        detailsFetched: 0,
        skippedByWatermark: 0,
        supportMatched: 0,
        ignoredNonSupport: 0,
        inserted: 0,
        duplicates: 0,
        urgent: 0,
        quarantined: 0,
        capHit: false,
        pagesScanned: 0,
      };
    }

    const key = resendReceivingKey();

    if (event?.name === "inngest/scheduled.timer") {
      await step.run("cron-heartbeat", () =>
        emitInngestCronHeartbeat({
          cron: "support-inbox-shadow-poll",
          expectedEveryMinutes: SUPPORT_INBOX_POLL_INTERVAL_MINUTES,
        })
      );
    }

    const shadowState = await step.run("ensure-shadow-state", async () => {
      // No clock/shadow override is sent; Convex persists server-side once.
      return await convexServerCall<{
        created: boolean;
        shadowStartedAt: number;
        lastReceivedAt?: number;
      }>("/support-inbox/shadow/ensure", {});
    });
    const watermark =
      typeof shadowState.lastReceivedAt === "number" &&
      Number.isFinite(shadowState.lastReceivedAt) &&
      shadowState.lastReceivedAt > 0
        ? shadowState.lastReceivedAt
        : 0;

    const metadata: SupportInboxIngestMessage[] = [];
    let listed = 0;
    let detailsFetched = 0;
    let skippedByWatermark = 0;
    let supportMatched = 0;
    let ignoredNonSupport = 0;
    let capHit = false;
    let pagesScanned = 0;
    let after: string | undefined;

    for (let page = 0; page < SUPPORT_INBOX_MAX_LIST_PAGES; page += 1) {
      const pageSummary = await step.run(
        `poll-received-emails-${page}`,
        async () => {
          const params = new URLSearchParams({
            limit: String(SUPPORT_INBOX_LIST_PAGE_SIZE),
          });
          if (after) params.set("after", after);
          const pageResult = await resendGet<{ data?: ReceivedEmailSummary[] }>(
            `/emails/receiving?${params.toString()}`,
            key
          );
          const rows = pageResult.data ?? [];
          let pageSupport = 0;
          let pageIgnored = 0;
          let pageDetails = 0;
          let pageSkippedWatermark = 0;
          let pageCapHit = false;
          const pageMetadata: SupportInboxIngestMessage[] = [];

          for (const summary of rows) {
            const id =
              typeof summary.id === "string" ? summary.id.trim() : "";
            if (id.length === 0) {
              pageIgnored += 1;
              continue;
            }
            const summaryTimestamp =
              typeof summary.created_at === "string"
                ? Date.parse(summary.created_at)
                : Number.NaN;
            if (
              watermark > 0 &&
              Number.isFinite(summaryTimestamp) &&
              summaryTimestamp < watermark
            ) {
              pageSkippedWatermark += 1;
              continue;
            }
            if (
              detailsFetched + pageDetails >=
              SUPPORT_INBOX_MAX_DETAIL_FETCHES_PER_POLL
            ) {
              pageCapHit = true;
              break;
            }
            const detail = await resendGet<ReceivedEmailDetail>(
              `/emails/receiving/${encodeURIComponent(id)}`,
              key
            );
            pageDetails += 1;
            const detailTimestamp =
              typeof detail.created_at === "string"
                ? Date.parse(detail.created_at)
                : summaryTimestamp;
            if (
              watermark > 0 &&
              Number.isFinite(detailTimestamp) &&
              detailTimestamp < watermark
            ) {
              pageSkippedWatermark += 1;
              continue;
            }
            const recipient = detectSupportInboxRecipient({
              to: detail.to ?? summary.to,
              headers: detail.headers ?? summary.headers,
              text: detail.text,
              html: detail.html,
            });
            if (!recipient.matched) {
              pageIgnored += 1;
              continue;
            }
            const classification = classifySupportInboxMessage({
              from: detail.from ?? summary.from,
              subject: detail.subject ?? summary.subject,
              text: detail.text,
              html: detail.html,
            });
            const emailIdHash = await sha256HexForSupportInbox(
              detail.id ?? summary.id ?? id
            );
            const groupKey = await supportInboxGroupKey({
              sender: classification.sender,
              subject: classification.subject,
            });
            pageMetadata.push({
              emailIdHash,
              groupKey,
              sender: classification.sender,
              subject: classification.subject,
              receivedAt:
                Number.isFinite(detailTimestamp) && detailTimestamp > 0
                  ? detailTimestamp
                  : parseReceivedAt(
                      detail.created_at ?? summary.created_at,
                      Date.now()
                    ),
              priority: classification.priority,
              urgent: classification.urgent,
              quarantined: classification.quarantined,
              signalCode: classification.signalCode,
            });
            pageSupport += 1;
          }

          return {
            rowCount: rows.length,
            lastId:
              typeof rows[rows.length - 1]?.id === "string"
                ? rows[rows.length - 1]?.id
                : null,
            pageSupport,
            pageIgnored,
            pageDetails,
            pageSkippedWatermark,
            pageCapHit,
            pageMetadata,
          };
        }
      );

      pagesScanned += 1;
      listed += pageSummary.rowCount;
      detailsFetched += pageSummary.pageDetails;
      skippedByWatermark += pageSummary.pageSkippedWatermark;
      supportMatched += pageSummary.pageSupport;
      ignoredNonSupport += pageSummary.pageIgnored;
      metadata.push(...pageSummary.pageMetadata);
      capHit = capHit || pageSummary.pageCapHit;

      if (capHit) break;
      if (pageSummary.rowCount < SUPPORT_INBOX_LIST_PAGE_SIZE) break;
      const lastId = pageSummary.lastId;
      if (!lastId || lastId === after) break;
      after = lastId;
    }

    let inserted = 0;
    let duplicates = 0;
    if (metadata.length > 0) {
      const ingest = await step.run("ingest-support-metadata", async () => {
        return await convexServerCall<{
          inserted: number;
          duplicates: number;
        }>("/support-inbox/shadow/ingest", { messages: metadata });
      });
      inserted = safeCount(ingest.inserted);
      duplicates = safeCount(ingest.duplicates);
    }

    const urgent = metadata.filter((message) => message.urgent).length;
    const quarantined = metadata.filter(
      (message) => message.quarantined
    ).length;

    if (capHit) {
      await reportError({
        source: "inngest:support-inbox-shadow-poll",
        error: null,
        level: "warn",
        message: "Support inbox shadow poll hit its detail fetch cap",
        context: {
          pagesScanned,
          listed,
          detailsFetched,
          maxDetails: SUPPORT_INBOX_MAX_DETAIL_FETCHES_PER_POLL,
        },
      });
    }
    if (supportMatched > 0) {
      await reportError({
        source: "inngest:support-inbox-shadow-poll",
        error: null,
        level: "info",
        message: "Support inbox shadow poll completed",
        context: {
          pagesScanned,
          listed,
          detailsFetched,
          supportMatched,
          ignoredNonSupport,
          inserted,
          duplicates,
          urgent,
          quarantined,
          capHit,
        },
      });
    }

    return {
      listed,
      detailsFetched,
      skippedByWatermark,
      supportMatched,
      ignoredNonSupport,
      inserted,
      duplicates,
      urgent,
      quarantined,
      capHit,
      pagesScanned,
    };
  }
);

export const supportInboxShadowDigest = inngest.createFunction(
  {
    id: "support-inbox-shadow-digest",
    name: "Support inbox alerting shadow daily digest",
    retries: 2,
    triggers: [
      // Placeholder UTC daily time; exact ops timing requires confirmation.
      { cron: SUPPORT_INBOX_DAILY_DIGEST_CRON_PLACEHOLDER },
      { event: "support-inbox/shadow.digest" },
    ],
  },
  async ({ event, step }) => {
    if (!isSupportInboxPollingEnabled(process.env)) {
      return { skipped: "disabled" as const };
    }
    if (event?.name === "inngest/scheduled.timer") {
      await step.run("cron-heartbeat", () =>
        emitInngestCronHeartbeat({
          cron: "support-inbox-shadow-digest",
          expectedEveryMinutes: 24 * 60,
        })
      );
    }
    // No body/clock passed; Convex action uses its own real clock + persisted
    // shadowStartedAt and its own default-off activation flags.
    return await step.run("run-support-inbox-digest", async () => {
      return await convexServerCall<Record<string, unknown>>(
        "/support-inbox/digest/run",
        {}
      );
    });
  }
);
