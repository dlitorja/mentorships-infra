import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../lib/env";

const mocks = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  send: vi.fn(),
}));

vi.mock("../../lib/stripe", () => ({
  createStripeWebhookVerifier: () => ({
    webhooks: { constructEvent: mocks.constructEvent },
  }),
}));

vi.mock("../../lib/inngest", () => ({
  createInngestClient: () => ({ send: mocks.send }),
}));

import { handleStripeWebhook } from "./stripe";

const SYNTHETIC_EMAIL = "buyer@example.com";
const TEST_ENV = { STRIPE_WEBHOOK_SECRET: "whsec_test" } as Env;

function stripeRequest(): Request {
  return new Request("https://worker.test/webhooks/stripe", {
    method: "POST",
    body: "{}",
    headers: { "stripe-signature": "sig_test" },
  });
}

type StripeWebhookEventFixture = {
  id: string;
  type: string;
  livemode: boolean;
  data: { object: Record<string, unknown> };
  [key: string]: unknown;
};

function checkoutEvent(
  overrides: Partial<StripeWebhookEventFixture> = {}
): StripeWebhookEventFixture {
  return {
    id: "evt_checkout_1",
    type: "checkout.session.completed",
    livemode: true,
    data: {
      object: {
        id: "cs_test_1",
        metadata: {
          order_id: "orders_1",
          user_id: "user_1",
          pack_id: "products_1",
        },
        customer_details: { email: SYNTHETIC_EMAIL },
      },
    },
    ...overrides,
  };
}

let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.send.mockResolvedValue(undefined);
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function capturedLines(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call) => call.join(" ")).join("\n");
}

describe("handleStripeWebhook log redaction", () => {
  it("omits studentEmail from checkout logs while preserving the Inngest payload", async () => {
    mocks.constructEvent.mockReturnValue(checkoutEvent());

    const response = await handleStripeWebhook(stripeRequest(), TEST_ENV);

    expect(response.status).toBe(200);
    expect(mocks.send).toHaveBeenCalledWith({
      name: "stripe/checkout.session.completed",
      data: {
        sessionId: "cs_test_1",
        orderId: "orders_1",
        userId: "user_1",
        packId: "products_1",
        studentEmail: SYNTHETIC_EMAIL,
      },
    });
    const logged = capturedLines(logSpy);
    expect(logged).not.toContain(SYNTHETIC_EMAIL);
    expect(logged).toContain("orders_1");
    expect(logged).toContain("cs_test_1");
    const event = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      context: Record<string, unknown>;
    };
    expect(event.context).not.toHaveProperty("studentEmail");
  });

  it("scrubs synthetic email from signature error logs", async () => {
    mocks.constructEvent.mockImplementation(() => {
      throw new Error(`invalid signature for ${SYNTHETIC_EMAIL}`);
    });

    const response = await handleStripeWebhook(stripeRequest(), TEST_ENV);

    expect(response.status).toBe(400);
    expect(mocks.send).not.toHaveBeenCalled();
    const logged = capturedLines(errorSpy);
    expect(logged).not.toContain(SYNTHETIC_EMAIL);
    expect(logged).toContain("[email]");
  });

  it("does not log studentEmail on missing-metadata error paths", async () => {
    const event = checkoutEvent();
    (event.data.object as { metadata: Record<string, string> }).metadata = {};
    mocks.constructEvent.mockReturnValue(event);

    const response = await handleStripeWebhook(stripeRequest(), TEST_ENV);

    expect(response.status).toBe(400);
    expect(mocks.send).not.toHaveBeenCalled();
    const logged = capturedLines(errorSpy);
    expect(logged).not.toContain(SYNTHETIC_EMAIL);
  });
});
