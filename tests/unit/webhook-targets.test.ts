import { describe, expect, it } from "vitest";
import {
  buildTargetConfig,
  evaluateEndpoints,
  normalizeBaseUrl,
  parseTarget,
} from "../../scripts/verify-webhook-targets";

const stagingEnv = {
  NEXT_PUBLIC_URL: "https://staging.mentorships.huckleberry.art",
  STRIPE_SECRET_KEY: "sk_test_example",
  PAYPAL_MODE: "sandbox",
  PAYPAL_CLIENT_ID: "paypal-client-id",
  PAYPAL_CLIENT_SECRET: "paypal-client-secret",
  PAYPAL_WEBHOOK_ID: "WH-LEGACY",
};

describe("parseTarget", () => {
  it("accepts staging and production", () => {
    expect(parseTarget(["--env", "staging"])).toBe("staging");
    expect(parseTarget(["--env", "production"])).toBe("production");
  });

  it("rejects a missing or unknown target", () => {
    expect(() => parseTarget([])).toThrow(/Usage:/);
    expect(() => parseTarget(["--env", "preview"])).toThrow(/Usage:/);
  });
});

describe("normalizeBaseUrl", () => {
  it("requires an absolute https origin", () => {
    expect(() => normalizeBaseUrl(undefined)).toThrow(/required/);
    expect(() => normalizeBaseUrl("http://staging.example.com")).toThrow(
      /https/
    );
    expect(() =>
      normalizeBaseUrl("https://staging.example.com/path")
    ).toThrow(/origin/);
  });
});

describe("buildTargetConfig", () => {
  it("builds the expected staging URLs and forbidden hosts", () => {
    const config = buildTargetConfig("staging", stagingEnv);
    expect(config.expectedStripeUrl).toBe(
      "https://staging.mentorships.huckleberry.art/api/webhooks/stripe"
    );
    expect(config.expectedPayPalUrl).toBe(
      "https://staging.mentorships.huckleberry.art/api/webhooks/paypal"
    );
    expect(config.forbiddenHosts).toEqual([
      "mentorships.huckleberry.art",
      "dev.mentorships.huckleberry.art",
    ]);
  });

  it("mirrors the app's mode-specific PayPal webhook id precedence", () => {
    const config = buildTargetConfig("staging", {
      ...stagingEnv,
      PAYPAL_WEBHOOK_ID_SANDBOX: "WH-SANDBOX",
    });
    expect(config.paypalWebhookId).toBe("WH-SANDBOX");

    const production = buildTargetConfig("production", {
      ...stagingEnv,
      NEXT_PUBLIC_URL: "https://dev.mentorships.huckleberry.art",
      STRIPE_SECRET_KEY: "sk_live_example",
      PAYPAL_MODE: "live",
      PAYPAL_WEBHOOK_ID_LIVE: "WH-LIVE",
    });
    expect(production.paypalWebhookId).toBe("WH-LIVE");
  });

  it("fails closed when the URL is the other environment", () => {
    expect(() =>
      buildTargetConfig("staging", {
        ...stagingEnv,
        NEXT_PUBLIC_URL: "https://mentorships.huckleberry.art",
      })
    ).toThrow(/does not match --env staging/);
  });

  it("fails closed on a live Stripe key when checking staging", () => {
    expect(() =>
      buildTargetConfig("staging", {
        ...stagingEnv,
        STRIPE_SECRET_KEY: "sk_live_example",
      })
    ).toThrow(/non-test Stripe key/);
  });

  it("fails closed on live PayPal mode when checking staging", () => {
    expect(() =>
      buildTargetConfig("staging", {
        ...stagingEnv,
        PAYPAL_MODE: "live",
      })
    ).toThrow(/PAYPAL_MODE=live/);
  });

  it("requires a mode-specific or legacy PayPal webhook id", () => {
    const {
      PAYPAL_WEBHOOK_ID: _legacy,
      PAYPAL_WEBHOOK_ID_SANDBOX: _sandbox,
      ...withoutWebhookId
    } = {
      ...stagingEnv,
      PAYPAL_WEBHOOK_ID_SANDBOX: undefined,
    };
    expect(() => buildTargetConfig("staging", withoutWebhookId)).toThrow(
      /PAYPAL_WEBHOOK_ID_SANDBOX.*required/
    );
  });
});

describe("evaluateEndpoints", () => {
  const expected = "https://staging.example.com/api/webhooks/stripe";
  const forbiddenHosts = ["example.com"];

  it("passes when an enabled endpoint matches", () => {
    const result = evaluateEndpoints(
      [{ url: expected, status: "enabled" }],
      expected,
      forbiddenHosts
    );
    expect(result.ok).toBe(true);
    expect(result.matchCount).toBe(1);
  });

  it("ignores disabled endpoints", () => {
    const result = evaluateEndpoints(
      [{ url: expected, status: "disabled" }],
      expected,
      forbiddenHosts
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no enabled endpoint/);
  });

  it("fails when an enabled endpoint points at the other environment", () => {
    const result = evaluateEndpoints(
      [
        { url: expected, status: "enabled" },
        {
          url: "https://example.com/api/webhooks/stripe",
          status: "enabled",
        },
      ],
      expected,
      forbiddenHosts
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/other environment/);
  });

  it("matches forbidden targets by host, not full URL", () => {
    const result = evaluateEndpoints(
      [
        { url: expected, status: "enabled" },
        {
          url: "https://example.com/api/webhooks/stripe?source=stripe",
          status: "enabled",
        },
      ],
      expected,
      forbiddenHosts
    );
    expect(result.ok).toBe(false);
    expect(result.forbiddenUrls).toEqual([
      "https://example.com/api/webhooks/stripe?source=stripe",
    ]);
  });

  it("pins the match to the configured PayPal webhook id", () => {
    const result = evaluateEndpoints(
      [
        { id: "WH-OTHER", url: expected },
        { id: "WH-CONFIGURED", url: "https://elsewhere.example.com/hook" },
      ],
      expected,
      forbiddenHosts,
      { requiredId: "WH-CONFIGURED" }
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/configured webhook WH-CONFIGURED points at/);
  });

  it("passes when the configured id is the matching endpoint", () => {
    const result = evaluateEndpoints(
      [{ id: "WH-CONFIGURED", url: expected }],
      expected,
      forbiddenHosts,
      { requiredId: "WH-CONFIGURED" }
    );
    expect(result.ok).toBe(true);
  });

  it("fails when no endpoint matches", () => {
    const result = evaluateEndpoints(
      [{ url: "https://elsewhere.example.com/hook", status: "enabled" }],
      expected,
      forbiddenHosts
    );
    expect(result.ok).toBe(false);
    expect(result.foundUrls).toEqual([
      "https://elsewhere.example.com/hook",
    ]);
  });
});
