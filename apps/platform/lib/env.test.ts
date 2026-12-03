import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasValidTestWebhookBypassKey,
  isNonProductionDeployment,
  isTestWebhookBypassEnabled,
} from "./env";

describe("deployment environment helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("treats production as production even with the bypass flag and key", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("TEST_WEBHOOK_BYPASS", "true");
    vi.stubEnv("TEST_WEBHOOK_BYPASS_KEY", "secret");

    expect(isNonProductionDeployment()).toBe(false);
    expect(isTestWebhookBypassEnabled()).toBe(false);
    expect(hasValidTestWebhookBypassKey("secret")).toBe(false);
  });

  it("blocks a Vercel preview because NODE_ENV is production there", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("TEST_WEBHOOK_BYPASS", "true");
    vi.stubEnv("TEST_WEBHOOK_BYPASS_KEY", "secret");

    expect(isNonProductionDeployment()).toBe(false);
    expect(hasValidTestWebhookBypassKey("secret")).toBe(false);
  });

  it("allows the bypass locally with the flag and the shared key", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("TEST_WEBHOOK_BYPASS", "true");
    vi.stubEnv("TEST_WEBHOOK_BYPASS_KEY", "secret");

    expect(isNonProductionDeployment()).toBe(true);
    expect(isTestWebhookBypassEnabled()).toBe(true);
    expect(hasValidTestWebhookBypassKey("secret")).toBe(true);
    expect(hasValidTestWebhookBypassKey("wrong")).toBe(false);
    expect(hasValidTestWebhookBypassKey(null)).toBe(false);
  });

  it("requires the flag, not just the key", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("TEST_WEBHOOK_BYPASS", "false");
    vi.stubEnv("TEST_WEBHOOK_BYPASS_KEY", "secret");

    expect(isTestWebhookBypassEnabled()).toBe(false);
    expect(hasValidTestWebhookBypassKey("secret")).toBe(false);
  });

  it("refuses a bypass when no key is configured", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("TEST_WEBHOOK_BYPASS", "true");
    vi.stubEnv("TEST_WEBHOOK_BYPASS_KEY", "");

    expect(hasValidTestWebhookBypassKey("")).toBe(false);
    expect(hasValidTestWebhookBypassKey("anything")).toBe(false);
  });
});
