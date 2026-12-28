import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorToContext, reportError, reportInfo } from "./observability";
import { sanitizeLogContext, sanitizeLogValue } from "./log-redaction";

const SYNTHETIC_EMAIL = "buyer@example.com";
const SYNTHETIC_PURCHASE_ID = `kajabi:purchase.created:off_test:tx_test:${SYNTHETIC_EMAIL}`;

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("AXIOM_TOKEN", "unit-test-axiom-token");
  vi.stubEnv("AXIOM_DATASET", "unit-test-dataset");
  vi.stubEnv("AXIOM_INGEST_URL", "https://axiom.test");
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function emittedEvent(): Record<string, unknown> {
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const body = JSON.parse(String(init.body)) as
    | Record<string, unknown>
    | Array<Record<string, unknown>>;
  return Array.isArray(body) ? body[0] : body;
}

function assertNoSyntheticPii(value: unknown): void {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(SYNTHETIC_EMAIL);
  expect(serialized).not.toContain(SYNTHETIC_PURCHASE_ID);
}

describe("platform observability PII redaction", () => {
  it("drops nested PII keys, scrubs messages/stacks/properties, and keeps safe IDs", async () => {
    const error = Object.assign(
      new Error(`provider rejected ${SYNTHETIC_EMAIL}`),
      {
        studentEmail: SYNTHETIC_EMAIL,
        buyerEmail: SYNTHETIC_EMAIL,
        memberEmail: SYNTHETIC_EMAIL,
        email: SYNTHETIC_EMAIL,
        purchaseId: SYNTHETIC_PURCHASE_ID,
        code: "E_PROVIDER",
        details: {
          nested: [
            { studentEmail: SYNTHETIC_EMAIL, ok: "kept" },
            { purchaseId: SYNTHETIC_PURCHASE_ID, value: 3 },
          ],
        },
      }
    );
    error.stack = `Error: ${SYNTHETIC_EMAIL}\n    at handler`;

    await reportError({
      source: "webhooks/stripe",
      error,
      message: `Failed for ${SYNTHETIC_EMAIL}`,
      context: {
        orderId: "orders_1",
        sessionId: "cs_test_1",
        studentEmail: SYNTHETIC_EMAIL,
        purchaseId: SYNTHETIC_PURCHASE_ID,
        nested: {
          email: SYNTHETIC_EMAIL,
          ok: true,
          items: [{ buyerEmail: SYNTHETIC_EMAIL, count: 2 }],
        },
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const event = emittedEvent();
    assertNoSyntheticPii(event);
    expect(event.message).toBe("Failed for [email]");
    expect(event.context).toMatchObject({
      orderId: "orders_1",
      sessionId: "cs_test_1",
      nested: { ok: true, items: [{ count: 2 }] },
      errorName: "Error",
      errorMessage: "provider rejected [email]",
      errorStack: expect.stringContaining("[email]"),
      code: "E_PROVIDER",
      details: {
        nested: [{ ok: "kept" }, { value: 3 }],
      },
    });
    const context = event.context as Record<string, unknown>;
    expect(context).not.toHaveProperty("studentEmail");
    expect(context).not.toHaveProperty("purchaseId");
    expect(context.errorStack).not.toContain(SYNTHETIC_EMAIL);
  });

  it("redacts reportInfo messages and context arrays at every depth", async () => {
    await reportInfo({
      source: "webhooks/stripe",
      message: `Sent checkout for ${SYNTHETIC_EMAIL}`,
      context: {
        orderId: "orders_1",
        sessionId: "cs_test_1",
        items: [
          { studentEmail: SYNTHETIC_EMAIL, safe: "one" },
          { nested: { purchaseId: SYNTHETIC_PURCHASE_ID, safe: "two" } },
        ],
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const event = emittedEvent();
    assertNoSyntheticPii(event);
    expect(event.message).toBe("Sent checkout for [email]");
    expect(event.context).toMatchObject({
      orderId: "orders_1",
      sessionId: "cs_test_1",
      items: [{ safe: "one" }, { nested: { safe: "two" } }],
    });
  });

  it("redacts errorToContext and sanitizeLogValue directly without hashing", () => {
    const error = Object.assign(new Error(`bad ${SYNTHETIC_EMAIL}`), {
      studentEmail: SYNTHETIC_EMAIL,
      purchaseId: SYNTHETIC_PURCHASE_ID,
      code: "E_TEST",
    });
    error.stack = `Error: ${SYNTHETIC_EMAIL}\n at test`;
    const context = errorToContext(error);
    assertNoSyntheticPii(context);
    expect(context).toMatchObject({
      errorMessage: "bad [email]",
      code: "E_TEST",
    });
    expect(context).not.toHaveProperty("studentEmail");
    expect(context).not.toHaveProperty("purchaseId");

    const sanitized = sanitizeLogValue({
      email: SYNTHETIC_EMAIL,
      nested: [{ purchaseId: SYNTHETIC_PURCHASE_ID, value: "ok" }],
    });
    assertNoSyntheticPii(sanitized);
    expect(sanitized).toEqual({ nested: [{ value: "ok" }] });
    expect(sanitizeLogContext({ orderId: "orders_1" })).toEqual({
      orderId: "orders_1",
    });
    const safeOps = sanitizeLogContext({
      emailSent: true,
      emailDomain: "example.com",
      emailAddress: SYNTHETIC_EMAIL,
    });
    expect(safeOps).toEqual({
      emailSent: true,
      emailDomain: "example.com",
      emailAddress: "[email]",
    });
  });
});
