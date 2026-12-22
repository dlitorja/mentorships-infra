/**
 * Pure NeetoCal calendar-preferences and busy-status helpers.
 *
 * Vendor-confirmed field names (Sagar Anadkat, 2026-12-21):
 *   - `override_calendars`
 *   - `event_add_calendar_ids`
 *   - `override_conflict_check_calendars`
 *   - `conflict_check_calendar_ids`
 *   - busy statuses: `busy` and `oof`
 *
 * No network calls, no token/secret handling. Huckleberry never receives or
 * stores Google OAuth tokens; NeetoCal hosts the OAuth flow.
 */

export const NEETOCAL_BUSY_STATUSES = ["busy", "oof"] as const;
export type NeetoCalBusyStatus = (typeof NEETOCAL_BUSY_STATUSES)[number];

export type NeetoCalCalendarPreferences = {
  available_calendars?: string[] | null;
  override_calendars?: string[] | null;
  event_add_calendar_ids?: string[] | null;
  override_conflict_check_calendars?: string[] | null;
  conflict_check_calendar_ids?: string[] | null;
};

export type NeetoCalCalendarPreferencesPatch = {
  override_calendars?: string[];
  event_add_calendar_ids?: string[];
  override_conflict_check_calendars?: string[];
  conflict_check_calendar_ids?: string[];
};

export type NeetoCalCalendarPreferencesInput = {
  overrideCalendars?: readonly string[] | null;
  eventAddCalendarIds?: readonly string[] | null;
  overrideConflictCheckCalendars?: readonly string[] | null;
  conflictCheckCalendarIds?: readonly string[] | null;
};

export type ParsedNeetoCalCalendarPreferences = {
  availableCalendars: string[];
  overrideCalendars: string[];
  eventAddCalendarIds: string[];
  overrideConflictCheckCalendars: string[];
  conflictCheckCalendarIds: string[];
  calendarConnected: boolean;
};

function normalizeCalendarIdList(
  value: unknown,
  fieldName: string
): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new RangeError(`${fieldName} must be an array of calendar ids`);
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new RangeError(`${fieldName} must contain only strings`);
    }
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function isNeetoCalBusyStatus(value: unknown): value is NeetoCalBusyStatus {
  return value === "busy" || value === "oof";
}

/**
 * Map Convex/local calendar selection settings to the exact vendor PATCH
 * field names. Empty arrays are preserved (explicit clear); undefined fields
 * are omitted.
 */
export function mapCalendarPreferencesToPatch(
  input: NeetoCalCalendarPreferencesInput
): NeetoCalCalendarPreferencesPatch {
  const patch: NeetoCalCalendarPreferencesPatch = {};

  const overrideCalendars = normalizeCalendarIdList(
    input.overrideCalendars,
    "override_calendars"
  );
  if (overrideCalendars !== undefined) {
    patch.override_calendars = overrideCalendars;
  }

  const eventAddCalendarIds = normalizeCalendarIdList(
    input.eventAddCalendarIds,
    "event_add_calendar_ids"
  );
  if (eventAddCalendarIds !== undefined) {
    patch.event_add_calendar_ids = eventAddCalendarIds;
  }

  const overrideConflictCheckCalendars = normalizeCalendarIdList(
    input.overrideConflictCheckCalendars,
    "override_conflict_check_calendars"
  );
  if (overrideConflictCheckCalendars !== undefined) {
    patch.override_conflict_check_calendars = overrideConflictCheckCalendars;
  }

  const conflictCheckCalendarIds = normalizeCalendarIdList(
    input.conflictCheckCalendarIds,
    "conflict_check_calendar_ids"
  );
  if (conflictCheckCalendarIds !== undefined) {
    patch.conflict_check_calendar_ids = conflictCheckCalendarIds;
  }

  return patch;
}

/**
 * Normalize a calendar-preferences response fixture using the exact vendor
 * field names. An empty `available_calendars` means not connected and is an
 * interim fallback only when no authoritative `GET /calendar-connections`
 * (List calendar connections) row is available; see calendarConnections.ts.
 */
export function parseNeetoCalCalendarPreferences(
  raw: unknown
): ParsedNeetoCalCalendarPreferences {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RangeError("NeetoCal calendar preferences must be an object");
  }
  const record = raw as Record<string, unknown>;
  const availableCalendars =
    normalizeCalendarIdList(record.available_calendars, "available_calendars") ??
    [];
  return {
    availableCalendars,
    overrideCalendars:
      normalizeCalendarIdList(record.override_calendars, "override_calendars") ??
      [],
    eventAddCalendarIds:
      normalizeCalendarIdList(
        record.event_add_calendar_ids,
        "event_add_calendar_ids"
      ) ?? [],
    overrideConflictCheckCalendars:
      normalizeCalendarIdList(
        record.override_conflict_check_calendars,
        "override_conflict_check_calendars"
      ) ?? [],
    conflictCheckCalendarIds:
      normalizeCalendarIdList(
        record.conflict_check_calendar_ids,
        "conflict_check_calendar_ids"
      ) ?? [],
    calendarConnected: availableCalendars.length > 0,
  };
}
