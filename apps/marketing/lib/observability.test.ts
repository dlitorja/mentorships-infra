import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportError, reportInfo } from "./observability";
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

describe("marketing observability PII redaction", () => {
  it("drops nested PII keys and scrubs messages, stacks, and error properties", async () => {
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
      source: "webhooks/kajabi",
      error,
      message: `Replay failed for ${SYNTHETIC_EMAIL}`,
      context: {
        offerId: "off_test",
        instructorSlug: "instructor_test",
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
    expect(event.message).toBe("Replay failed for [email]");
    expect(event.context).toMatchObject({
      offerId: "off_test",
      instructorSlug: "instructor_test",
      nested: { ok: true, items: [{ count: 2 }] },
      errorName: "Error",
      errorMessage: "provider rejected [email]",
      errorStack: expect.stringContaining("[email]"),
      code: "E_PROVIDER",
      details: { nested: [{ ok: "kept" }, { value: 3 }] },
    });
    const context = event.context as Record<string, unknown>;
    expect(context).not.toHaveProperty("studentEmail");
    expect(context).not.toHaveProperty("purchaseId");
  });

  it("redacts reportInfo messages and nested array context", async () => {
    await reportInfo({
      source: "webhooks/kajabi",
      message: `Inventory applied for ${SYNTHETIC_EMAIL}`,
      context: {
        offerId: "off_test",
        instructorSlug: "instructor_test",
        items: [
          { memberEmail: SYNTHETIC_EMAIL, safe: "one" },
          { nested: { purchaseId: SYNTHETIC_PURCHASE_ID, safe: "two" } },
        ],
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const event = emittedEvent();
    assertNoSyntheticPii(event);
    expect(event.message).toBe("Inventory applied for [email]");
    expect(event.context).toMatchObject({
      offerId: "off_test",
      instructorSlug: "instructor_test",
      items: [{ safe: "one" }, { nested: { safe: "two" } }],
    });
  });

  it("sanitizes helper values directly and keeps safe allowlisted IDs", () => {
    const sanitized = sanitizeLogValue({
      email: SYNTHETIC_EMAIL,
      purchaseId: SYNTHETIC_PURCHASE_ID,
      nested: [{ studentEmail: SYNTHETIC_EMAIL, value: "ok" }],
    });
    assertNoSyntheticPii(sanitized);
    expect(sanitized).toEqual({ nested: [{ value: "ok" }] });
    expect(sanitizeLogContext({ offerId: "off_test", orderId: "orders_1" })).toEqual({
      offerId: "off_test",
      orderId: "orders_1",
    });
  });
});
