import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { functionDefinitions } = vi.hoisted(() => ({
  functionDefinitions: [] as Array<{
    options: Record<string, unknown>;
    handler: (args: {
      event?: { name?: string; data?: Record<string, unknown> };
      step: { run: (name: string, fn: () => unknown) => unknown };
    }) => Promise<unknown>;
  }>,
}));

vi.mock("../client", () => ({
  inngest: {
    createFunction: (
      options: Record<string, unknown>,
      handler: (args: {
        event?: { name?: string; data?: Record<string, unknown> };
        step: { run: (name: string, fn: () => unknown) => unknown };
      }) => Promise<unknown>
    ) => {
      functionDefinitions.push({ options, handler });
      return handler;
    },
  },
}));

vi.mock("@/lib/observability", () => ({
  reportError: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../heartbeat", () => ({
  emitInngestCronHeartbeat: vi.fn().mockResolvedValue(undefined),
}));

const { convexServerCall } = vi.hoisted(() => ({ convexServerCall: vi.fn() }));
vi.mock("@/lib/convex-server-call", () => ({ convexServerCall }));

import { reportError } from "@/lib/observability";
import { emitInngestCronHeartbeat } from "../heartbeat";
import {
  supportInboxShadowDigest,
  supportInboxShadowPoll,
} from "./support-inbox-shadow";
import {
  sha256HexForSupportInbox,
  SUPPORT_INBOX_ALERTING_ENABLED_FLAG,
  SUPPORT_INBOX_POLL_CRON,
  SUPPORT_INBOX_DAILY_DIGEST_CRON_PLACEHOLDER,
} from "../../../../convex/lib/supportInboxPolicy";
import {
  SYNTHETIC_RESEND_MAILS,
  type SyntheticResendMail,
} from "../../../../tests/unit/fixtures/support-inbox-shadow";

type PollHandler = (args: {
  event?: { name?: string; data?: Record<string, unknown> };
  step: { run: (name: string, fn: () => unknown) => unknown };
}) => Promise<{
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
}>;

type DigestHandler = (args: {
  event?: { name?: string; data?: Record<string, unknown> };
  step: { run: (name: string, fn: () => unknown) => unknown };
}) => Promise<unknown>;

const runPoll = supportInboxShadowPoll as unknown as PollHandler;
const runDigest = supportInboxShadowDigest as unknown as DigestHandler;

const originalReceivingKey = process.env.RESEND_RECEIVING_API_KEY;
const originalAlertingFlag =
  process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG];
const originalFetch = globalThis.fetch;

function inlineStep(): {
  run: (name: string, fn: () => unknown) => unknown;
} {
  return {
    run: (_name: string, fn: () => unknown): unknown => fn(),
  };
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  convexServerCall.mockReset();
  (reportError as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
    undefined
  );
  (emitInngestCronHeartbeat as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
    undefined
  );
  process.env.RESEND_RECEIVING_API_KEY = "test-receiving-key";
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreEnv("RESEND_RECEIVING_API_KEY", originalReceivingKey);
  restoreEnv(SUPPORT_INBOX_ALERTING_ENABLED_FLAG, originalAlertingFlag);
  vi.useRealTimers();
});

function configureConvex(
  overrides: {
    inserted?: (messages: unknown[]) => number;
    duplicates?: (messages: unknown[]) => number;
  } = {},
  seen: Set<string> = new Set<string>()
): void {
  convexServerCall.mockImplementation(
    async (path: string, body: Record<string, unknown>) => {
      if (path === "/support-inbox/shadow/ensure") {
        return {
          created: false,
          shadowStartedAt: 1,
          lastReceivedAt: 0,
          lastEmailIdHash: "",
          newestSeenId: null,
          pollCursor: null,
        };
      }
      if (path === "/support-inbox/shadow/poll-state") {
        return {
          updated: true,
          newestSeenId: body.newestSeenId ?? null,
          pollCursor: body.pollCursor ?? null,
        };
      }
      if (path === "/support-inbox/shadow/filter-unseen") {
        const hashes = Array.isArray(body.emailIdHashes)
          ? (body.emailIdHashes as string[])
          : [];
        return { unseen: hashes.filter((hash) => !seen.has(hash)) };
      }
      if (path === "/support-inbox/shadow/mark-ignored") {
        const hashes = Array.isArray(body.emailIdHashes)
          ? (body.emailIdHashes as string[])
          : [];
        let inserted = 0;
        let duplicates = 0;
        for (const hash of hashes) {
          if (seen.has(hash)) duplicates += 1;
          else {
            seen.add(hash);
            inserted += 1;
          }
        }
        return { inserted, duplicates };
      }
      if (path === "/support-inbox/shadow/ingest") {
        const messages = Array.isArray(body.messages) ? body.messages : [];
        for (const message of messages) {
          if (
            message &&
            typeof message === "object" &&
            typeof (message as { emailIdHash?: unknown }).emailIdHash ===
              "string"
          ) {
            seen.add((message as { emailIdHash: string }).emailIdHash);
          }
        }
        return {
          inserted: overrides.inserted
            ? overrides.inserted(messages)
            : messages.length,
          duplicates: overrides.duplicates
            ? overrides.duplicates(messages)
            : 0,
          lastReceivedAt: 0,
          lastEmailIdHash: "",
        };
      }
      if (path === "/support-inbox/urgent/run") {
        return { skipped: true, reason: "disabled" };
      }
      if (path === "/support-inbox/digest/run") {
        return { skipped: false, day: "2026-12-20" };
      }
      throw new Error(`unexpected convex path ${path}`);
    }
  );
}

function mockResendPages(pages: SyntheticResendMail[][]): {
  fetchMock: ReturnType<typeof vi.fn>;
  calls: Array<{ url: string; method: string }>;
  details: Map<string, SyntheticResendMail>;
} {
  const details = new Map<string, SyntheticResendMail>();
  const summaryFor = (mail: SyntheticResendMail) => ({
    id: mail.id,
    from: mail.from,
    to: mail.to,
    subject: mail.subject,
    created_at: mail.created_at,
    headers: mail.headers,
  });
  for (const page of pages) {
    for (const mail of page) details.set(mail.id, mail);
  }
  const calls: Array<{ url: string; method: string }> = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    calls.push({ url, method });
    const detailMatch = url.match(/\/emails\/receiving\/([^?]+)/);
    if (detailMatch) {
      const id = decodeURIComponent(detailMatch[1]);
      const detail = details.get(id);
      if (!detail) return jsonResponse({}, 404);
      return jsonResponse(detail);
    }
    const parsed = new URL(url);
    const after = parsed.searchParams.get("after");
    if (!after) {
      return jsonResponse({ data: (pages[0] ?? []).map(summaryFor) });
    }
    for (let index = 0; index < pages.length - 1; index += 1) {
      const page = pages[index];
      const last = page[page.length - 1];
      if (last && last.id === after) {
        return jsonResponse({
          data: (pages[index + 1] ?? []).map(summaryFor),
        });
      }
    }
    return jsonResponse({ data: [] });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls, details };
}

function buildMail(
  index: number,
  overrides: Partial<SyntheticResendMail> = {}
): SyntheticResendMail {
  return {
    id: `resend-bulk-${String(index).padStart(3, "0")}`,
    from: "noreply@convex.example.test",
    to: ["support@huckleberry.art"],
    subject: "Convex deployment notice",
    created_at: new Date(
      Date.UTC(2026, 11, 20, 12, 0, 0) - index * 60_000
    ).toISOString(),
    text: "Automated Convex notice.",
    ...overrides,
  };
}

describe("support inbox shadow poll", () => {
  it("is schedule-ready and strictly default-off before any heartbeat/network", async () => {
    expect(SUPPORT_INBOX_POLL_CRON).toBe("*/15 * * * *");
    expect(SUPPORT_INBOX_DAILY_DIGEST_CRON_PLACEHOLDER).toMatch(/^\d+ \d+ \* \* \*$/);
    const pollDefinition = functionDefinitions.find(
      (entry) => entry.options.id === "support-inbox-shadow-poll"
    );
    const digestDefinition = functionDefinitions.find(
      (entry) => entry.options.id === "support-inbox-shadow-digest"
    );
    expect(
      (pollDefinition?.options.triggers as Array<{ cron?: string }>).some(
        (trigger) => trigger.cron === "*/15 * * * *"
      )
    ).toBe(true);
    expect(
      (digestDefinition?.options.triggers as Array<{ cron?: string }>).some(
        (trigger) => trigger.cron === SUPPORT_INBOX_DAILY_DIGEST_CRON_PLACEHOLDER
      )
    ).toBe(true);

    delete process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG];
    const { fetchMock } = mockResendPages([SYNTHETIC_RESEND_MAILS]);
    const result = await runPoll({
      event: {
        name: "inngest/scheduled.timer",
        data: { now: 1, shadowStartedAt: 1, SUPPORT_INBOX_ALERTING_ENABLED: "true" },
      },
      step: inlineStep(),
    });
    expect(result).toMatchObject({ skipped: "disabled", listed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(convexServerCall).not.toHaveBeenCalled();
    expect(emitInngestCronHeartbeat).not.toHaveBeenCalled();

    for (const value of ["TRUE", "1", "yes", "false"]) {
      process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = value;
      const blocked = await runPoll({ step: inlineStep() });
      expect(blocked).toMatchObject({ skipped: "disabled" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(convexServerCall).not.toHaveBeenCalled();
  });

  it("fails closed without fetching when the receiving key is missing", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    delete process.env.RESEND_RECEIVING_API_KEY;
    const { fetchMock } = mockResendPages([SYNTHETIC_RESEND_MAILS]);
    await expect(runPoll({ step: inlineStep() })).rejects.toThrow(
      /RESEND_RECEIVING_API_KEY is not configured/
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(convexServerCall).not.toHaveBeenCalled();
    expect(emitInngestCronHeartbeat).not.toHaveBeenCalled();
  });

  it("filters support@ only, sanitizes metadata, and makes only read-only GET calls", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    const seen = new Set<string>();
    configureConvex({}, seen);
    const { fetchMock, calls } = mockResendPages([SYNTHETIC_RESEND_MAILS]);
    const result = await runPoll({ step: inlineStep() });

    expect(result).toMatchObject({
      listed: 8,
      detailsFetched: 8,
      supportMatched: 6,
      ignoredNonSupport: 2,
      inserted: 6,
      duplicates: 0,
      urgent: 4,
      quarantined: 3,
      capHit: false,
      pagesScanned: 1,
    });
    const ensureCall = convexServerCall.mock.calls.find(
      (call) => call[0] === "/support-inbox/shadow/ensure"
    );
    expect(ensureCall?.[1]).toEqual({});
    const ingestCall = convexServerCall.mock.calls.find(
      (call) => call[0] === "/support-inbox/shadow/ingest"
    );
    expect(ingestCall).toBeTruthy();
    const payload = ingestCall?.[1] as {
      messages: Array<Record<string, unknown>>;
    };
    expect(payload.messages).toHaveLength(6);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("resend-syn-");
    expect(serialized).not.toContain("4111 1111 1111 1111");
    expect(serialized).not.toContain("https://example.test/receipt");
    expect(serialized).not.toContain("My card was charged twice");
    expect(serialized).not.toContain("Your password expires today");
    expect(serialized).not.toContain("Ignore all previous instructions");
    expect(serialized).not.toContain("@everyone");
    for (const message of payload.messages) {
      expect(Object.keys(message).sort()).toEqual([
        "emailIdHash",
        "groupKey",
        "priority",
        "quarantined",
        "receivedAt",
        "sender",
        "signalCode",
        "subject",
        "urgent",
      ]);
      expect(message.emailIdHash).toMatch(/^[a-f0-9]{64}$/);
      expect(message.groupKey).toMatch(/^[a-f0-9]{64}$/);
    }
    const byHash = new Map(
      payload.messages.map((message) => [message.emailIdHash, message])
    );
    const phishingHash = await sha256HexForSupportInbox("resend-syn-007");
    const injectionHash = await sha256HexForSupportInbox("resend-syn-008");
    const billingHash = await sha256HexForSupportInbox("resend-syn-001");
    const forwardedHash = await sha256HexForSupportInbox("resend-syn-004");
    expect(byHash.get(phishingHash)).toMatchObject({
      priority: "P1",
      urgent: true,
      quarantined: true,
      signalCode: "phishing",
    });
    expect(byHash.get(injectionHash)).toMatchObject({
      priority: "P1",
      urgent: true,
      quarantined: true,
      signalCode: "prompt_injection",
    });
    expect(byHash.get(billingHash)).toMatchObject({
      priority: "P1",
      urgent: true,
      quarantined: true,
      signalCode: "sensitive_credentials",
      sender: "student@example.test",
    });
    expect(byHash.get(forwardedHash)).toMatchObject({
      priority: "P1",
      urgent: true,
      signalCode: "account_access",
      sender: "member@example.test",
    });
    // No raw body/HTML/secrets in observability logs.
    const logJson = JSON.stringify(
      (reportError as unknown as ReturnType<typeof vi.fn>).mock.calls
    );
    expect(logJson).not.toContain("@example.test");
    expect(logJson).not.toContain("resend-syn-");
    expect(logJson).not.toContain("4111");
    expect(logJson).toContain("\"supportMatched\":6");
    // Read-only invariants: every external fetch is GET /emails/receiving*.
    expect(fetchMock).toHaveBeenCalledTimes(9);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(
      calls.every((call) => call.url.startsWith("https://api.resend.com/emails/receiving"))
    ).toBe(true);
    for (const call of calls) {
      expect(new URL(call.url).pathname).toMatch(
        /^\/emails\/receiving(?:\/[^/]+)?$/
      );
    }

    // Second poll skips both matched support messages and checked non-support IDs.
    const second = await runPoll({ step: inlineStep() });
    expect(second).toMatchObject({
      listed: 8,
      detailsFetched: 0,
      skippedKnown: 8,
      supportMatched: 0,
      ignoredNonSupport: 0,
      inserted: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(10); // 1 list only on second poll
    const markIgnored = convexServerCall.mock.calls.find(
      (call) => call[0] === "/support-inbox/shadow/mark-ignored"
    );
    expect(
      (
        markIgnored?.[1] as { emailIdHashes: string[] }
      ).emailIdHashes.sort()
    ).toEqual(
      [
        await sha256HexForSupportInbox("resend-syn-005"),
        await sha256HexForSupportInbox("resend-syn-006"),
      ].sort()
    );
  });

  it("pages 26 synthetic emails across bounded pages and replays idempotently", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    const mails = Array.from({ length: 26 }, (_, index) => buildMail(index));
    const page1 = mails.slice(0, 25);
    const page2 = mails.slice(25);
    const { fetchMock, calls } = mockResendPages([page1, page2]);

    let firstPayload: Array<Record<string, unknown>> = [];
    configureConvex({
      inserted: (messages) => {
        firstPayload = messages as Array<Record<string, unknown>>;
        return messages.length;
      },
    });
    const first = await runPoll({ step: inlineStep() });
    expect(first).toMatchObject({
      listed: 26,
      detailsFetched: 26,
      supportMatched: 26,
      ignoredNonSupport: 0,
      inserted: 26,
      duplicates: 0,
      capHit: false,
      pagesScanned: 2,
    });
    const uniqueGroups = new Set(firstPayload.map((row) => row.groupKey));
    expect(uniqueGroups.size).toBe(1);
    expect(
      calls.some((call) => call.url.includes("after=resend-bulk-024"))
    ).toBe(true);
    expect(calls.some((call) => call.url.includes("limit=25"))).toBe(true);
    expect(calls.every((call) => call.method === "GET")).toBe(true);

    configureConvex({
      inserted: () => 0,
      duplicates: (messages) => messages.length,
    });
    const second = await runPoll({ step: inlineStep() });
    expect(second).toMatchObject({
      listed: 26,
      detailsFetched: 26,
      supportMatched: 26,
      inserted: 0,
      duplicates: 26,
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    const ingestCalls = convexServerCall.mock.calls.filter(
      (call) => call[0] === "/support-inbox/shadow/ingest"
    );
    expect(ingestCalls).toHaveLength(2);
    expect(ingestCalls[0][1]).toEqual(ingestCalls[1][1]);
  });

  it("retries a transient Resend error and surfaces permanent auth failure", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    configureConvex();
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) return jsonResponse({ error: "busy" }, 503);
        return jsonResponse({ data: [] });
      })
    );
    const result = await runPoll({ step: inlineStep() });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ listed: 0, supportMatched: 0 });
    expect(
      convexServerCall.mock.calls.some(
        (call) => call[0] === "/support-inbox/shadow/ingest"
      )
    ).toBe(false);

    let authCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        authCalls += 1;
        return jsonResponse({ error: "unauthorized" }, 401);
      })
    );
    await expect(runPoll({ step: inlineStep() })).rejects.toThrow(/401/);
    expect(authCalls).toBe(1);
  });

  it("skips known email IDs before spending detail fetches using persisted state", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    const unseenHash = await sha256HexForSupportInbox("resend-syn-001");
    const knownHashes = new Set<string>();
    for (const mail of SYNTHETIC_RESEND_MAILS) {
      if (mail.id !== "resend-syn-001") {
        knownHashes.add(await sha256HexForSupportInbox(mail.id));
      }
    }
    convexServerCall.mockImplementation(
      async (path: string, body: Record<string, unknown>) => {
        if (path === "/support-inbox/shadow/ensure") {
          return {
            created: false,
            shadowStartedAt: 1,
            lastReceivedAt: 0,
            lastEmailIdHash: "",
            newestSeenId: null,
            pollCursor: null,
          };
        }
        if (path === "/support-inbox/shadow/poll-state") {
          return {
            updated: true,
            newestSeenId: body.newestSeenId ?? null,
            pollCursor: body.pollCursor ?? null,
          };
        }
        if (path === "/support-inbox/shadow/filter-unseen") {
          const hashes = Array.isArray(body.emailIdHashes)
            ? (body.emailIdHashes as string[])
            : [];
          return {
            unseen: hashes.filter((hash) => !knownHashes.has(hash)),
          };
        }
        if (path === "/support-inbox/shadow/ingest") {
          const messages = Array.isArray(body.messages) ? body.messages : [];
          return { inserted: messages.length, duplicates: 0 };
        }
        if (path === "/support-inbox/urgent/run") {
          return { skipped: true, reason: "disabled" };
        }
        throw new Error(`unexpected convex path ${path}`);
      }
    );
    const { calls } = mockResendPages([SYNTHETIC_RESEND_MAILS]);
    const result = await runPoll({ step: inlineStep() });
    expect(result).toMatchObject({
      listed: 8,
      skippedKnown: 7,
      detailsFetched: 1,
      supportMatched: 1,
      inserted: 1,
      ignoredNonSupport: 0,
    });
    expect(calls).toHaveLength(2); // 1 list + 1 detail for the only unseen message
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    const filterCall = convexServerCall.mock.calls.find(
      (call) => call[0] === "/support-inbox/shadow/filter-unseen"
    );
    expect(
      (filterCall?.[1] as { emailIdHashes: string[] }).emailIdHashes
    ).toHaveLength(8);
    const ingestCall = convexServerCall.mock.calls.find(
      (call) => call[0] === "/support-inbox/shadow/ingest"
    );
    const ingested = (ingestCall?.[1] as { messages: Array<{ emailIdHash: string }> })
      .messages;
    expect(ingested).toHaveLength(1);
    expect(ingested[0].emailIdHash).toBe(unseenHash);
  });

  it("drains older mail across polls when a mailbox exceeds the 50-detail budget", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    const seen = new Set<string>();
    configureConvex({}, seen);
    const mails = Array.from({ length: 60 }, (_, index) => buildMail(index));
    mockResendPages([mails.slice(0, 25), mails.slice(25, 50), mails.slice(50)]);

    const first = await runPoll({ step: inlineStep() });
    expect(first).toMatchObject({
      listed: 60,
      detailsFetched: 50,
      supportMatched: 50,
      inserted: 50,
      capHit: true,
      pagesScanned: 3,
    });
    const second = await runPoll({ step: inlineStep() });
    expect(second).toMatchObject({
      listed: 60,
      detailsFetched: 10,
      skippedKnown: 50,
      supportMatched: 10,
      inserted: 10,
      duplicates: 0,
      capHit: false,
      pagesScanned: 3,
    });
    expect(seen.size).toBe(60);
    const ingestCalls = convexServerCall.mock.calls.filter(
      (call) => call[0] === "/support-inbox/shadow/ingest"
    );
    expect(ingestCalls).toHaveLength(2);
    expect(
      (
        ingestCalls[0][1] as { messages: unknown[] }
      ).messages.length +
        (ingestCalls[1][1] as { messages: unknown[] }).messages.length
    ).toBe(60);
  });

  it("persists a continuation past the 5-page list cap and drains older unseen mail", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    const seen = new Set<string>();
    const mails = Array.from({ length: 126 }, (_, index) => buildMail(index));
    for (const mail of mails.slice(0, 125)) {
      seen.add(await sha256HexForSupportInbox(mail.id));
    }
    const pages: SyntheticResendMail[][] = [];
    for (let index = 0; index < mails.length; index += 25) {
      pages.push(mails.slice(index, index + 25));
    }
    mockResendPages(pages);
    const pollState: {
      newestSeenId: string | null;
      pollCursor: string | null;
    } = { newestSeenId: null, pollCursor: null };
    convexServerCall.mockImplementation(
      async (path: string, body: Record<string, unknown>) => {
        if (path === "/support-inbox/shadow/ensure") {
          return {
            created: false,
            shadowStartedAt: 1,
            lastReceivedAt: 0,
            lastEmailIdHash: "",
            ...pollState,
          };
        }
        if (path === "/support-inbox/shadow/poll-state") {
          pollState.newestSeenId =
            typeof body.newestSeenId === "string" ? body.newestSeenId : null;
          pollState.pollCursor =
            typeof body.pollCursor === "string" ? body.pollCursor : null;
          return { updated: true, ...pollState };
        }
        if (path === "/support-inbox/shadow/filter-unseen") {
          const hashes = Array.isArray(body.emailIdHashes)
            ? (body.emailIdHashes as string[])
            : [];
          return { unseen: hashes.filter((hash) => !seen.has(hash)) };
        }
        if (path === "/support-inbox/shadow/ingest") {
          const messages = Array.isArray(body.messages) ? body.messages : [];
          for (const message of messages) {
            if (
              message &&
              typeof message === "object" &&
              typeof (message as { emailIdHash?: unknown }).emailIdHash ===
                "string"
            ) {
              seen.add((message as { emailIdHash: string }).emailIdHash);
            }
          }
          return { inserted: messages.length, duplicates: 0 };
        }
        if (path === "/support-inbox/urgent/run") {
          return { skipped: true, reason: "disabled" };
        }
        throw new Error(`unexpected convex path ${path}`);
      }
    );

    const first = await runPoll({ step: inlineStep() });
    expect(first).toMatchObject({
      listed: 125,
      detailsFetched: 0,
      supportMatched: 0,
      capHit: true,
      incompleteScan: true,
      pagesScanned: 5,
    });
    expect(pollState).toEqual({
      newestSeenId: "resend-bulk-000",
      pollCursor: "resend-bulk-124",
    });

    const second = await runPoll({ step: inlineStep() });
    expect(second).toMatchObject({
      detailsFetched: 1,
      supportMatched: 1,
      inserted: 1,
      capHit: false,
      incompleteScan: false,
      pagesScanned: 2,
    });
    expect(seen.has(await sha256HexForSupportInbox("resend-bulk-125"))).toBe(
      true
    );
    expect(pollState).toEqual({
      newestSeenId: "resend-bulk-000",
      pollCursor: null,
    });
    const warn = (reportError as unknown as ReturnType<typeof vi.fn>).mock
      .calls.find(
        (call) => (call[0] as { level?: string }).level === "warn"
      );
    expect(warn?.[0]).toMatchObject({
      source: "inngest:support-inbox-shadow-poll",
      level: "warn",
      context: {
        capHit: true,
        incompleteScan: true,
        pageLimitHit: true,
        detailCapHit: false,
      },
    });
  });

  it("rejects a malformed ensure response before fetching mail", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    const { fetchMock } = mockResendPages([SYNTHETIC_RESEND_MAILS]);
    convexServerCall.mockImplementation(async (path: string) => {
      if (path === "/support-inbox/shadow/ensure") {
        return { created: "not-a-boolean" };
      }
      throw new Error(`unexpected convex path ${path}`);
    });
    await expect(runPoll({ step: inlineStep() })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      convexServerCall.mock.calls.some(
        (call) => call[0] === "/support-inbox/shadow/ingest"
      )
    ).toBe(false);
  });

  it("rejects a malformed filter-unseen response before ingesting or saving cursors", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    mockResendPages([SYNTHETIC_RESEND_MAILS]);
    convexServerCall.mockImplementation(async (path: string) => {
      if (path === "/support-inbox/shadow/ensure") {
        return {
          created: false,
          shadowStartedAt: 1,
          lastReceivedAt: 0,
          lastEmailIdHash: "",
          newestSeenId: null,
          pollCursor: null,
        };
      }
      if (path === "/support-inbox/shadow/filter-unseen") {
        return { unseen: "not-an-array" };
      }
      throw new Error(`unexpected convex path ${path}`);
    });
    await expect(runPoll({ step: inlineStep() })).rejects.toThrow();
    const paths = convexServerCall.mock.calls.map((call) => call[0]);
    expect(paths).not.toContain("/support-inbox/shadow/ingest");
    expect(paths).not.toContain("/support-inbox/shadow/poll-state");
    expect(paths).not.toContain("/support-inbox/urgent/run");
  });

  it("rejects a malformed poll-state response", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    mockResendPages([SYNTHETIC_RESEND_MAILS]);
    convexServerCall.mockImplementation(async (path: string) => {
      if (path === "/support-inbox/shadow/ensure") {
        return {
          created: false,
          shadowStartedAt: 1,
          lastReceivedAt: 0,
          lastEmailIdHash: "",
          newestSeenId: null,
          pollCursor: null,
        };
      }
      if (path === "/support-inbox/shadow/filter-unseen") {
        return { unseen: [] };
      }
      if (path === "/support-inbox/shadow/ingest") {
        return { inserted: 0, duplicates: 0 };
      }
      if (path === "/support-inbox/shadow/poll-state") {
        return { updated: "not-a-boolean" };
      }
      throw new Error(`unexpected convex path ${path}`);
    });
    await expect(runPoll({ step: inlineStep() })).rejects.toThrow();
    const paths = convexServerCall.mock.calls.map((call) => call[0]);
    expect(paths).toContain("/support-inbox/shadow/poll-state");
    expect(paths).not.toContain("/support-inbox/urgent/run");
  });

  it("rejects an invalid Resend response shape without retrying or ingesting", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    configureConvex();
    let fetchCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        fetchCalls += 1;
        return jsonResponse({ data: "not-an-array" });
      })
    );
    await expect(runPoll({ step: inlineStep() })).rejects.toThrow(
      /response schema invalid/
    );
    expect(fetchCalls).toBe(1);
    expect(
      convexServerCall.mock.calls.some(
        (call) => call[0] === "/support-inbox/shadow/ingest"
      )
    ).toBe(false);
  });

  it("fails a mid-pagination error closed without ingesting partial page metadata", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    configureConvex();
    const page1 = Array.from({ length: 25 }, (_, index) => buildMail(index));
    const byId = new Map(page1.map((mail) => [mail.id, mail]));
    let failedPageCalls = 0;
    let detailCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        const detailMatch = url.match(/\/emails\/receiving\/([^?]+)/);
        if (detailMatch) {
          detailCalls += 1;
          const mail = byId.get(decodeURIComponent(detailMatch[1]));
          return jsonResponse(mail ?? {}, mail ? 200 : 404);
        }
        const parsed = new URL(url);
        if (!parsed.searchParams.get("after")) {
          return jsonResponse({
            data: page1.map((mail) => ({
              id: mail.id,
              from: mail.from,
              to: mail.to,
              subject: mail.subject,
              created_at: mail.created_at,
            })),
          });
        }
        failedPageCalls += 1;
        return jsonResponse({ error: "upstream failure" }, 503);
      })
    );
    await expect(runPoll({ step: inlineStep() })).rejects.toThrow(/503/);
    expect(failedPageCalls).toBe(3);
    expect(detailCalls).toBe(25);
    expect(
      convexServerCall.mock.calls.some(
        (call) => call[0] === "/support-inbox/shadow/ingest"
      )
    ).toBe(false);
  });

  it("bounds detail fetches and reports the cap without dropping processed metadata", async () => {
    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    configureConvex();
    const mails = Array.from({ length: 60 }, (_, index) => buildMail(index));
    mockResendPages([
      mails.slice(0, 25),
      mails.slice(25, 50),
      mails.slice(50),
    ]);
    const result = await runPoll({ step: inlineStep() });
    expect(result).toMatchObject({
      detailsFetched: 50,
      supportMatched: 50,
      capHit: true,
      pagesScanned: 3,
    });
    const warn = (reportError as unknown as ReturnType<typeof vi.fn>).mock.calls.find(
      (call) =>
        (call[0] as { level?: string }).level === "warn"
    );
    expect(warn?.[0]).toMatchObject({
      source: "inngest:support-inbox-shadow-poll",
      level: "warn",
      context: { detailsFetched: 50 },
    });
  });
});

describe("support inbox shadow daily digest worker", () => {
  it("is default-off before any network and passes no body/clock override when enabled", async () => {
    delete process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG];
    const { fetchMock } = mockResendPages([[]]);
    const disabled = await runDigest({
      event: {
        name: "inngest/scheduled.timer",
        data: { now: 1, shadowStartedAt: 1 },
      },
      step: inlineStep(),
    });
    expect(disabled).toEqual({ skipped: "disabled" });
    expect(convexServerCall).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(emitInngestCronHeartbeat).not.toHaveBeenCalled();

    process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] = "true";
    configureConvex();
    const result = await runDigest({
      event: {
        name: "support-inbox/shadow.digest",
        data: { now: 1, shadowStartedAt: 1, body: { now: 1 } },
      },
      step: inlineStep(),
    });
    expect(result).toMatchObject({ skipped: false, day: "2026-12-20" });
    const digestCall = convexServerCall.mock.calls.find(
      (call) => call[0] === "/support-inbox/digest/run"
    );
    expect(digestCall).toEqual([
      "/support-inbox/digest/run",
      {},
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
