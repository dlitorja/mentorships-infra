import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getNeetoCalConfig,
  getNeetoCalTemplateCutoffConfig,
  isNeetoCalSyncEnvEnabled,
} from "./config";

describe("NeetoCal config template id", () => {
  beforeEach(() => {
    vi.stubEnv("NEETOCAL_SUBDOMAIN", "example");
    vi.stubEnv("NEETOCAL_API_KEY", "test_key");
    vi.stubEnv("NEETOCAL_WEBHOOK_SECRET", "whsec_test");
    vi.stubEnv("NEETOCAL_TEMPLATE_ID", "");
    vi.stubEnv("NEETOCAL_TEMPLATE", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prefers the canonical NEETOCAL_TEMPLATE_ID name", () => {
    vi.stubEnv("NEETOCAL_TEMPLATE_ID", "template_canonical");
    vi.stubEnv("NEETOCAL_TEMPLATE", "template_alias");
    expect(getNeetoCalConfig().templateId).toBe("template_canonical");
  });

  it("falls back to the staging NEETOCAL_TEMPLATE alias", () => {
    vi.stubEnv("NEETOCAL_TEMPLATE", "template_alias");
    expect(getNeetoCalConfig().templateId).toBe("template_alias");
  });

  it("returns null when neither name is set", () => {
    expect(getNeetoCalConfig().templateId).toBeNull();
    expect(getNeetoCalTemplateCutoffConfig()).toBeNull();
  });

  it("maps the configured template id to 12h template cutoff fields", () => {
    vi.stubEnv("NEETOCAL_TEMPLATE", "template_alias");
    expect(getNeetoCalTemplateCutoffConfig()).toEqual({
      template_id: "template_alias",
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
    });
  });

  it("keeps the P1 outbound sync kill switch off unless explicitly true", () => {
    vi.stubEnv("NEETOCAL_SYNC_ENABLED", "");
    expect(isNeetoCalSyncEnvEnabled()).toBe(false);
    vi.stubEnv("NEETOCAL_SYNC_ENABLED", "false");
    expect(isNeetoCalSyncEnvEnabled()).toBe(false);
    vi.stubEnv("NEETOCAL_SYNC_ENABLED", "true");
    expect(isNeetoCalSyncEnvEnabled()).toBe(true);
  });
});
