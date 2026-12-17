/**
 * Pure status-card view models for the NeetoCal P1 dry-run card.
 *
 * No secrets, API keys, webhook secrets, or raw config values are accepted or
 * returned here — only presence booleans and sanitized sync metadata.
 */

export type NeetoCalSyncState = "pending" | "ready" | "failed" | "disconnected";

export type NeetoCalSyncStatus =
  | "disabled"
  | "unconfigured"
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
  neetoSyncState?: NeetoCalSyncState | null;
  neetoSyncError?: string | null;
  neetoSyncedAt?: number | null;
};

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
  const provider = instructor.neetoCalendarProvider ?? null;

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
      status: provider && provider !== "none" ? "pass" : provider === "none" ? "warning" : "missing",
      detail:
        provider === "none"
          ? "No calendar provider is connected. Slots depend on pushed availability only."
          : null,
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
  const syncOff = !flags.envEnabled || !flags.syncEnabled;
  const notConfigured = !flags.apiConfigured || !flags.templateConfigured;

  let status: NeetoCalSyncStatus;
  if (syncOff) status = "disabled";
  else if (notConfigured) status = "unconfigured";
  else if (instructor.neetoSyncState === "failed") status = "failed";
  else if (
    instructor.neetoCalendarProvider === "none" ||
    instructor.neetoSyncState === "disconnected"
  )
    status = "disconnected";
  else if (
    hasText(instructor.neetoTeamMemberId) &&
    hasText(instructor.neetoMeetingSid) &&
    instructor.neetoSyncState === "ready"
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
          ? "No external calendar is connected in NeetoCal. Only pushed working hours would be used."
          : "The instructor has no connected NeetoCal calendar provider. Slots depend on pushed availability only.",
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
