import { z } from "zod";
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

const ReceivedEmailSummarySchema = z.object({
  id: z.string().optional(),
  from: z.string().optional(),
  to: z.union([z.string(), z.array(z.string())]).optional(),
  subject: z.string().optional(),
  created_at: z.string().optional(),
  headers: z.unknown().optional(),
});

const ReceivedEmailListResponseSchema = z.object({
  data: z.array(ReceivedEmailSummarySchema).optional(),
});

const ReceivedEmailDetailSchema = z.object({
  id: z.string().optional(),
  from: z.string().optional(),
  to: z.union([z.string(), z.array(z.string())]).optional(),
  subject: z.string().optional(),
  created_at: z.string().optional(),
  text: z.string().nullable().optional(),
  html: z.string().nullable().optional(),
  headers: z.unknown().optional(),
});

const SupportInboxShadowEnsureResponseSchema = z.object({
  created: z.boolean(),
  shadowStartedAt: z.number(),
  lastReceivedAt: z.number(),
  lastEmailIdHash: z.string(),
  newestSeenId: z.string().nullable().optional(),
  pollCursor: z.string().nullable().optional(),
});

const SupportInboxFilterUnseenResponseSchema = z.object({
  unseen: z.array(z.string()),
});

const SupportInboxPollStateResponseSchema = z.object({
  updated: z.boolean(),
  newestSeenId: z.string().nullable(),
  pollCursor: z.string().nullable(),
});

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
  skippedKnown: number;
  supportMatched: number;
  ignoredNonSupport: number;
  inserted: number;
  duplicates: number;
  urgent: number;
  quarantined: number;
  capHit: boolean;
  incompleteScan: boolean;
  pagesScanned: number;
};

type ScannedSupportInboxPage = {
  rowCount: number;
  firstId: string | null;
  lastId: string | null;
  boundaryReached: boolean;
  pageSupport: number;
  pageIgnored: number;
  pageDetails: number;
  pageSkippedKnown: number;
  pageCapHit: boolean;
  pageMetadata: SupportInboxIngestMessage[];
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

async function resendGet<T>(
  path: string,
  key: string,
  schema: z.ZodType<T>
): Promise<T> {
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
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        throw new Error(
          `support-inbox-shadow-poll: Resend ${safePath} returned invalid JSON`
        );
      }
      try {
        return schema.parse(parsed);
      } catch {
        throw new Error(
          `support-inbox-shadow-poll: Resend ${safePath} response schema invalid`
        );
      }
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
        skippedKnown: 0,
        supportMatched: 0,
        ignoredNonSupport: 0,
        inserted: 0,
        duplicates: 0,
        urgent: 0,
        quarantined: 0,
        capHit: false,
        incompleteScan: false,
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

    const ensured = await step.run("ensure-shadow-state", async () => {
      // No clock/shadow override is sent; Convex persists server-side once.
      const response = await convexServerCall<unknown>(
        "/support-inbox/shadow/ensure",
        {}
      );
      return SupportInboxShadowEnsureResponseSchema.parse(response);
    });
    const existingNewestSeenId = ensured.newestSeenId
      ? ensured.newestSeenId
      : null;
    const existingPollCursor = ensured.pollCursor
      ? ensured.pollCursor
      : null;

    const metadata: SupportInboxIngestMessage[] = [];
    let listed = 0;
    let detailsFetched = 0;
    let skippedKnown = 0;
    let supportMatched = 0;
    let ignoredNonSupport = 0;
    let pagesScanned = 0;
    let detailCapHit = false;
    let pageLimitHit = false;
    let nextNewestSeenId = existingNewestSeenId;
    let nextPollCursor = existingPollCursor;

    const scanPage = async (
      pageAfter: string | undefined,
      stepName: string,
      stopAtId?: string | null
    ): Promise<ScannedSupportInboxPage> => {
      return await step.run(stepName, async (): Promise<ScannedSupportInboxPage> => {
        const params = new URLSearchParams({
          limit: String(SUPPORT_INBOX_LIST_PAGE_SIZE),
        });
        if (pageAfter) params.set("after", pageAfter);
        const pageResult = await resendGet(
          `/emails/receiving?${params.toString()}`,
          key,
          ReceivedEmailListResponseSchema
        );
        const rows = pageResult.data ?? [];
        let boundaryReached = false;
        let candidateRows = rows;
        if (stopAtId) {
          const boundaryIndex = rows.findIndex((row) => {
            const rowId = typeof row.id === "string" ? row.id.trim() : "";
            return rowId.length > 0 && rowId === stopAtId;
          });
          if (boundaryIndex >= 0) {
            boundaryReached = true;
            candidateRows = rows.slice(0, boundaryIndex);
          }
        }
        let pageSupport = 0;
        let pageIgnored = 0;
        let pageDetails = 0;
        let pageSkippedKnown = 0;
        let pageCapHit = false;
        const pageMetadata: SupportInboxIngestMessage[] = [];
        const pageIgnoredHashes: string[] = [];
        const hashById = new Map<string, string>();
        const hashes: string[] = [];

        for (const summary of candidateRows) {
          const id =
            typeof summary.id === "string" ? summary.id.trim() : "";
          if (id.length === 0) continue;
          const emailIdHash = await sha256HexForSupportInbox(id);
          hashById.set(id, emailIdHash);
          hashes.push(emailIdHash);
        }
        const unseen = new Set<string>();
        if (hashes.length > 0) {
          const filtered = SupportInboxFilterUnseenResponseSchema.parse(
            await convexServerCall<unknown>(
              "/support-inbox/shadow/filter-unseen",
              { emailIdHashes: Array.from(new Set(hashes)) }
            )
          );
          for (const hash of filtered.unseen) unseen.add(hash);
        }

        for (const summary of candidateRows) {
          const id =
            typeof summary.id === "string" ? summary.id.trim() : "";
          if (id.length === 0) {
            pageIgnored += 1;
            continue;
          }
          const emailIdHash = hashById.get(id) ?? "";
          if (!unseen.has(emailIdHash)) {
            pageSkippedKnown += 1;
            continue;
          }
          if (
            detailsFetched + pageDetails >=
            SUPPORT_INBOX_MAX_DETAIL_FETCHES_PER_POLL
          ) {
            pageCapHit = true;
            break;
          }
          const detail = await resendGet(
            `/emails/receiving/${encodeURIComponent(id)}`,
            key,
            ReceivedEmailDetailSchema
          );
          pageDetails += 1;
          const recipient = detectSupportInboxRecipient({
            to: detail.to ?? summary.to,
            headers: detail.headers ?? summary.headers,
            text: detail.text,
            html: detail.html,
          });
          if (!recipient.matched) {
            pageIgnored += 1;
            pageIgnoredHashes.push(emailIdHash);
            continue;
          }
          const classification = classifySupportInboxMessage({
            from: detail.from ?? summary.from,
            subject: detail.subject ?? summary.subject,
            text: detail.text,
            html: detail.html,
          });
          const groupKey = await supportInboxGroupKey({
            sender: classification.sender,
            subject: classification.subject,
          });
          pageMetadata.push({
            emailIdHash,
            groupKey,
            sender: classification.sender,
            subject: classification.subject,
            receivedAt: parseReceivedAt(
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

        if (pageIgnoredHashes.length > 0) {
          await convexServerCall<{ inserted: number; duplicates: number }>(
            "/support-inbox/shadow/mark-ignored",
            { emailIdHashes: Array.from(new Set(pageIgnoredHashes)) }
          );
        }

        const firstRowId = rows[0]?.id;
        const firstId = typeof firstRowId === "string" ? firstRowId : null;
        const lastRowId = rows[rows.length - 1]?.id;
        const lastId = typeof lastRowId === "string" ? lastRowId : null;
        return {
          rowCount: rows.length,
          firstId,
          lastId,
          boundaryReached,
          pageSupport,
          pageIgnored,
          pageDetails,
          pageSkippedKnown,
          pageCapHit,
          pageMetadata,
        };
      });
    };

    const accumulatePage = (page: ScannedSupportInboxPage): void => {
      pagesScanned += 1;
      listed += page.rowCount;
      detailsFetched += page.pageDetails;
      skippedKnown += page.pageSkippedKnown;
      supportMatched += page.pageSupport;
      ignoredNonSupport += page.pageIgnored;
      metadata.push(...page.pageMetadata);
    };

    let freshComplete = false;
    let freshEndReached = false;
    let freshLastFullyProcessedId: string | null = null;
    let freshAfter: string | undefined;
    for (let page = 0; page < SUPPORT_INBOX_MAX_LIST_PAGES; page += 1) {
      const pageSummary = await scanPage(
        freshAfter,
        `poll-received-emails-newest-${page}`,
        existingNewestSeenId
      );
      accumulatePage(pageSummary);
      if (pageSummary.pageCapHit) {
        // Do not advance the newest boundary past a page that was not fully
        // processed. (With the current 25-row page / 50-detail caps page 0
        // cannot hit the detail cap, but keep this invariant future-proof.)
        detailCapHit = true;
        break;
      }
      if (page === 0 && pageSummary.firstId) {
        nextNewestSeenId = pageSummary.firstId;
      }
      if (pageSummary.boundaryReached) {
        freshComplete = true;
        break;
      }
      if (
        pageSummary.rowCount < SUPPORT_INBOX_LIST_PAGE_SIZE ||
        !pageSummary.lastId ||
        pageSummary.lastId === freshAfter
      ) {
        freshComplete = true;
        freshEndReached = true;
        break;
      }
      freshAfter = pageSummary.lastId;
      freshLastFullyProcessedId = pageSummary.lastId;
    }

    if (!freshComplete && !detailCapHit) {
      pageLimitHit = true;
    }

    if (freshComplete && freshEndReached) {
      // The fresh scan reached the end of the mailbox, so there is no older
      // continuation backlog left.
      nextPollCursor = null;
    } else if (!freshComplete) {
      // A fresh multipage scan hit its detail/page cap before reaching the
      // previous boundary. Resume after the last fully processed page so the
      // next poll can finish the remaining fresh pages before continuing the
      // older backlog. Never advance past a partially processed page.
      if (freshLastFullyProcessedId) {
        nextPollCursor = freshLastFullyProcessedId;
      }
      if (freshAfter && freshLastFullyProcessedId === null) {
        nextPollCursor = existingPollCursor;
      }
    }

    if (freshComplete && !freshEndReached && existingPollCursor) {
      let deepCursor: string | null = existingPollCursor;
      let deepComplete = false;
      let deepDetailCapHit = false;
      const remainingPages = SUPPORT_INBOX_MAX_LIST_PAGES - pagesScanned;
      for (let page = 0; page < remainingPages; page += 1) {
        const pageSummary = await scanPage(
          deepCursor ?? undefined,
          `poll-received-emails-resume-${page}`
        );
        accumulatePage(pageSummary);
        if (pageSummary.pageCapHit) {
          detailCapHit = true;
          deepDetailCapHit = true;
          break;
        }
        if (
          pageSummary.rowCount < SUPPORT_INBOX_LIST_PAGE_SIZE ||
          !pageSummary.lastId ||
          pageSummary.lastId === deepCursor
        ) {
          deepComplete = true;
          break;
        }
        deepCursor = pageSummary.lastId;
      }
      if (deepComplete) {
        nextPollCursor = null;
      } else {
        nextPollCursor = deepCursor;
        if (!deepDetailCapHit) {
          pageLimitHit = true;
        }
      }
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

    if (
      nextNewestSeenId !== existingNewestSeenId ||
      nextPollCursor !== existingPollCursor
    ) {
      await step.run("save-poll-state", async () => {
        const response = await convexServerCall<unknown>(
          "/support-inbox/shadow/poll-state",
          {
            newestSeenId: nextNewestSeenId,
            pollCursor: nextPollCursor,
          }
        );
        return SupportInboxPollStateResponseSchema.parse(response);
      });
    }

    await step.run("run-urgent-alerts", async () => {
      return await convexServerCall<Record<string, unknown>>(
        "/support-inbox/urgent/run",
        {}
      );
    });

    const urgent = metadata.filter((message) => message.urgent).length;
    const quarantined = metadata.filter(
      (message) => message.quarantined
    ).length;
    const capHit = detailCapHit || pageLimitHit;
    const incompleteScan = capHit;

    if (capHit) {
      await reportError({
        source: "inngest:support-inbox-shadow-poll",
        error: null,
        level: "warn",
        message: "Support inbox shadow poll hit its detail or list page cap",
        context: {
          pagesScanned,
          listed,
          detailsFetched,
          maxDetails: SUPPORT_INBOX_MAX_DETAIL_FETCHES_PER_POLL,
          maxPages: SUPPORT_INBOX_MAX_LIST_PAGES,
          capHit,
          detailCapHit,
          pageLimitHit,
          incompleteScan,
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
          skippedKnown,
          inserted,
          duplicates,
          urgent,
          quarantined,
          capHit,
          incompleteScan,
        },
      });
    }

    return {
      listed,
      detailsFetched,
      skippedKnown,
      supportMatched,
      ignoredNonSupport,
      inserted,
      duplicates,
      urgent,
      quarantined,
      capHit,
      incompleteScan,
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
