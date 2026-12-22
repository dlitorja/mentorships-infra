import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { NeetoCalSyncStatusCard } from "./neetocal-sync-status-card";
import { buildNeetoCalSyncStatusCardModel } from "@/lib/neetocal/status";

describe("NeetoCalSyncStatusCard", () => {
  it("renders the disabled dry-run state and readiness checklist", () => {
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

    render(<NeetoCalSyncStatusCard model={model} />);

    expect(screen.getByText("NeetoCal calendar sync is off")).toBeInTheDocument();
    expect(screen.getByText("Disabled")).toBeInTheDocument();
    expect(screen.getByText("Instructor email on file")).toBeInTheDocument();
    expect(
      screen.getByText(/P1 dry-run: no NeetoCal vendor writes/i)
    ).toBeInTheDocument();
  });

  it("renders admin vendor linkage ids and errors only for admin models", () => {
    const model = buildNeetoCalSyncStatusCardModel({
      role: "admin",
      flags: {
        envEnabled: true,
        syncEnabled: true,
        apiConfigured: true,
        templateConfigured: true,
      },
      subjectLabel: "instructor@example.com",
      instructor: {
        email: "instructor@example.com",
        timeZone: "America/Chicago",
        hasWorkingHours: true,
        neetoTeamMemberId: "tm_fixture_1",
        neetoMeetingSid: "mt_fixture_1",
        availableCalendars: ["primary_calendar"],
        neetoCalendarProvider: "google",
        neetoSyncState: "failed",
        neetoSyncError: "fixture failure",
        neetoSyncedAt: 1_700_000_000_000,
      },
    });

    render(<NeetoCalSyncStatusCard model={model} />);

    expect(
      screen.getByText("instructor@example.com — NeetoCal sync failed")
    ).toBeInTheDocument();
    expect(screen.getByText("fixture failure")).toBeInTheDocument();
    expect(screen.getByText("tm_fixture_1")).toBeInTheDocument();
    expect(screen.getByText("mt_fixture_1")).toBeInTheDocument();
  });

  it("renders an authoritative needs_reconnecting warning clearly", () => {
    const model = buildNeetoCalSyncStatusCardModel({
      role: "instructor",
      flags: {
        envEnabled: true,
        syncEnabled: true,
        apiConfigured: true,
        templateConfigured: true,
      },
      instructor: {
        email: "instructor@example.com",
        timeZone: "America/Chicago",
        hasWorkingHours: true,
        neetoTeamMemberId: "tm_fixture_1",
        neetoMeetingSid: "mt_fixture_1",
        neetoCalendarProvider: "icloud",
        neetoSyncState: "ready",
        calendarConnections: [
          {
            name: "Synthetic Instructor",
            email: "instructor@example.com",
            google_calendar: "not_connected",
            outlook: "not_connected",
            icloud: "needs_reconnecting",
          },
        ],
      },
    });

    render(<NeetoCalSyncStatusCard model={model} />);

    expect(
      screen.getByText("Calendar needs reconnecting in NeetoCal")
    ).toBeInTheDocument();
    expect(screen.getByText("Needs reconnecting")).toBeInTheDocument();
  });
});
