import { describe, expect, it } from "vitest";
import type { Env } from "./env";
import {
  getPayPalCredentials,
  getPayPalMode,
  getPayPalWebhookId,
} from "./paypal";

const liveOnlyEnv = {
  PAYPAL_MODE: "live",
  PAYPAL_CLIENT_ID: "live-client-id",
  PAYPAL_CLIENT_SECRET: "live-client-secret",
  PAYPAL_WEBHOOK_ID: "live-legacy-webhook",
} as Env;

const sandboxDeploymentEnv = {
  PAYPAL_MODE: "sandbox",
  PAYPAL_CLIENT_ID: "sandbox-client-id",
  PAYPAL_CLIENT_SECRET: "sandbox-client-secret",
  PAYPAL_WEBHOOK_ID: "sandbox-legacy-webhook",
} as Env;

describe("getPayPalMode", () => {
  it("defaults to sandbox", () => {
    expect(getPayPalMode({} as Env)).toBe("sandbox");
  });

  it("rejects an unknown mode", () => {
    expect(() => getPayPalMode({ PAYPAL_MODE: "test" } as Env)).toThrow(
      /Invalid PAYPAL_MODE/
    );
  });
});

describe("getPayPalWebhookId", () => {
  it("selects the live id for the live route", () => {
    expect(
      getPayPalWebhookId(
        { ...liveOnlyEnv, PAYPAL_WEBHOOK_ID_LIVE: "live-webhook" } as Env,
        "live"
      )
    ).toBe("live-webhook");
  });

  it("never falls back to a live deployment's legacy id for sandbox", () => {
    expect(() => getPayPalWebhookId(liveOnlyEnv, "sandbox")).toThrow(
      /PAYPAL_WEBHOOK_ID_SANDBOX/
    );
  });

  it("uses the legacy id when the deployment itself is sandbox", () => {
    expect(getPayPalWebhookId(sandboxDeploymentEnv, "sandbox")).toBe(
      "sandbox-legacy-webhook"
    );
  });
});

describe("getPayPalCredentials", () => {
  it("requires explicit sandbox credentials on a live deployment", () => {
    expect(() => getPayPalCredentials(liveOnlyEnv, "sandbox")).toThrow(
      /PAYPAL_CLIENT_ID_SANDBOX/
    );
  });

  it("uses the legacy pair when the deployment itself is sandbox", () => {
    expect(getPayPalCredentials(sandboxDeploymentEnv, "sandbox")).toEqual({
      clientId: "sandbox-client-id",
      clientSecret: "sandbox-client-secret",
    });
  });
});
