import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetNeetoCalFlagCacheForTests } from "./flags";
import type { NeetoAvailabilityPayload, NeetoLinkSettingsPayload } from "./mappers";
import {
  buildReconcileDryRunReport,
  classifyProvisioningDiff,
  computeProvisioningDiff,
  executeInstructorProvisioningDryRun,
  valuesEqualForDiff,
  type ProvisioningSnapshot,
} from "./reconcile";
import {
  buildInstructorProvisioningPlan,
  type InstructorProvisioningInput,
} from "./provisioning";

const baseInput: InstructorProvisioningInput = {
  instructorEmail: "instructor@example.com",
  templateId: "tpl_1",
  displayName: "Test Instructor",
  timeZone: "America/Chicago",
  workingHours: { 1: [{ start: "09:00", end: "17:00" }] },
  blockedDateRanges: [
    { start: "2026-12-24", end: "2026-12-24", label: "Holiday" },
  ],
  schedulingSettings: {
    bufferMinutesBetweenSessions: 15,
    minBookingLeadMinutes: 1440,
    maxBookingAdvanceDays: 60,
  },
};

function matchingSnapshot(
  input: InstructorProvisioningInput = baseInput
): ProvisioningSnapshot {
  const plan = buildInstructorProvisioningPlan(input);
  return {
    teamMemberId: "tm_fixture_1",
    teamMemberEmail: plan.instructorEmail,
    meetingSid: "mt_fixture_1",
    meeting: {
      templateId: plan.meetingFromTemplate.template_id,
      hosts: plan.meetingFromTemplate.hosts,
      slug: plan.meetingFromTemplate.slug,
      name: plan.meetingFromTemplate.name,
    },
    availability: plan.availability as NeetoAvailabilityPayload,
    linkSettings: plan.linkSettings as NeetoLinkSettingsPayload,
  };
}

describe("computeProvisioningDiff", () => {
  it("reports no drift when the fixture snapshot matches the plan", () => {
    const plan = buildInstructorProvisioningPlan(baseInput);
    const diff = computeProvisioningDiff(plan, matchingSnapshot());

    expect(diff.hasSnapshot).toBe(true);
    expect(diff.driftCount).toBe(0);
    expect(diff.createCount).toBe(0);
    expect(diff.updateCount).toBe(0);
    expect(diff.driftFields).toEqual([]);
    expect(diff.warnings).toEqual([]);
    expect(diff.fields.every((entry) => entry.change === "unchanged")).toBe(true);
    expect(classifyProvisioningDiff(diff)).toBe("in_sync");
  });

  it("marks everything for creation when no snapshot exists", () => {
    const plan = buildInstructorProvisioningPlan(baseInput);
    const diff = computeProvisioningDiff(plan, null);

    expect(diff.hasSnapshot).toBe(false);
    expect(diff.driftCount).toBe(diff.fields.length);
    expect(diff.createCount).toBe(diff.fields.length);
    expect(diff.updateCount).toBe(0);
    expect(classifyProvisioningDiff(diff)).toBe("needs_provisioning");

    const areas = new Set(diff.fields.map((entry) => entry.area));
    expect(areas).toEqual(
      new Set(["team_member", "meeting", "availability", "link_settings"])
    );
  });

  it("reports field-level updates for drifted vendor values", () => {
    const plan = buildInstructorProvisioningPlan(baseInput);
    const snapshot = matchingSnapshot();
    const diff = computeProvisioningDiff(plan, {
      ...snapshot,
      meeting: { ...snapshot.meeting, slug: "old-slug" },
      linkSettings: {
        ...snapshot.linkSettings,
        after_buffer_time: 30,
        lead_time: 60,
      },
      availability: {
        ...(snapshot.availability as NeetoAvailabilityPayload),
        time_zone: "America/New_York",
      },
    });

    expect(classifyProvisioningDiff(diff)).toBe("drift");
    expect(
      diff.driftFields.map((entry) => `${entry.area}.${entry.field}`)
    ).toEqual([
      "meeting.slug",
      "availability.time_zone",
      "link_settings.after_buffer_time",
      "link_settings.lead_time",
    ]);
    expect(diff.driftFields.every((entry) => entry.change === "update")).toBe(
      true
    );
  });

  it("warns and skips availability when Convex has no schedule", () => {
    const plan = buildInstructorProvisioningPlan({
      instructorEmail: "instructor@example.com",
      templateId: "tpl_1",
    });
    const diff = computeProvisioningDiff(plan, {
      teamMemberEmail: "instructor@example.com",
      meeting: {
        templateId: "tpl_1",
        hosts: ["instructor@example.com"],
        slug: plan.meetingFromTemplate.slug,
        name: "instructor",
      },
      linkSettings: {
        cancellation_lead_time: 720,
        rescheduling_lead_time: 720,
        duration: 60,
        after_buffer_time: 15,
        lead_time: 1440,
        is_lead_time_in_business_days: false,
        schedulable_range_type: "number_of_days_into_the_future",
        number_of_schedulable_days_into_the_future: 30,
      },
    });

    expect(plan.availability).toBeNull();
    expect(diff.fields.some((entry) => entry.area === "availability")).toBe(false);
    expect(diff.warnings).toEqual([
      "Convex has no working hours/timezone configured; availability push is not planned.",
    ]);
  });

  it("preserves IANA timezone strings (including half-hour zones) without guessing", () => {
    const plan = buildInstructorProvisioningPlan({
      ...baseInput,
      timeZone: "Asia/Kolkata",
    });
    expect(plan.availability?.time_zone).toBe("Asia/Kolkata");

    const diff = computeProvisioningDiff(plan, matchingSnapshot({
      ...baseInput,
      timeZone: "Asia/Kolkata",
    }));
    expect(diff.driftCount).toBe(0);
  });

  it("compares objects and arrays deterministically", () => {
    expect(
      valuesEqualForDiff(
        { b: 1, a: [{ y: 2, x: 1 }] },
        { a: [{ x: 1, y: 2 }], b: 1 }
      )
    ).toBe(true);
    expect(valuesEqualForDiff([1, 2], [2, 1])).toBe(false);
  });
});

describe("buildReconcileDryRunReport", () => {
  it("builds deterministic counts for fixtures without vendor or session writes", () => {
    const report = buildReconcileDryRunReport({
      generatedAt: 1_700_000_000_000,
      instructors: [
        {
          instructorId: "instructor_in_sync",
          input: baseInput,
          snapshot: matchingSnapshot(),
        },
        {
          instructorId: "instructor_drift",
          input: baseInput,
          snapshot: {
            ...matchingSnapshot(),
            linkSettings: {
              ...matchingSnapshot().linkSettings,
              after_buffer_time: 30,
            },
          },
        },
        {
          instructorId: "instructor_new",
          input: baseInput,
          snapshot: null,
        },
        {
          instructorId: "instructor_blocked",
          input: { instructorEmail: null, templateId: "tpl_1" },
          snapshot: null,
        },
      ],
    });

    expect(report.mode).toBe("dry_run");
    expect(report.executed).toBe(false);
    expect(report.vendorWrites).toEqual([]);
    expect(report.generatedAt).toBe(1_700_000_000_000);
    expect(report.totals).toEqual({
      instructors: 4,
      inSync: 1,
      drift: 1,
      needsProvisioning: 1,
      blocked: 1,
    });
    expect(report.results.map((entry) => entry.status)).toEqual([
      "in_sync",
      "drift",
      "needs_provisioning",
      "blocked",
    ]);
    expect(report.results[2]?.diff?.createCount).toBeGreaterThan(0);
    expect(report.results[3]?.error).toMatch(/explicit instructor email/i);
    expect(report.results[3]?.instructorEmail).toBeNull();
  });

  it("is deterministic for the same inputs and timestamp", () => {
    const args = {
      generatedAt: 1_700_000_000_000,
      instructors: [
        { instructorId: "a", input: baseInput, snapshot: matchingSnapshot() },
      ],
    };
    expect(buildReconcileDryRunReport(args)).toEqual(
      buildReconcileDryRunReport(args)
    );
  });
});

describe("executeInstructorProvisioningDryRun", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    __resetNeetoCalFlagCacheForTests();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    vi.stubEnv("NEETOCAL_ENABLED", "false");
    vi.stubEnv("NEETOCAL_SYNC_ENABLED", "false");
    vi.stubEnv("NEETOCAL_FLAGS_DEFAULT", "");
    vi.stubEnv("NEXT_PUBLIC_URL", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    __resetNeetoCalFlagCacheForTests();
  });

  it("returns disabled by default and makes no network calls", async () => {
    const result = await executeInstructorProvisioningDryRun(baseInput);
    expect(result).toEqual({
      status: "disabled",
      executed: false,
      reason: "neetocal_sync_disabled",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns a dry-run plan and diff when enabled, still with zero writes", async () => {
    const result = await executeInstructorProvisioningDryRun(
      baseInput,
      {
        ...matchingSnapshot(),
        linkSettings: {
          ...matchingSnapshot().linkSettings,
          after_buffer_time: 30,
        },
      },
      {
        isSyncEnabled: async () => true,
        now: () => 1_700_000_000_000,
      }
    );

    expect(result.status).toBe("dry_run");
    if (result.status !== "dry_run") return;
    expect(result.executed).toBe(false);
    expect(result.reason).toBe("p1_provisioning_dry_run_only");
    expect(result.diff.driftCount).toBe(1);
    expect(result.diff.driftFields[0]).toMatchObject({
      area: "link_settings",
      field: "after_buffer_time",
      desired: 15,
      current: 30,
      change: "update",
    });
    expect(result.report.executed).toBe(false);
    expect(result.report.vendorWrites).toEqual([]);
    expect(result.report.generatedAt).toBe(1_700_000_000_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
