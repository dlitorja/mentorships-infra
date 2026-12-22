import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetNeetoCalFlagCacheForTests,
} from "./flags";
import {
  NeetoCalProvisioningInputError,
  buildInstructorProvisioningPlan,
  buildMeetingFromTemplatePayload,
  buildTeamMemberInvitePayload,
  buildTemplateCutoffConfiguration,
  executeInstructorProvisioningScaffold,
} from "./provisioning";

describe("P1 provisioning scaffold", () => {
  beforeEach(() => {
    __resetNeetoCalFlagCacheForTests();
    vi.stubEnv("NEETOCAL_ENABLED", "false");
    vi.stubEnv("NEETOCAL_SYNC_ENABLED", "false");
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "");
    vi.stubEnv("NEXT_PUBLIC_URL", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "");
    vi.stubEnv("NEETOCAL_TEMPLATE_ID", "");
    vi.stubEnv("NEETOCAL_TEMPLATE", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetNeetoCalFlagCacheForTests();
  });

  it("requires an explicit instructor email instead of inventing one", () => {
    expect(() => buildTeamMemberInvitePayload("")).toThrow(
      NeetoCalProvisioningInputError
    );
    expect(() =>
      buildMeetingFromTemplatePayload({ hostEmail: "", templateId: "tpl_1" })
    ).toThrow(/explicit instructor email/i);
    expect(() =>
      buildInstructorProvisioningPlan({ instructorEmail: null, templateId: "tpl_1" })
    ).toThrow(/explicit instructor email/i);
  });

  it("requires a template id from input or env", () => {
    expect(() =>
      buildMeetingFromTemplatePayload({ hostEmail: "instructor@example.com" })
    ).toThrow(/template id/i);

    vi.stubEnv("NEETOCAL_TEMPLATE", "tpl_staging");
    expect(
      buildMeetingFromTemplatePayload({ hostEmail: "instructor@example.com" })
    ).toMatchObject({ template_id: "tpl_staging" });
  });

  it("propagates template_id and maps the template 12h cutoff config", () => {
    expect(
      buildMeetingFromTemplatePayload({
        hostEmail: "instructor@example.com",
        templateId: "tpl_staging",
        displayName: "Staging Instructor",
      })
    ).toEqual({
      template_id: "tpl_staging",
      hosts: ["instructor@example.com"],
      slug: "staging-instructor",
      name: "Staging Instructor",
    });
    expect(buildTemplateCutoffConfiguration({ templateId: "tpl_staging" })).toEqual({
      template_id: "tpl_staging",
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
    });
    expect(() => buildTemplateCutoffConfiguration({})).toThrow(/template id/i);
  });

  it("builds a deterministic provisioning plan with availability overrides", () => {
    const plan = buildInstructorProvisioningPlan({
      instructorEmail: "instructor@example.com",
      templateId: "tpl_1",
      displayName: "Test Instructor",
      timeZone: "America/Chicago",
      workingHours: {
        1: [{ start: "09:00", end: "17:00" }],
      },
      blockedDateRanges: [{ start: "2026-12-24", end: "2026-12-24", label: "Holiday" }],
      schedulingSettings: {
        bufferMinutesBetweenSessions: 15,
        minBookingLeadMinutes: 1440,
        maxBookingAdvanceDays: 60,
      },
    });

    expect(plan.teamMemberInvite).toEqual({ emails: ["instructor@example.com"] });
    expect(plan.meetingFromTemplate).toEqual({
      template_id: "tpl_1",
      hosts: ["instructor@example.com"],
      slug: "test-instructor",
      name: "Test Instructor",
    });
    expect(plan.availability).toMatchObject({
      email: "instructor@example.com",
      time_zone: "America/Chicago",
      periods: [{ wday: "monday", start_time: "09:00 AM", end_time: "05:00 PM" }],
      overrides: [{ date: "2026-12-24", periods: [] }],
    });
    expect(plan.linkSettings).toEqual({
      after_buffer_time: 15,
      lead_time: 1440,
      is_lead_time_in_business_days: false,
      schedulable_range_type: "number_of_days_into_the_future",
      number_of_schedulable_days_into_the_future: 60,
    });
  });

  it("is a disabled no-op unless the outbound sync kill switch is on", async () => {
    vi.stubEnv("NEETOCAL_ENABLED", "true");
    vi.stubEnv("NEETOCAL_SYNC_ENABLED", "true");
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "on");
    __resetNeetoCalFlagCacheForTests();

    const result = await executeInstructorProvisioningScaffold({
      instructorEmail: "instructor@example.com",
      templateId: "tpl_1",
    });
    expect(result.status).toBe("scaffold_only");
    expect(result.executed).toBe(false);
  });

  it("returns disabled when the sync switch is off", async () => {
    const result = await executeInstructorProvisioningScaffold({
      instructorEmail: "instructor@example.com",
      templateId: "tpl_1",
    });
    expect(result).toEqual({
      status: "disabled",
      executed: false,
      reason: "neetocal_sync_disabled",
    });
  });
});
