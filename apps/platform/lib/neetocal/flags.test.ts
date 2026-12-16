import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetNeetoCalFlagCacheForTests,
  defaultNeetoCalFlagValue,
  isNeetoCalPhaseEnabled,
  isNeetoCalSyncEnabled,
  isNeetoCalWebhookEnabled,
} from "./flags";

describe("NeetoCal phase gates", () => {
  beforeEach(() => {
    __resetNeetoCalFlagCacheForTests();
    vi.stubEnv("NEETOCAL_ENABLED", "false");
    vi.stubEnv("NEETOCAL_WEBHOOK_ENABLED", "false");
    vi.stubEnv("NEETOCAL_SYNC_ENABLED", "false");
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "");
    vi.stubEnv("NEXT_PUBLIC_URL", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetNeetoCalFlagCacheForTests();
  });

  it("is off when the master kill switch is off", async () => {
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "on");
    expect(await isNeetoCalPhaseEnabled("scaffold")).toBe(false);
  });

  it("is on in staging when the switch is on and PostHog has no value", async () => {
    vi.stubEnv("NEETOCAL_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_URL", "https://staging.mentorships.example.com");
    expect(defaultNeetoCalFlagValue()).toBe(true);
    expect(await isNeetoCalPhaseEnabled("scaffold")).toBe(true);
  });

  it("is off in production when PostHog has no value", async () => {
    vi.stubEnv("NEETOCAL_ENABLED", "true");
    vi.stubEnv("NEXT_PUBLIC_URL", "https://dev.mentorships.example.com");
    expect(defaultNeetoCalFlagValue()).toBe(false);
    expect(await isNeetoCalPhaseEnabled("scaffold")).toBe(false);
  });

  it("honours an explicit flags default override", () => {
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "on");
    expect(defaultNeetoCalFlagValue()).toBe(true);
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "off");
    expect(defaultNeetoCalFlagValue()).toBe(false);
  });

  it("requires the separate webhook kill switch for inbound deliveries", async () => {
    vi.stubEnv("NEETOCAL_ENABLED", "true");
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "on");
    expect(await isNeetoCalWebhookEnabled()).toBe(false);

    vi.stubEnv("NEETOCAL_WEBHOOK_ENABLED", "true");
    __resetNeetoCalFlagCacheForTests();
    expect(await isNeetoCalWebhookEnabled()).toBe(true);
  });

  it("requires the separate outbound sync kill switch", async () => {
    vi.stubEnv("NEETOCAL_ENABLED", "true");
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "on");
    expect(await isNeetoCalSyncEnabled()).toBe(false);

    vi.stubEnv("NEETOCAL_SYNC_ENABLED", "true");
    __resetNeetoCalFlagCacheForTests();
    expect(await isNeetoCalSyncEnabled()).toBe(true);
  });
});
