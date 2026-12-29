import { describe, expect, it } from "vitest";
import {
  buildNeetoCalSyncStatusCardModel,
  hasConfiguredWorkingHours,
  resolveNeetoCalCalendarConnection,
  type NeetoCalStatusFlags,
} from "./status";

const enabledFlags: NeetoCalStatusFlags = {
  envEnabled: true,
  syncEnabled: true,
  apiConfigured: true,
  templateConfigured: true,
};

const readyInstructor = {
  email: "instructor@example.com",
  timeZone: "America/Chicago",
  hasWorkingHours: true,
  neetoTeamMemberId: "tm_fixture_1",
  neetoMeetingSid: "mt_fixture_1",
  availableCalendars: ["primary_calendar"],
  neetoCalendarProvider: "google" as const,
  neetoSyncState: "ready" as const,
  neetoSyncedAt: 1_700_000_000_000,
};

describe("hasConfiguredWorkingHours", () => {
  it("accepts a non-empty working-hours map and rejects empty/invalid values", () => {
    expect(hasConfiguredWorkingHours({ 1: [{ start: "09:00", end: "17:00" }] })).toBe(true);
    expect(hasConfiguredWorkingHours({})).toBe(false);
    expect(hasConfiguredWorkingHours(null)).toBe(false);
    expect(hasConfiguredWorkingHours([])).toBe(false);
    expect(hasConfiguredWorkingHours("09:00-17:00")).toBe(false);
  });
});

describe("buildNeetoCalSyncStatusCardModel", () => {
  it("is disabled and dry-run safe by default", () => {
    const model = buildNeetoCalSyncStatusCardModel({
      role: "instructor",
      flags: {
        envEnabled: false,
        syncEnabled: false,
        apiConfigured: false,
        templateConfigured: false,
      },
      instructor: { email: "instructor@example.com" },
    });

    expect(model.status).toBe("disabled");
    expect(model.badgeLabel).toBe("Disabled");
    expect(model.dryRunOnly).toBe(true);
    expect(model.vendorWritesEnabled).toBe(false);
    expect(model.readiness.find((item) => item.key === "email")?.status).toBe("pass");
    expect(model.readiness.find((item) => item.key === "config")?.status).toBe("missing");
  });

  it("distinguishes unconfigured when enabled without server config", () => {
    const model = buildNeetoCalSyncStatusCardModel({
      role: "admin",
      flags: { ...enabledFlags, templateConfigured: false },
      instructor: readyInstructor,
    });

    expect(model.status).toBe("unconfigured");
    expect(model.dryRunOnly).toBe(true);
  });

  it("reports pending, ready, failed, and disconnected states", () => {
    const pending = buildNeetoCalSyncStatusCardModel({
      role: "instructor",
      flags: enabledFlags,
      instructor: { email: "instructor@example.com", timeZone: "America/Chicago" },
    });
    expect(pending.status).toBe("pending");

    const ready = buildNeetoCalSyncStatusCardModel({
      role: "instructor",
      flags: enabledFlags,
      instructor: readyInstructor,
    });
    expect(ready.status).toBe("ready");
    expect(ready.readiness.every((item) => item.status === "pass")).toBe(true);

    const failed = buildNeetoCalSyncStatusCardModel({
      role: "admin",
      flags: enabledFlags,
      instructor: {
        ...readyInstructor,
        neetoSyncState: "failed",
        neetoSyncError: "fixture failure",
      },
    });
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("fixture failure");

    const disconnected = buildNeetoCalSyncStatusCardModel({
      role: "instructor",
      flags: enabledFlags,
      instructor: { ...readyInstructor, availableCalendars: [] },
    });
    expect(disconnected.status).toBe("disconnected");
    expect(disconnected.description).toContain("NeetoCal hosts Google OAuth");
    expect(disconnected.description).toContain("emails you");
    expect(
      disconnected.readiness.find((item) => item.key === "calendar")?.status
    ).toBe("warning");
    expect(
      disconnected.readiness.find((item) => item.key === "calendar")?.detail
    ).toContain("available_calendars is empty");
  });

  it("treats an empty available_calendars list as not connected even when provider metadata says google", () => {
    expect(
      resolveNeetoCalCalendarConnection({
        availableCalendars: [],
        neetoCalendarProvider: "google",
      })
    ).toEqual({
      state: "not_connected",
      availableCalendarCount: 0,
      source: "available_calendars",
    });

    const model = buildNeetoCalSyncStatusCardModel({
      role: "admin",
      flags: enabledFlags,
      instructor: {
        ...readyInstructor,
        availableCalendars: [],
        neetoCalendarProvider: "google",
      },
    });
    expect(model.status).toBe("disconnected");
    expect(
      model.readiness.find((item) => item.key === "calendar")?.status
    ).toBe("warning");
  });

  it("uses a non-empty available_calendars list as connected and count 0 as not connected", () => {
    expect(
      resolveNeetoCalCalendarConnection({
        availableCalendars: ["cal_primary", " "],
        neetoCalendarProvider: null,
      })
    ).toEqual({
      state: "connected",
      availableCalendarCount: 1,
      source: "available_calendars",
    });
    expect(
      resolveNeetoCalCalendarConnection({
        availableCalendarCount: 1,
        neetoCalendarProvider: "none",
      })
    ).toEqual({
      state: "connected",
      availableCalendarCount: 1,
      source: "available_calendar_count",
    });
    expect(
      resolveNeetoCalCalendarConnection({
        availableCalendarCount: 0,
        neetoCalendarProvider: "google",
      })
    ).toEqual({
      state: "not_connected",
      availableCalendarCount: 0,
      source: "available_calendar_count",
    });
    expect(resolveNeetoCalCalendarConnection({})).toEqual({
      state: "unknown",
      availableCalendarCount: null,
      source: "none",
    });
    expect(
      resolveNeetoCalCalendarConnection({ neetoCalendarProvider: "none" })
    ).toEqual({
      state: "not_connected",
      availableCalendarCount: null,
      source: "neeto_calendar_provider",
    });
  });

  it("only exposes vendor ids on the admin card", () => {
    const instructorModel = buildNeetoCalSyncStatusCardModel({
      role: "instructor",
      flags: enabledFlags,
      instructor: readyInstructor,
    });
    expect(instructorModel.teamMemberId).toBeNull();
    expect(instructorModel.meetingSid).toBeNull();

    const adminModel = buildNeetoCalSyncStatusCardModel({
      role: "admin",
      flags: enabledFlags,
      instructor: readyInstructor,
      subjectLabel: "instructor@example.com",
    });
    expect(adminModel.teamMemberId).toBe("tm_fixture_1");
    expect(adminModel.meetingSid).toBe("mt_fixture_1");
    expect(adminModel.subjectLabel).toBe("instructor@example.com");
  });

  it("surfaces the half-hour timezone as configured without transforming it", () => {
    const model = buildNeetoCalSyncStatusCardModel({
      role: "instructor",
      flags: enabledFlags,
      instructor: {
        ...readyInstructor,
        timeZone: "Asia/Kolkata",
      },
    });
    expect(
      model.readiness.find((item) => item.key === "availability")?.status
    ).toBe("pass");
  });
});

describe("authoritative NeetoCal List calendar connections status", () => {
  const listRow = {
    name: "Synthetic Instructor",
    email: " INSTRUCTOR@Example.com ",
    google_calendar: "connected" as const,
    outlook: "not_connected" as const,
    icloud: "needs_reconnecting" as const,
  };

  it("uses List calendar connections over interim available_calendars per provider", () => {
    expect(
      resolveNeetoCalCalendarConnection({
        email: "instructor@example.com",
        neetoCalendarProvider: "google",
        availableCalendars: [],
        calendarConnections: [listRow],
      })
    ).toEqual({
      state: "connected",
      availableCalendarCount: null,
      source: "calendar_connections",
    });

    const ready = buildNeetoCalSyncStatusCardModel({
      role: "instructor",
      flags: enabledFlags,
      instructor: {
        ...readyInstructor,
        availableCalendars: [],
        calendarConnections: [listRow],
      },
    });
    expect(ready.status).toBe("ready");
    expect(ready.badgeLabel).toBe("Ready");
    expect(
      ready.readiness.find((item) => item.key === "calendar")?.status
    ).toBe("pass");
  });

  it("surfaces needs_reconnecting clearly for the selected provider", () => {
    expect(
      resolveNeetoCalCalendarConnection({
        email: "instructor@example.com",
        neetoCalendarProvider: "icloud",
        availableCalendars: ["primary_calendar"],
        calendarConnections: [listRow],
      })
    ).toEqual({
      state: "needs_reconnecting",
      availableCalendarCount: null,
      source: "calendar_connections",
    });

    const model = buildNeetoCalSyncStatusCardModel({
      role: "instructor",
      flags: enabledFlags,
      instructor: {
        ...readyInstructor,
        neetoCalendarProvider: "icloud",
        calendarConnections: [listRow],
      },
    });
    expect(model.status).toBe("needs_reconnecting");
    expect(model.badgeLabel).toBe("Needs reconnecting");
    expect(model.title).toContain("needs reconnecting");
    expect(model.description).toContain("needs_reconnecting");
    expect(model.description).toContain("NeetoCal hosts Google OAuth");
    const calendar = model.readiness.find((item) => item.key === "calendar");
    expect(calendar?.status).toBe("warning");
    expect(calendar?.detail).toContain("List calendar connections");
    expect(calendar?.detail).toContain("needs_reconnecting");
  });

  it("surfaces authoritative not_connected separately from empty available_calendars fallback", () => {
    expect(
      resolveNeetoCalCalendarConnection({
        email: "instructor@example.com",
        neetoCalendarProvider: "outlook",
        availableCalendars: ["primary_calendar"],
        calendarConnections: [listRow],
      })
    ).toEqual({
      state: "not_connected",
      availableCalendarCount: null,
      source: "calendar_connections",
    });

    const model = buildNeetoCalSyncStatusCardModel({
      role: "admin",
      flags: enabledFlags,
      instructor: {
        ...readyInstructor,
        neetoCalendarProvider: "outlook",
        availableCalendars: ["primary_calendar"],
        calendarConnections: [listRow],
      },
    });
    expect(model.status).toBe("disconnected");
    const calendar = model.readiness.find((item) => item.key === "calendar");
    expect(calendar?.status).toBe("warning");
    expect(calendar?.detail).toContain("List calendar connections reports not_connected");
    expect(calendar?.detail).not.toContain("available_calendars is empty");
  });

  it("aggregates per-provider status when provider metadata is absent and falls back only without a matching row", () => {
    expect(
      resolveNeetoCalCalendarConnection({
        email: "instructor@example.com",
        calendarConnections: [listRow],
      })
    ).toEqual({
      state: "needs_reconnecting",
      availableCalendarCount: null,
      source: "calendar_connections",
    });

    expect(
      resolveNeetoCalCalendarConnection({
        email: "instructor@example.com",
        neetoCalendarProvider: "google",
        availableCalendars: [],
        calendarConnections: [
          { ...listRow, email: "someone-else@example.com" },
        ],
      })
    ).toEqual({
      state: "not_connected",
      availableCalendarCount: 0,
      source: "available_calendars",
    });
  });
});
