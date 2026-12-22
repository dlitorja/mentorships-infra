import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetNeetoCalFlagCacheForTests,
} from "./flags";
import {
  NEETOCAL_TEMPLATE_DEFAULTS,
  NeetoCalProvisioningInputError,
  buildDeterministicInstructorSlug,
  buildInstructorProvisioningPlan,
  buildMeetingFromTemplatePayload,
  buildProvisioningRetryPlan,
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
      slug: buildDeterministicInstructorSlug({
        email: "instructor@example.com",
      }),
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

    expect(plan.templateDefaults).toEqual(NEETOCAL_TEMPLATE_DEFAULTS);
    expect(plan.teamMemberInvite).toEqual({ emails: ["instructor@example.com"] });
    expect(plan.meetingFromTemplate).toMatchObject({
      template_id: "tpl_1",
      hosts: ["instructor@example.com"],
      name: "Test Instructor",
    });
    expect(plan.meetingFromTemplate.slug).toMatch(
      /^instructor-example-com-[0-9a-f]{8}$/
    );
    expect(plan.availability).toMatchObject({
      email: "instructor@example.com",
      time_zone: "America/Chicago",
      periods: [{ wday: "monday", start_time: "09:00 AM", end_time: "05:00 PM" }],
      overrides: [{ date: "2026-12-24", periods: [] }],
    });
    expect(plan.linkSettings).toEqual({
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
      duration: 60,
      after_buffer_time: 15,
      lead_time: 1440,
      is_lead_time_in_business_days: false,
      schedulable_range_type: "number_of_days_into_the_future",
      number_of_schedulable_days_into_the_future: 60,
    });
  });

  it("applies vendor-confirmed template/link defaults when settings are unset", () => {
    const plan = buildInstructorProvisioningPlan({
      instructorEmail: "instructor@example.com",
      templateId: "tpl_1",
    });
    expect(plan.templateDefaults).toEqual({
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
      duration: 60,
      after_buffer_time: 15,
      lead_time: 1440,
      schedulable_range_type: "number_of_days_into_the_future",
      number_of_schedulable_days_into_the_future: 30,
    });
    expect(plan.linkSettings).toEqual({
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
      duration: 60,
      after_buffer_time: 15,
      lead_time: 1440,
      is_lead_time_in_business_days: false,
      schedulable_range_type: "number_of_days_into_the_future",
      number_of_schedulable_days_into_the_future: 30,
    });
  });

  it("derives a deterministic unique slug from the email or an explicit slug", () => {
    expect(
      buildDeterministicInstructorSlug({ email: "Instructor@Example.com" })
    ).toMatch(/^instructor-example-com-[0-9a-f]{8}$/);
    expect(
      buildDeterministicInstructorSlug({ email: "instructor@example.com" })
    ).toBe(
      buildDeterministicInstructorSlug({ email: "INSTRUCTOR@example.com" })
    );
    expect(
      buildDeterministicInstructorSlug({
        email: "instructor@example.com",
        explicitSlug: " s1-test-instructor-1 ",
      })
    ).toBe("s1-test-instructor-1");
    expect(
      buildMeetingFromTemplatePayload({
        hostEmail: "instructor@example.com",
        templateId: "tpl_1",
      }).slug
    ).toMatch(/^instructor-example-com-[0-9a-f]{8}$/);

    const dotted = buildDeterministicInstructorSlug({
      email: "john.smith@example.com",
    });
    const hyphenated = buildDeterministicInstructorSlug({
      email: "john-smith@example.com",
    });
    expect(dotted).not.toBe(hyphenated);
  });

  it("passes explicit scheduling duration into link settings", () => {
    const plan = buildInstructorProvisioningPlan({
      instructorEmail: "instructor@example.com",
      templateId: "tpl_1",
      schedulingSettings: { duration: 45 },
    });
    expect(plan.linkSettings.duration).toBe(45);
  });

  it("checks existing provisioning resources before retry because vendor has no idempotency keys", () => {
    const plan = buildInstructorProvisioningPlan({
      instructorEmail: "instructor@example.com",
      templateId: "tpl_1",
      timeZone: "America/Chicago",
      workingHours: { 1: [{ start: "09:00", end: "17:00" }] },
    });

    expect(
      buildProvisioningRetryPlan({
        plan,
        existing: {
          teamMemberEmails: ["INSTRUCTOR@example.com "],
          meetingSlugs: [plan.meetingFromTemplate.slug],
          availabilityEmails: ["instructor@example.com"],
        },
      })
    ).toEqual({
      teamMember: "exists_noop",
      meeting: "exists_noop",
      availability: "exists_noop",
      templateDefaults: "apply_on_template",
    });

    const otherPlan = buildInstructorProvisioningPlan({
      instructorEmail: "john-smith@example.com",
      templateId: "tpl_1",
    });
    const firstPlan = buildInstructorProvisioningPlan({
      instructorEmail: "john.smith@example.com",
      templateId: "tpl_1",
    });
    expect(
      buildProvisioningRetryPlan({
        plan: otherPlan,
        existing: { meetingSlugs: [firstPlan.meetingFromTemplate.slug] },
      }).meeting
    ).toBe("create");

    expect(buildProvisioningRetryPlan({ plan, existing: {} })).toEqual({
      teamMember: "create",
      meeting: "create",
      availability: "create",
      templateDefaults: "apply_on_template",
    });

    const noSchedulePlan = buildInstructorProvisioningPlan({
      instructorEmail: "instructor@example.com",
      templateId: "tpl_1",
    });
    expect(
      buildProvisioningRetryPlan({ plan: noSchedulePlan, existing: {} })
    ).toMatchObject({ availability: "not_planned" });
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
