import { inngest } from "../client";
import {
  ConvexServerCallError,
  convexServerCall,
} from "@/lib/convex-server-call";
import { parseKajabiPurchaseEmail } from "@/lib/kajabi/parse-purchase-email";
import { reportError } from "@/lib/observability";
import { sendOpsAlert } from "@/lib/ops-alerts";
import { emitInngestCronHeartbeat } from "../heartbeat";

/**
 * Polls Resend for Kajabi purchase confirmations addressed to the support
 * inbox and enqueues them in `kajabiPurchaseInbox` for admin review.
 *
 * Why polling: the current Kajabi plan does not expose webhooks, so `support@`
 * is a recipient on each offer and Resend receives the confirmation. The
 * queue is intentionally review-only — an admin approves the onboarding.
 *
 * Data source: `GET /emails/receiving?to=<receiving address>`.
 * Dedupe: `upsertFromEmail` is idempotent on the Resend email id and the
 * Kajabi purchase id.
 */
const RESEND_API_URL = "https://api.resend.com";

type ReceivedEmailSummary = {
  id: string;
  from?: string;
  to?: string[];
  created_at?: string;
  subject?: string;
};

type ReceivedEmailDetail = {
  id: string;
  from?: string;
  to?: string[];
  created_at?: string;
  subject?: string;
  text?: string | null;
  html?: string | null;
};

function resendKey(): string {
  // Receiving mail needs a full-access Resend key. The sending key may be
  // send-only (the current failure mode: 401 restricted_api_key), so allow a
  // dedicated key without widening the send credential. This runs in the
  // Vercel/Next server env; setting the key only in Convex is not enough.
  // `??` would select an empty string; the documented blank row must fall
  // through to the send key.
  const key =
    process.env.RESEND_RECEIVING_API_KEY || process.env.RESEND_API_KEY;
  if (!key) {
    throw new Error("kajabi-inbox-sync: RESEND_API_KEY is not configured");
  }
  return key;
}

async function resendGet<T>(path: string): Promise<T> {
  const res = await fetch(`${RESEND_API_URL}${path}`, {
    headers: { Authorization: `Bearer ${resendKey()}` },
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 200);
    if (res.status === 401) {
      // Once a day: the inbox cannot be read at all, so/admin never sees new
      // Kajabi purchases. The most common cause is a send-only API key.
      await sendOpsAlert({
        severity: "warning",
        event: "email.kajabi_inbox.auth",
        message:
          "Kajabi inbox sync cannot read received email: the Resend key is send-only. Add RESEND_RECEIVING_API_KEY with read access.",
        source: "inngest:kajabi-inbox-sync",
        dedupeKey: "email.kajabi_inbox.auth",
        dedupeWindowMs: 24 * 60 * 60 * 1000,
      });
    }
    throw new Error(
      `kajabi-inbox-sync: Resend ${path} returned ${res.status}: ${detail}`
    );
  }
  return (await res.json()) as T;
}

async function processPurchaseCandidate(
  candidate: ReceivedEmailSummary
): Promise<"inserted" | "skipped"> {
  const detail = await resendGet<ReceivedEmailDetail>(
    `/emails/receiving/${candidate.id}`
  );
  const parsed = parseKajabiPurchaseEmail({
    subject: detail.subject ?? candidate.subject ?? "",
    text: detail.text,
    html: detail.html,
  });
  if (!parsed) return "skipped";

  // `rawText` is required by the upsert endpoint. A subject-only
  // message (purchase-shaped subject, empty body) used to be sent as
  // an empty string, which the endpoint rejected with a 400 and the
  // whole sequential batch died on — leaving every older genuine
  // confirmation unimported on every subsequent poll. Skip it here
  // instead; the admin queue only ever needs messages with content.
  const rawText =
    detail.text && detail.text.trim().length > 0
      ? detail.text
      : (detail.html ?? "");
  if (rawText.trim().length === 0) return "skipped";

  const receivedAt = detail.created_at
    ? new Date(detail.created_at).getTime()
    : Date.now();

  let result: { success: boolean; inserted?: boolean };
  try {
    result = await convexServerCall<{
      success: boolean;
      inserted?: boolean;
    }>("/kajabi-purchase-inbox/upsert", {
      resendEmailId: detail.id,
      fromAddress: detail.from ?? candidate.from ?? "unknown",
      subject: detail.subject ?? candidate.subject ?? "",
      receivedAt,
      offerTitle: parsed.offerTitle,
      purchaseType: parsed.purchaseType,
      instructorName: parsed.instructorName,
      studentName: parsed.studentName,
      studentEmail: parsed.studentEmail,
      kajabiPurchaseId: parsed.kajabiPurchaseId,
      kajabiContactId: parsed.kajabiContactId,
      rawText,
    });
  } catch (error) {
    // A 4xx from the upsert is deterministic: replaying the same
    // message cannot succeed, and letting it throw would abort the
    // rest of the batch. Skip this message and keep going. 5xx,
    // auth, and network failures stay fatal so Inngest retries.
    if (
      error instanceof ConvexServerCallError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 401 &&
      error.status !== 429
    ) {
      return "skipped";
    }
    throw error;
  }

  return result.inserted === false ? "skipped" : "inserted";
}

export const kajabiInboxSync = inngest.createFunction(
  {
    id: "kajabi-inbox-sync",
    name: "Sync Kajabi purchase confirmations from Resend",
    retries: 2,
    triggers: [
      // The inbox path ends in a manual approve click, so hourly latency is
      // invisible. See docs/runbooks/cron-inventory.md.
      { cron: "0 * * * *" },
      { event: "kajabi/inbox.sync" },
    ],
  },
  async ({ event, step }) => {
    if (event?.name === "inngest/scheduled.timer") {
      await step.run("cron-heartbeat", () =>
        emitInngestCronHeartbeat({
          cron: "kajabi-inbox-sync",
          expectedEveryMinutes: 60,
        })
      );
    }

    const receivingAddress = process.env.KAJABI_INBOX_RECEIVING_ADDRESS;

    // Page through the whole receiving list, not a fixed window. The inbox
    // is a shared support address: any sender can add mail, so a burst of
    // newer messages (or a flood of purchase-shaped ones) must not push a
    // real confirmation off the end of the scan. Dedupe on the Resend email
    // id makes re-reading old pages harmless.
    //
    // Each page lists and processes its candidates in one step so a long scan
    // is resumable at page boundaries without paying one Inngest execution per
    // historical candidate on every poll. The cap is a runaway guard only;
    // hitting it is reported so an operator can drain the backlog by hand.
    const MAX_LIST_PAGES = 40;
    const PAGE_SIZE = 100;

    let after: string | undefined;
    let exhausted = false;
    let pagesScanned = 0;
    let listed = 0;
    let candidates = 0;
    let inserted = 0;
    let skipped = 0;

    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const pageSummary = await step.run(
        `sync-received-emails-${page}`,
        async () => {
          const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
          if (receivingAddress) params.set("to", receivingAddress);
          if (after) params.set("after", after);
          const pageResult = await resendGet<{ data?: ReceivedEmailSummary[] }>(
            `/emails/receiving?${params.toString()}`
          );
          const rows = pageResult.data ?? [];
          const candidates = rows.filter((email) =>
            /new purchase for/i.test(email.subject ?? "")
          );

          let pageInserted = 0;
          let pageSkipped = 0;
          for (const candidate of candidates) {
            const outcome = await processPurchaseCandidate(candidate);
            if (outcome === "inserted") pageInserted += 1;
            else pageSkipped += 1;
          }

          return {
            rowCount: rows.length,
            lastId: rows[rows.length - 1]?.id ?? null,
            candidateCount: candidates.length,
            inserted: pageInserted,
            skipped: pageSkipped,
          };
        }
      );

      pagesScanned += 1;
      listed += pageSummary.rowCount;
      candidates += pageSummary.candidateCount;
      inserted += pageSummary.inserted;
      skipped += pageSummary.skipped;

      if (pageSummary.rowCount < PAGE_SIZE) {
        exhausted = true;
        break;
      }
      if (!pageSummary.lastId || pageSummary.lastId === after) {
        exhausted = true;
        break;
      }
      after = pageSummary.lastId;
    }

    if (!exhausted) {
      await reportError({
        source: "inngest:kajabi-inbox-sync",
        error: null,
        level: "warn",
        message: "Kajabi inbox scan hit its page cap; older mail was not examined",
        context: { pages: pagesScanned, messages: listed, pageSize: PAGE_SIZE },
      });
    }

    if (inserted > 0 || skipped > 0) {
      await reportError({
        source: "inngest:kajabi-inbox-sync",
        error: null,
        level: "info",
        message: "Kajabi inbox sync completed",
        context: {
          listed,
          candidates,
          inserted,
          skipped,
        },
      });
    }

    return {
      listed,
      candidates,
      inserted,
      skipped,
    };
  }
);
