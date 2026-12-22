/**
 * Pure Convex → NeetoCal projection mappers (P1 scaffold).
 *
 * B2: Convex is authoritative. These functions only translate the settings
 * Convex already owns into the vendor's documented request shapes. They make
 * no network calls and are safe to unit-test without an account.
 *
 * Shapes come from the NeetoCal v2 docs:
 *   - POST /availabilities  (periods + overrides)
 *   - PATCH /meetings/{sid} (buffers, lead time, schedulable range)
 *
 * Anything the docs do not support is intentionally omitted rather than
 * guessed. Verify the real response in the P0 spike before enabling writes.
 */

import {
  buildNeetoCalCutoffPayload,
  type NeetoCalCutoffPayload,
} from "./session-change-cutoff";

export type WorkingHoursInterval = { start: string; end: string };
export type WorkingHours = Partial<
  Record<0 | 1 | 2 | 3 | 4 | 5 | 6, WorkingHoursInterval[]>
>;

export type BlockedDateRange = {
  start: string;
  end: string;
  label?: string;
};

export type SchedulingSettings = {
  timeZone?: string | null;
  workingHours?: WorkingHours | null;
  duration?: number | null;
  bufferMinutesBetweenSessions?: number | null;
  minBookingLeadMinutes?: number | null;
  maxBookingAdvanceDays?: number | null;
  blockedDateRanges?: BlockedDateRange[] | null;
};

export type NeetoAvailabilityPeriod = {
  wday: string;
  start_time: string;
  end_time: string;
};

export type NeetoAvailabilityOverride = {
  date: string;
  periods: Array<{ start_time: string; end_time: string }>;
};

export type NeetoAvailabilityPayload = {
  email: string;
  name: string;
  time_zone?: string;
  periods: NeetoAvailabilityPeriod[];
  overrides?: NeetoAvailabilityOverride[];
};

/**
 * Link-settings payload for PATCH /meetings/{meeting_sid}. Vendor docs
 * (2026-12-22) support `cancellation_lead_time` / `rescheduling_lead_time`
 * (integer minutes, min 0) here and on PATCH /meeting-templates/{id}; we
 * configure 720 minutes for both. API cancellations still bypass cutoff, so
 * Huckleberry keeps enforcing the 12h cutoff before any vendor call.
 */
export type NeetoLinkSettingsPayload = NeetoCalCutoffPayload & {
  duration?: number;
  before_buffer_time?: number;
  after_buffer_time?: number;
  lead_time?: number;
  is_lead_time_in_business_days?: boolean;
  schedulable_range_type?:
    | "indefinite"
    | "number_of_days_into_the_future"
    | "number_of_business_days_into_the_future"
    | "date_range";
  number_of_schedulable_days_into_the_future?: number;
};

/**
 * Vendor-confirmed NeetoCal link/template defaults (Sagar Anadkat,
 * 2026-12-21). Set the same values on the meeting template too; template_id
 * propagates to new links. Convex settings may override valid per-instructor
 * values, but unset/invalid fields fall back to these vendor defaults instead
 * of being omitted.
 *
 * cancellation_lead_time / rescheduling_lead_time are writable through
 * PATCH `/meetings/{meeting_sid}` and PATCH `/meeting-templates/{id}` as of
 * 2026-12-22; both default to 720 minutes (12h). API cancellations still
 * bypass cutoff, so the 12h Huckleberry cutoff gate remains mandatory before
 * API calls.
 */
export const NEETOCAL_LINK_SETTING_DEFAULTS = Object.freeze({
  ...buildNeetoCalCutoffPayload(),
  duration: 60,
  after_buffer_time: 15,
  lead_time: 1440,
  is_lead_time_in_business_days: false,
  schedulable_range_type: "number_of_days_into_the_future" as const,
  number_of_schedulable_days_into_the_future: 30,
});

const WEEKDAYS: Record<0 | 1 | 2 | 3 | 4 | 5 | 6, string> = {
  0: "sunday",
  1: "monday",
  2: "tuesday",
  3: "wednesday",
  4: "thursday",
  5: "friday",
  6: "saturday",
};

const MAX_BLOCKED_RANGE_DAYS = 366;

function parseHHMM(value: string): { hours: number; minutes: number } | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return { hours, minutes };
}

/** "09:00" → "09:00 AM"; "00:00" → "12:00 AM"; "23:59" → "11:59 PM". */
export function toVendorTime(value: string): string {
  const parsed = parseHHMM(value);
  if (!parsed) {
    throw new RangeError(`Invalid HH:MM time: ${value}`);
  }
  const { hours, minutes } = parsed;
  const suffix = hours >= 12 ? "PM" : "AM";
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${String(hour12).padStart(2, "0")}:${String(minutes).padStart(2, "0")} ${suffix}`;
}

function parseDateOnly(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new RangeError(`Invalid date: ${value}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new RangeError(`Invalid date: ${value}`);
  }
  return date;
}

function toDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Expands Convex working hours into vendor weekly periods. Empty days are
 * omitted; the vendor treats omitted days as unavailable.
 */
export function mapWorkingHoursToPeriods(
  workingHours: WorkingHours | null | undefined
): NeetoAvailabilityPeriod[] {
  if (!workingHours) return [];

  const periods: NeetoAvailabilityPeriod[] = [];
  for (const key of [0, 1, 2, 3, 4, 5, 6] as const) {
    const intervals = workingHours[key] ?? [];
    for (const interval of intervals) {
      if (!interval?.start || !interval?.end) continue;
      const start = parseHHMM(interval.start);
      const end = parseHHMM(interval.end);
      if (!start || !end) continue;
      if (start.hours * 60 + start.minutes >= end.hours * 60 + end.minutes) {
        continue;
      }
      periods.push({
        wday: WEEKDAYS[key],
        start_time: toVendorTime(interval.start),
        end_time: toVendorTime(interval.end),
      });
    }
  }
  return periods;
}

/**
 * Expands blocked date ranges into all-day vendor overrides (`periods: []`).
 * A range longer than a year is rejected rather than generating an unbounded
 * payload.
 */
export function mapBlockedRangesToOverrides(
  ranges: BlockedDateRange[] | null | undefined
): NeetoAvailabilityOverride[] {
  if (!ranges?.length) return [];

  const overrides: NeetoAvailabilityOverride[] = [];
  for (const range of ranges) {
    if (!range?.start || !range?.end) continue;
    const start = parseDateOnly(range.start);
    const end = parseDateOnly(range.end);
    if (end < start) continue;

    const dayCount =
      Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;
    if (dayCount > MAX_BLOCKED_RANGE_DAYS) {
      throw new RangeError(
        `Blocked range ${range.start}..${range.end} exceeds ${MAX_BLOCKED_RANGE_DAYS} days`
      );
    }

    for (let i = 0; i < dayCount; i++) {
      const date = new Date(start.getTime() + i * 86_400_000);
      overrides.push({ date: toDateOnly(date), periods: [] });
    }
  }

  // The vendor accepts a list; de-duplicate overlapping ranges.
  const seen = new Set<string>();
  return overrides.filter((override) => {
    if (seen.has(override.date)) return false;
    seen.add(override.date);
    return true;
  });
}

export function mapSchedulingSettingsToLinkSettings(
  settings: SchedulingSettings
): NeetoLinkSettingsPayload {
  const payload: NeetoLinkSettingsPayload = {
    ...NEETOCAL_LINK_SETTING_DEFAULTS,
  };

  if (
    typeof settings.duration === "number" &&
    Number.isFinite(settings.duration) &&
    settings.duration > 0
  ) {
    payload.duration = settings.duration;
  }

  // `bufferMinutesBetweenSessions` is a gap after a session. Setting only the
  // after-buffer avoids doubling the gap around every meeting.
  if (
    typeof settings.bufferMinutesBetweenSessions === "number" &&
    Number.isFinite(settings.bufferMinutesBetweenSessions) &&
    settings.bufferMinutesBetweenSessions >= 0
  ) {
    payload.after_buffer_time = settings.bufferMinutesBetweenSessions;
  }

  if (
    typeof settings.minBookingLeadMinutes === "number" &&
    Number.isFinite(settings.minBookingLeadMinutes) &&
    settings.minBookingLeadMinutes >= 0
  ) {
    payload.lead_time = settings.minBookingLeadMinutes;
    payload.is_lead_time_in_business_days = false;
  }

  if (
    typeof settings.maxBookingAdvanceDays === "number" &&
    Number.isFinite(settings.maxBookingAdvanceDays) &&
    settings.maxBookingAdvanceDays > 0
  ) {
    payload.schedulable_range_type = "number_of_days_into_the_future";
    payload.number_of_schedulable_days_into_the_future =
      settings.maxBookingAdvanceDays;
  }

  return payload;
}

export function mapInstructorToAvailabilityPayload(args: {
  email: string;
  name?: string | null;
  timeZone?: string | null;
  workingHours?: WorkingHours | null;
  blockedDateRanges?: BlockedDateRange[] | null;
}): NeetoAvailabilityPayload {
  const email = args.email.trim();
  if (!email) throw new RangeError("Instructor email is required");

  const payload: NeetoAvailabilityPayload = {
    email,
    name: "Working hours",
    periods: mapWorkingHoursToPeriods(args.workingHours),
  };

  if (args.timeZone) payload.time_zone = args.timeZone;

  const overrides = mapBlockedRangesToOverrides(args.blockedDateRanges);
  if (overrides.length > 0) payload.overrides = overrides;

  return payload;
}
