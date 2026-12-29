import { describe, expect, it } from "vitest";
import {
  NEETOCAL_BUSY_STATUSES,
  isNeetoCalBusyStatus,
  mapCalendarPreferencesToPatch,
  parseNeetoCalCalendarPreferences,
} from "./calendarPreferences";

describe("NeetoCal calendar preferences", () => {
  it("uses the exact vendor field names for overrides and event-add calendars", () => {
    expect(
      mapCalendarPreferencesToPatch({
        overrideCalendars: [" cal_primary ", "cal_primary", "cal_work"],
        eventAddCalendarIds: ["cal_work"],
        overrideConflictCheckCalendars: ["cal_primary"],
        conflictCheckCalendarIds: ["cal_primary", "cal_personal"],
      })
    ).toEqual({
      override_calendars: ["cal_primary", "cal_work"],
      event_add_calendar_ids: ["cal_work"],
      override_conflict_check_calendars: ["cal_primary"],
      conflict_check_calendar_ids: ["cal_primary", "cal_personal"],
    });
  });

  it("preserves explicit empty arrays and omits undefined fields", () => {
    expect(
      mapCalendarPreferencesToPatch({
        overrideCalendars: [],
        conflictCheckCalendarIds: undefined,
      })
    ).toEqual({ override_calendars: [] });
    expect(mapCalendarPreferencesToPatch({})).toEqual({});
  });

  it("rejects malformed calendar id lists instead of guessing", () => {
    expect(() =>
      mapCalendarPreferencesToPatch({
        overrideCalendars: "cal_primary" as unknown as string[],
      })
    ).toThrow(/override_calendars/);
    expect(() =>
      mapCalendarPreferencesToPatch({
        conflictCheckCalendarIds: ["ok", 123 as unknown as string],
      })
    ).toThrow(/conflict_check_calendar_ids/);
  });

  it("parses only the vendor-confirmed response fields and empty means not connected", () => {
    const connected = parseNeetoCalCalendarPreferences({
      available_calendars: ["cal_primary", " ", "cal_primary"],
      override_calendars: ["cal_primary"],
      event_add_calendar_ids: ["cal_work"],
      override_conflict_check_calendars: ["cal_primary"],
      conflict_check_calendar_ids: ["cal_primary", "cal_personal"],
      ignored_extra_field: ["must-not-leak"],
    });
    expect(connected).toEqual({
      availableCalendars: ["cal_primary"],
      overrideCalendars: ["cal_primary"],
      eventAddCalendarIds: ["cal_work"],
      overrideConflictCheckCalendars: ["cal_primary"],
      conflictCheckCalendarIds: ["cal_primary", "cal_personal"],
      calendarConnected: true,
    });

    const disconnected = parseNeetoCalCalendarPreferences({
      available_calendars: [],
      override_calendars: [],
      event_add_calendar_ids: [],
      override_conflict_check_calendars: [],
      conflict_check_calendar_ids: [],
    });
    expect(disconnected.calendarConnected).toBe(false);
    expect(disconnected.availableCalendars).toEqual([]);
  });

  it("recognizes only busy and oof as busy statuses", () => {
    expect(NEETOCAL_BUSY_STATUSES).toEqual(["busy", "oof"]);
    expect(isNeetoCalBusyStatus("busy")).toBe(true);
    expect(isNeetoCalBusyStatus("oof")).toBe(true);
    expect(isNeetoCalBusyStatus("free")).toBe(false);
    expect(isNeetoCalBusyStatus("tentative")).toBe(false);
    expect(isNeetoCalBusyStatus("BUSY")).toBe(false);
    expect(isNeetoCalBusyStatus(null)).toBe(false);
  });
});
