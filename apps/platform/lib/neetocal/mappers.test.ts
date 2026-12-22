import { describe, expect, it } from "vitest";
import {
  NEETOCAL_LINK_SETTING_DEFAULTS,
  mapBlockedRangesToOverrides,
  mapInstructorToAvailabilityPayload,
  mapSchedulingSettingsToLinkSettings,
  mapWorkingHoursToPeriods,
  toVendorTime,
} from "./mappers";

describe("toVendorTime", () => {
  it("converts 24-hour times to the vendor's 12-hour format", () => {
    expect(toVendorTime("00:00")).toBe("12:00 AM");
    expect(toVendorTime("09:05")).toBe("09:05 AM");
    expect(toVendorTime("12:00")).toBe("12:00 PM");
    expect(toVendorTime("23:59")).toBe("11:59 PM");
  });

  it("rejects malformed or out-of-range times", () => {
    expect(() => toVendorTime("9:00")).toThrow();
    expect(() => toVendorTime("24:00")).toThrow();
    expect(() => toVendorTime("09:60")).toThrow();
  });
});

describe("mapWorkingHoursToPeriods", () => {
  it("maps each day/interval and skips empty or invalid intervals", () => {
    const periods = mapWorkingHoursToPeriods({
      1: [
        { start: "09:00", end: "12:00" },
        { start: "13:00", end: "17:00" },
      ],
      3: [{ start: "10:00", end: "10:00" }],
      4: [{ start: "09:60", end: "17:00" }],
      5: [{ start: "09:00", end: "17:00" }],
    });

    expect(periods).toEqual([
      { wday: "monday", start_time: "09:00 AM", end_time: "12:00 PM" },
      { wday: "monday", start_time: "01:00 PM", end_time: "05:00 PM" },
      { wday: "friday", start_time: "09:00 AM", end_time: "05:00 PM" },
    ]);
  });

  it("returns an empty list for missing hours", () => {
    expect(mapWorkingHoursToPeriods(null)).toEqual([]);
    expect(mapWorkingHoursToPeriods({})).toEqual([]);
  });
});

describe("mapBlockedRangesToOverrides", () => {
  it("expands an inclusive range and de-duplicates overlap", () => {
    const overrides = mapBlockedRangesToOverrides([
      { start: "2026-12-24", end: "2026-12-26", label: "Holiday" },
      { start: "2026-12-26", end: "2026-12-27" },
    ]);

    expect(overrides).toEqual([
      { date: "2026-12-24", periods: [] },
      { date: "2026-12-25", periods: [] },
      { date: "2026-12-26", periods: [] },
      { date: "2026-12-27", periods: [] },
    ]);
  });

  it("rejects an unbounded range", () => {
    expect(() =>
      mapBlockedRangesToOverrides([{ start: "2026-01-01", end: "2027-12-31" }])
    ).toThrow(/exceeds/);
  });

  it("ignores invalid or reversed ranges", () => {
    expect(
      mapBlockedRangesToOverrides([
        { start: "2026-12-26", end: "2026-12-24" },
        { start: "", end: "2026-12-24" },
      ])
    ).toEqual([]);
  });
});

describe("mapSchedulingSettingsToLinkSettings", () => {
  it("maps buffer, lead time, duration, and advance window with vendor defaults", () => {
    expect(NEETOCAL_LINK_SETTING_DEFAULTS).toEqual({
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
      duration: 60,
      after_buffer_time: 15,
      lead_time: 1440,
      is_lead_time_in_business_days: false,
      schedulable_range_type: "number_of_days_into_the_future",
      number_of_schedulable_days_into_the_future: 30,
    });
    const payload = mapSchedulingSettingsToLinkSettings({
      duration: 45,
      bufferMinutesBetweenSessions: 20,
      minBookingLeadMinutes: 240,
      maxBookingAdvanceDays: 60,
    });
    expect(payload).toEqual({
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
      duration: 45,
      after_buffer_time: 20,
      lead_time: 240,
      is_lead_time_in_business_days: false,
      schedulable_range_type: "number_of_days_into_the_future",
      number_of_schedulable_days_into_the_future: 60,
    });
    // API docs (2026-12-22) support cutoff fields on PATCH /meetings/{sid};
    // link settings include 720-minute cutoff fields by default.
    expect(payload.cancellation_lead_time).toBe(720);
    expect(payload.rescheduling_lead_time).toBe(720);
  });

  it("uses vendor defaults for unset or invalid values", () => {
    expect(mapSchedulingSettingsToLinkSettings({})).toEqual(
      NEETOCAL_LINK_SETTING_DEFAULTS
    );
    expect(
      mapSchedulingSettingsToLinkSettings({
        duration: 0,
        bufferMinutesBetweenSessions: -1,
        minBookingLeadMinutes: null,
        maxBookingAdvanceDays: 0,
      })
    ).toEqual(NEETOCAL_LINK_SETTING_DEFAULTS);
  });
});

describe("mapInstructorToAvailabilityPayload", () => {
  it("builds the vendor payload with timezone and blocked overrides", () => {
    const payload = mapInstructorToAvailabilityPayload({
      email: "instructor@example.com",
      name: "Instructor",
      timeZone: "America/New_York",
      workingHours: { 1: [{ start: "09:00", end: "17:00" }] },
      blockedDateRanges: [{ start: "2026-12-24", end: "2026-12-24" }],
    });

    expect(payload).toEqual({
      email: "instructor@example.com",
      name: "Working hours",
      time_zone: "America/New_York",
      periods: [
        { wday: "monday", start_time: "09:00 AM", end_time: "05:00 PM" },
      ],
      overrides: [{ date: "2026-12-24", periods: [] }],
    });
  });

  it("requires an email", () => {
    expect(() =>
      mapInstructorToAvailabilityPayload({ email: "  " })
    ).toThrow(/email/i);
  });
});
