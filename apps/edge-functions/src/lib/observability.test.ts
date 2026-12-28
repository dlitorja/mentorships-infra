import { afterEach, describe, expect, it, vi } from "vitest";
import { logError, logInfo } from "./observability";
import { sanitizeLogValue } from "./log-redaction";

const SYNTHETIC_EMAIL = "buyer@example.com";
const SYNTHETIC_PURCHASE_ID = `kajabi:purchase.created:off_test:tx_test:${SYNTHETIC_EMAIL}`;

afterEach(() => {
  vi.restoreAllMocks();
});

function capturedJson(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  const raw = spy.mock.calls[0]?.[0];
  expect(typeof raw).toBe("string");
  return JSON.parse(String(raw)) as Record<string, unknown>;
}

describe("edge observability PII redaction", () => {
  it("redacts nested PII keys and array entries in logInfo", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    logInfo("webhooks/stripe", `Completed for ${SYNTHETIC_EMAIL}`, {
      orderId: "orders_1",
      sessionId: "cs_test_1",
      studentEmail: SYNTHETIC_EMAIL,
      purchaseId: SYNTHETIC_PURCHASE_ID,
      nested: {
        email: SYNTHETIC_EMAIL,
        ok: true,
        items: [{ buyerEmail: SYNTHETIC_EMAIL, value: "kept" }],
      },
    });
    const event = capturedJson(logSpy);
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(SYNTHETIC_EMAIL);
    expect(serialized).not.toContain(SYNTHETIC_PURCHASE_ID);
    expect(event.message).toBe("Completed for [email]");
    expect(event.context).toMatchObject({
      orderId: "orders_1",
      sessionId: "cs_test_1",
      nested: { ok: true, items: [{ value: "kept" }] },
    });
  });

  it("scrubs error messages and contexts in logError", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logError(
      "webhooks/stripe",
      new Error(`signature failed for ${SYNTHETIC_EMAIL}`),
      `error for ${SYNTHETIC_EMAIL}`,
      {
        eventId: "evt_1",
        memberEmail: SYNTHETIC_EMAIL,
        nested: { purchaseId: SYNTHETIC_PURCHASE_ID, code: "E_TEST" },
      }
    );
    const event = capturedJson(errorSpy);
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(SYNTHETIC_EMAIL);
    expect(serialized).not.toContain(SYNTHETIC_PURCHASE_ID);
    expect(event.message).toBe("error for [email]");
    expect(event.error).toBe("signature failed for [email]");
    expect(event.context).toMatchObject({
      eventId: "evt_1",
      nested: { code: "E_TEST" },
    });
  });

  it("redacts Error stack/properties and nested helpers directly", () => {
    const error = Object.assign(new Error(`bad ${SYNTHETIC_EMAIL}`), {
      studentEmail: SYNTHETIC_EMAIL,
      purchaseId: SYNTHETIC_PURCHASE_ID,
      code: "E_HELPER",
    });
    error.stack = `Error: ${SYNTHETIC_EMAIL}\n    at handler`;
    const sanitized = sanitizeLogValue({ error, nested: [{ email: SYNTHETIC_EMAIL, ok: 1 }] });
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain(SYNTHETIC_EMAIL);
    expect(serialized).not.toContain(SYNTHETIC_PURCHASE_ID);
    expect(sanitized).toMatchObject({
      error: { name: "Error", message: "bad [email]", code: "E_HELPER" },
      nested: [{ ok: 1 }],
    });
  });
});
