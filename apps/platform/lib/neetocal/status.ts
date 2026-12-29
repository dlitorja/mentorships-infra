/**
 * Pure status-card view models for the NeetoCal P1 dry-run card.
 *
 * No secrets, API keys, webhook secrets, Google tokens, or raw config values
 * are accepted or returned here — only presence booleans and sanitized sync
 * metadata. NeetoCal hosts Google OAuth and emails the instructor on broken
 * connections.
 */

import type {
  NeetoCalCalendarConnection as NeetoCalListCalendarConnection,
  NeetoCalCalendarConnectionStatus,
} from "./calendarConnections";

export type NeetoCalSyncState = "pending" | "ready" | "failed" | "disconnected";

export type NeetoCalSyncStatus =
  | "disabled"
  | "unconfigured"
  | "needs_reconnecting"
  | NeetoCalSyncState;

export type NeetoCalRole = "instructor" | "admin";

export type NeetoCalStatusFlags = {
  envEnabled: boolean;
  syncEnabled: boolean;
  apiConfigured: boolean;
  templateConfigured: boolean;
  webhookEnabled?: boolean;
};

export type NeetoCalInstructorStatusInput = {
  email?: string | null;
  timeZone?: string | null;
  hasWorkingHours?: boolean;
  blockedDateRangeCount?: number;
  bufferMinutesBetweenSessions?: number | null;
  minBookingLeadMinutes?: number | null;
  maxBookingAdvanceDays?: number | null;
  neetoTeamMemberId?: string | null;
  neetoMeetingSid?: string | null;
  neetoCalendarProvider?: "google" | "outlook" | "icloud" | "none" | null;
  /**
   * Authoritative NeetoCal List calendar connections (`GET
   * /calendar-connections`) rows for relevant instructors. When a matching
   * email row exists, per-provider connected / needs_reconnecting /
   * not_connected is authoritative. No Google OAuth tokens are present.
   */
  calendarConnections?: readonly NeetoCalListCalendarConnection[] | null;
  /**
   * Interim fallback connection signal from NeetoCal `available_calendars`:
   * an empty list means not connected; a non-empty list means connected.
   * Used only when no authoritative List calendar connections row matches.
   * Huckleberry never receives or stores Google OAuth tokens.
   */
  availableCalendars?: readonly unknown[] | null;
  availableCalendarCount?: number | null;
  neetoSyncState?: NeetoCalSyncState | null;
  neetoSyncError?: string | null;
  neetoSyncedAt?: number | null;
};

export type NeetoCalCalendarConnectionState =
  | "connected"
  | "needs_reconnecting"
  | "not_connected"
  | "unknown";

export type NeetoCalCalendarConnection = {
  state: NeetoCalCalendarConnectionState;
  availableCalendarCount: number | null;
  source:
    | "calendar_connections"
    | "available_calendars"
    | "available_calendar_count"
    | "neeto_calendar_provider"
    | "none";
};

const PROVIDER_CONNECTION_FIELD = {
  google: "google_calendar",
  outlook: "outlook",
  icloud: "icloud",
} as const;

function findMatchingCalendarConnection(
  instructor: NeetoCalInstructorStatusInput
): NeetoCalListCalendarConnection | null {
  if (
    !instructor.email?.trim() ||
    !Array.isArray(instructor.calendarConnections) ||
    instructor.calendarConnections.length === 0
  ) {
    return null;
  }
  const email = instructor.email.trim().toLowerCase();
  return (
    instructor.calendarConnections.find(
      (entry) => entry.email.trim().toLowerCase() === email
    ) ?? null
  );
}

function resolveAuthoritativeConnectionState(
  entry: NeetoCalListCalendarConnection,
  provider: NeetoCalInstructorStatusInput["neetoCalendarProvider"]
): NeetoCalCalendarConnectionStatus {
  if (provider === "google" || provider === "outlook" || provider === "icloud") {
    return entry[PROVIDER_CONNECTION_FIELD[provider]];
  }
  const statuses = [entry.google_calendar, entry.outlook, entry.icloud];
  if (statuses.includes("needs_reconnecting")) return "needs_reconnecting";
  if (statuses.includes("connected")) return "connected";
  return "not_connected";
}

/**
 * Resolve calendar connection state. NeetoCal List calendar connections
 * (`GET /calendar-connections`) is authoritative when a row matches the
 * instructor email, per provider, surfacing needs_reconnecting explicitly.
 * Only when no authoritative row matches do we fall back to the interim
 * `available_calendars` / count signal (empty = not connected; never infer
 * connected from an empty list) and finally provider metadata.
 */
export function resolveNeetoCalCalendarConnection(
  instructor: NeetoCalInstructorStatusInput
): NeetoCalCalendarConnection {
  const authoritative = findMatchingCalendarConnection(instructor);
  if (authoritative) {
    return {
      state: resolveAuthoritativeConnectionState(
        authoritative,
        instructor.neetoCalendarProvider
      ),
      availableCalendarCount: null,
      source: "calendar_connections",
    };
  }

  let availableCalendarCount: number | null = null;
  let source: NeetoCalCalendarConnection["source"] = "none";

  if (Array.isArray(instructor.availableCalendars)) {
    availableCalendarCount = instructor.availableCalendars.filter((entry) =>
      typeof entry === "string"
        ? entry.trim().length > 0
        : entry !== null && entry !== undefined
    ).length;
    source = "available_calendars";
  } else if (
    typeof instructor.availableCalendarCount === "number" &&
    Number.isFinite(instructor.availableCalendarCount)
  ) {
    availableCalendarCount = Math.max(
      0,
      Math.floor(instructor.availableCalendarCount)
    );
    source = "available_calendar_count";
  }

  if (availableCalendarCount !== null) {
    return {
      state: availableCalendarCount > 0 ? "connected" : "not_connected",
      availableCalendarCount,
      source,
    };
  }

  if (instructor.neetoCalendarProvider === "none") {
    return {
      state: "not_connected",
      availableCalendarCount: null,
      source: "neeto_calendar_provider",
    };
  }
  if (instructor.neetoCalendarProvider) {
    return {
      state: "connected",
      availableCalendarCount: null,
      source: "neeto_calendar_provider",
    };
  }
  return {
    state: "unknown",
    availableCalendarCount: null,
    source: "none",
  };
}

export type NeetoCalReadinessStatus = "pass" | "missing" | "warning";

export type NeetoCalReadinessItem = {
  key: string;
  label: string;
  status: NeetoCalReadinessStatus;
  detail: string | null;
};

export type NeetoCalSyncStatusCardModel = {
  role: NeetoCalRole;
  subjectLabel: string | null;
  status: NeetoCalSyncStatus;
  badgeLabel: string;
  title: string;
  description: string;
  dryRunOnly: boolean;
  vendorWritesEnabled: boolean;
  readiness: NeetoCalReadinessItem[];
  lastSyncedAt: number | null;
  error: string | null;
  teamMemberId: string | null;
  meetingSid: string | null;
};

export function hasConfiguredWorkingHours(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return Object.keys(value as Record<string, unknown>).length > 0;
}

function hasText(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function buildReadiness(
  flags: NeetoCalStatusFlags,
  instructor: NeetoCalInstructorStatusInput
): NeetoCalReadinessItem[] {
  const emailReady = hasText(instructor.email);
  const configReady = flags.apiConfigured && flags.templateConfigured;
  const hasHours = Boolean(instructor.hasWorkingHours);
  const hasTimeZone = hasText(instructor.timeZone);
  const availabilityReady = hasTimeZone && hasHours;
  const calendarConnection = resolveNeetoCalCalendarConnection(instructor);

  return [
    {
      key: "email",
      label: "Instructor email on file",
      status: emailReady ? "pass" : "missing",
      detail: emailReady ? null : "An explicit instructor email is required before provisioning.",
    },
    {
      key: "config",
      label: "NeetoCal workspace and template configured",
      status: configReady ? "pass" : "missing",
      detail: configReady
        ? null
        : "Set the NeetoCal subdomain, API key, and template id on the server.",
    },
    {
      key: "team_member",
      label: "NeetoCal team member linked",
      status: hasText(instructor.neetoTeamMemberId) ? "pass" : "missing",
      detail: null,
    },
    {
      key: "meeting",
      label: "Scheduling link linked",
      status: hasText(instructor.neetoMeetingSid) ? "pass" : "missing",
      detail: null,
    },
    {
      key: "availability",
      label: "Timezone and working hours set",
      status: availabilityReady ? "pass" : hasTimeZone || hasHours ? "warning" : "missing",
      detail:
        availabilityReady || (!hasTimeZone && !hasHours)
          ? null
          : "Both a timezone and at least one working-hours interval are needed.",
    },
    {
      key: "calendar",
      label: "External calendar connected in NeetoCal",
      status:
        calendarConnection.state === "connected"
          ? "pass"
          : calendarConnection.state === "needs_reconnecting" ||
              calendarConnection.state === "not_connected"
            ? "warning"
            : "missing",
      detail:
        calendarConnection.state === "connected"
          ? null
          : calendarConnection.state === "needs_reconnecting"
            ? "NeetoCal List calendar connections reports needs_reconnecting for this provider. NeetoCal hosts Google OAuth, emails the instructor when a connection breaks, and stores no Google tokens in Huckleberry; reconnect in NeetoCal."
            : calendarConnection.state === "not_connected"
              ? calendarConnection.source === "calendar_connections"
                ? "NeetoCal List calendar connections reports not_connected for this provider. NeetoCal hosts Google OAuth, stores no tokens in Huckleberry, and emails the instructor when a connection breaks."
                : "NeetoCal available_calendars is empty — no calendar is connected. NeetoCal hosts Google OAuth, stores no tokens in Huckleberry, and emails the instructor when a connection breaks."
              : "Calendar connection status is unknown until NeetoCal List calendar connections or available_calendars is read.",
    },
  ];
}

export function buildNeetoCalSyncStatusCardModel(args: {
  role: NeetoCalRole;
  flags: NeetoCalStatusFlags;
  instructor: NeetoCalInstructorStatusInput;
  subjectLabel?: string | null;
}): NeetoCalSyncStatusCardModel {
  const { role, flags, instructor } = args;
  const readiness = buildReadiness(flags, instructor);
  const calendarConnection = resolveNeetoCalCalendarConnection(instructor);
  const syncOff = !flags.envEnabled || !flags.syncEnabled;
  const notConfigured = !flags.apiConfigured || !flags.templateConfigured;

  let status: NeetoCalSyncStatus;
  if (syncOff) status = "disabled";
  else if (notConfigured) status = "unconfigured";
  else if (instructor.neetoSyncState === "failed") status = "failed";
  else if (calendarConnection.state === "needs_reconnecting")
    status = "needs_reconnecting";
  else if (
    calendarConnection.state === "not_connected" ||
    (calendarConnection.source !== "calendar_connections" &&
      instructor.neetoSyncState === "disconnected")
  )
    status = "disconnected";
  else if (
    hasText(instructor.neetoTeamMemberId) &&
    hasText(instructor.neetoMeetingSid) &&
    instructor.neetoSyncState === "ready" &&
    calendarConnection.state === "connected"
  )
    status = "ready";
  else status = "pending";

  const badgeLabel: Record<NeetoCalSyncStatus, string> = {
    disabled: "Disabled",
    unconfigured: "Not configured",
    pending: "Pending",
    ready: "Ready",
    failed: "Failed",
    disconnected: "Disconnected",
    needs_reconnecting: "Needs reconnecting",
  };

  const copy: Record<
    NeetoCalSyncStatus,
    { title: string; description: string }
  > = {
    disabled: {
      title: "NeetoCal calendar sync is off",
      description:
        role === "instructor"
          ? "NeetoCal sync is not enabled in this environment. Your existing calendar connection is unchanged."
          : "NeetoCal sync is disabled in this environment. Only read-only readiness is shown; no vendor calls or writes are made.",
    },
    unconfigured: {
      title: "NeetoCal configuration is incomplete",
      description:
        "NeetoCal sync is enabled but the server workspace configuration is incomplete. No vendor calls are made until it is configured.",
    },
    pending: {
      title: "NeetoCal provisioning pending",
      description:
        "This instructor still needs NeetoCal provisioning or a sync diff. P1 dry-run never writes to the vendor.",
    },
    ready: {
      title: "NeetoCal provisioning recorded as ready",
      description:
        "The stored NeetoCal linkage is marked ready. P1 dry-run still performs no vendor writes.",
    },
    failed: {
      title: "NeetoCal sync failed",
      description:
        "The last recorded sync failed. Review the error below and re-run the dry-run diff before retrying.",
    },
    disconnected: {
      title: "Calendar disconnected in NeetoCal",
      description:
        role === "instructor"
          ? "NeetoCal reports no connected calendar (List calendar connections not_connected or empty available_calendars). NeetoCal hosts Google OAuth and emails you when a connection breaks; Huckleberry never stores Google tokens. Only pushed working hours would be used until reconnected."
          : "The instructor has no connected NeetoCal calendar (List calendar connections not_connected or empty available_calendars). NeetoCal hosts OAuth and emails the instructor on broken connections; Huckleberry stores no Google tokens. Slots depend on pushed availability only.",
    },
    needs_reconnecting: {
      title: "Calendar needs reconnecting in NeetoCal",
      description:
        role === "instructor"
          ? "NeetoCal List calendar connections reports needs_reconnecting for your calendar. NeetoCal hosts Google OAuth and emails you when a connection breaks; reconnect in NeetoCal. Huckleberry stores no Google tokens."
          : "NeetoCal List calendar connections reports needs_reconnecting for this instructor's calendar. NeetoCal hosts OAuth and emails the instructor on broken connections; reconnect in NeetoCal. Huckleberry stores no Google tokens.",
    },
  };

  return {
    role,
    subjectLabel: args.subjectLabel ?? null,
    status,
    badgeLabel: badgeLabel[status],
    title: copy[status].title,
    description: copy[status].description,
    // Hard-coded true in the P1 dry-run slice: no execution path writes to the
    // vendor yet. Keep this false-safe if live execution is added later.
    dryRunOnly: true,
    vendorWritesEnabled: false,
    readiness,
    lastSyncedAt: instructor.neetoSyncedAt ?? null,
    error: instructor.neetoSyncError?.trim() || null,
    teamMemberId: role === "admin" ? (instructor.neetoTeamMemberId ?? null) : null,
    meetingSid: role === "admin" ? (instructor.neetoMeetingSid ?? null) : null,
  };
}
