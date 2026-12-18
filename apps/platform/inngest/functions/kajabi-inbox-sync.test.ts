import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../client", () => ({
  // Expose the handler so the test can drive it with a fake step runner.
  inngest: {
    createFunction: (
      _options: unknown,
      handler: (args: {
        step: { run: (name: string, fn: () => unknown) => unknown };
      }) => unknown
    ) => handler,
  },
}));

vi.mock("@/lib/observability", () => ({
  reportError: vi.fn().mockResolvedValue(undefined),
}));

const { sendOpsAlert } = vi.hoisted(() => ({ sendOpsAlert: vi.fn() }));
vi.mock("@/lib/ops-alerts", () => ({ sendOpsAlert }));

const { convexServerCall, FakeConvexServerCallError } = vi.hoisted(() => {
  class FakeConvexServerCallError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = "ConvexServerCallError";
      this.status = status;
    }
  }
  return {
    convexServerCall: vi.fn(),
    FakeConvexServerCallError,
  };
});

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall,
  ConvexServerCallError: FakeConvexServerCallError,
}));

import { kajabiInboxSync } from "./kajabi-inbox-sync";

type TestStep = {
  run: (name: string, fn: () => unknown) => unknown;
};

type KajabiInboxSyncResult = {
  listed: number;
  candidates: number;
  inserted: number;
  skipped: number;
};

type KajabiInboxSyncHandler = (args: {
  event?: { name?: string };
  step: TestStep;
}) => Promise<KajabiInboxSyncResult>;

// vi.mock("../client") replaces Inngest's createFunction with the raw handler,
// so this is callable in tests even though TypeScript sees an InngestFunction.
const runKajabiInboxSync = kajabiInboxSync as unknown as KajabiInboxSyncHandler;

const SUBJECT =
  "Congratulations! New purchase for 'Neil Gray - (1-on-1) Mentorship '";

/**
 * Inngest memoises `step.run`; running the callback inline is enough to
 * exercise the handler's control flow.
 */
function inlineStep(): TestStep {
  return {
    run: (_name: string, fn: () => unknown): unknown => fn(),
  };
}

function recordingStep(): { names: string[]; step: TestStep } {
  const names: string[] = [];
  return {
    names,
    step: {
      run: (name: string, fn: () => unknown): unknown => {
        names.push(name);
        return fn();
      },
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type Mail = { id: string; text?: string | null; html?: string | null };

/** Stub Resend's list + detail endpoints with the given received mail. */
function mockInbox(mails: Mail[]): void {
  const list = mails.map((mail) => ({
    id: mail.id,
    subject: SUBJECT,
    from: "forwarder@example.com",
  }));
  const byId = new Map(
    mails.map((mail) => [
      mail.id,
      {
        id: mail.id,
        subject: SUBJECT,
        from: "forwarder@example.com",
        text: mail.text ?? null,
        html: mail.html ?? null,
      },
    ])
  );

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const detailMatch = url.match(/\/emails\/receiving\/([^?]+)/);
      if (detailMatch) {
        return jsonResponse(byId.get(detailMatch[1]) ?? {});
      }
      return jsonResponse({ data: list });
    })
  );
}

const REAL_BODY =
  "Name: Real Student\nEmail: real@example.com\nPurchase ID: 123456789";

describe("kajabiInboxSync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    convexServerCall.mockReset();
    process.env.RESEND_API_KEY = "test-key";
    process.env.KAJABI_INBOX_RECEIVING_ADDRESS = "support@huckleberry.art";
  });

  it("skips a subject-only message instead of sending an empty rawText", async () => {
    mockInbox([
      { id: "email-bodyless", text: "   ", html: null },
      { id: "email-real", text: REAL_BODY },
    ]);
    convexServerCall.mockResolvedValue({ success: true, inserted: true });

    const result = await runKajabiInboxSync({ step: inlineStep() });

    expect(result.candidates).toBe(2);
    expect(result.inserted).toBe(1);
    expect(result.skipped).toBe(1);

    const upserts = convexServerCall.mock.calls.filter(
      (call) => call[0] === "/kajabi-purchase-inbox/upsert"
    );
    expect(upserts).toHaveLength(1);
    const payload = upserts[0][1] as { resendEmailId: string; rawText: string };
    expect(payload.resendEmailId).toBe("email-real");
    expect(payload.rawText.trim().length).toBeGreaterThan(0);
  });

  it("falls back to the send key when the receiving key is blank", async () => {
    process.env.RESEND_RECEIVING_API_KEY = "";
    process.env.RESEND_API_KEY = "send-key";
    const auth: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        auth.push(String((init?.headers as Record<string, string>)?.Authorization));
        return jsonResponse({ data: [] });
      })
    );

    try {
      await runKajabiInboxSync({ step: inlineStep() });
    } finally {
      delete process.env.RESEND_RECEIVING_API_KEY;
    }

    expect(auth.length).toBeGreaterThan(0);
    expect(auth.every((value) => value === "Bearer send-key")).toBe(true);
  });

  it("alerts once when the Resend key cannot read received email", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          {
            statusCode: 401,
            message: "This API key is restricted to only send emails",
            name: "restricted_api_key",
          },
          401
        )
      )
    );

    await expect(
      runKajabiInboxSync({ step: inlineStep() })
    ).rejects.toThrow(/401/);
    expect(sendOpsAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "email.kajabi_inbox.auth",
        dedupeKey: "email.kajabi_inbox.auth",
      })
    );
  });

  it("keeps processing after a message the endpoint permanently rejects", async () => {
    mockInbox([
      { id: "email-rejected", text: REAL_BODY },
      { id: "email-accepted", text: REAL_BODY },
    ]);
    convexServerCall
      .mockRejectedValueOnce(
        new FakeConvexServerCallError("Convex HTTP 400: rawText is required", 400)
      )
      .mockResolvedValueOnce({ success: true, inserted: true });

    const result = await runKajabiInboxSync({ step: inlineStep() });

    // The 400 is a skipped message, not a fatal batch failure.
    expect(result.inserted).toBe(1);
    expect(result.skipped).toBe(1);
  });

  it("rethrows a 5xx so Inngest retries the step", async () => {
    mockInbox([{ id: "email-outage", text: REAL_BODY }]);
    convexServerCall.mockRejectedValue(
      new FakeConvexServerCallError("Convex HTTP 503", 503)
    );

    await expect(
      runKajabiInboxSync({ step: inlineStep() })
    ).rejects.toThrow(/503/);
  });

  it("folds candidate processing into one step per page across the whole mailbox", async () => {
    const page1 = Array.from(
      { length: 100 },
      (_, index): { id: string; subject: string; from: string } => ({
        id: `p1-${index}`,
        subject: index < 2 ? SUBJECT : "Support inbox message",
        from: "forwarder@example.com",
      })
    );
    const page2: Array<{ id: string; subject: string; from: string }> = [
      { id: "p2-purchase", subject: SUBJECT, from: "forwarder@example.com" },
      { id: "p2-other", subject: "Support inbox message", from: "forwarder@example.com" },
    ];
    const detailIds: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request): Promise<Response> => {
        const url = String(input);
        const detailMatch = url.match(/\/emails\/receiving\/([^?]+)/);
        if (detailMatch) {
          detailIds.push(detailMatch[1]);
          return jsonResponse({
            id: detailMatch[1],
            subject: SUBJECT,
            from: "forwarder@example.com",
            text: REAL_BODY,
          });
        }
        const after = new URL(url).searchParams.get("after");
        return jsonResponse({ data: after ? page2 : page1 });
      })
    );
    convexServerCall.mockResolvedValue({ success: true, inserted: true });
    const { step, names } = recordingStep();

    const result = await runKajabiInboxSync({ step });

    expect(result).toEqual({
      listed: 102,
      candidates: 3,
      inserted: 3,
      skipped: 0,
    });
    expect(names).toEqual(["sync-received-emails-0", "sync-received-emails-1"]);
    expect(detailIds).toEqual(["p1-0", "p1-1", "p2-purchase"]);
    const upserts = convexServerCall.mock.calls.filter(
      (call) => call[0] === "/kajabi-purchase-inbox/upsert"
    );
    expect(
      upserts.map((call): string => (call[1] as { resendEmailId: string }).resendEmailId)
    ).toEqual([
      "p1-0",
      "p1-1",
      "p2-purchase",
    ]);
  });

  it("keeps the whole-mailbox scan bounded and reports the page cap", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request): Promise<Response> => {
        const url = String(input);
        const pageMatch = url.match(/[?&]after=page-(\d+)-99/);
        const page = pageMatch ? Number(pageMatch[1]) + 1 : 0;
        return jsonResponse({
          data: Array.from(
            { length: 100 },
            (_, index): { id: string; subject: string; from: string } => ({
              id: `page-${page}-${index}`,
              subject: "Support inbox message",
              from: "forwarder@example.com",
            })
          ),
        });
      })
    );
    const { reportError } = await import("@/lib/observability");
    const { step, names } = recordingStep();

    const result = await runKajabiInboxSync({ step });

    expect(result).toMatchObject({ listed: 4000, candidates: 0 });
    expect(names).toHaveLength(40);
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "inngest:kajabi-inbox-sync",
        level: "warn",
        context: expect.objectContaining({ pages: 40, messages: 4000 }),
      })
    );
  });
});
