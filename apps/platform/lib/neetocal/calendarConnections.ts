import { neetoFetch } from "./client";

/**
 * Pure parser + GET wrapper for NeetoCal List calendar connections.
 *
 * Vendor API docs (apidocs.neetocal.com/api/calendar-connections/list,
 * verified 2026-12-22):
 *   GET /calendar-connections
 *   Base: https://{subdomain}.neetocal.com/api/external/v2
 *   Header: X-Api-Key
 *   Optional query: emails[] (at most 50, repeated once per email),
 *   page_number (1-based, default 1), page_size (default 30).
 *
 * Response:
 *   { calendar_connections: [{ name, email, google_calendar, outlook, icloud }],
 *     pagination: { total_records, total_pages, current_page_number, page_size } }
 *
 * Each provider value is exactly `connected | needs_reconnecting |
 * not_connected`. No Google tokens or OAuth secrets are returned or stored;
 * NeetoCal hosts OAuth. This module never logs emails or API keys.
 */

export const NEETOCAL_CALENDAR_CONNECTIONS_PATH = "/calendar-connections";
export const NEETOCAL_CALENDAR_CONNECTIONS_MAX_EMAILS = 50;
export const NEETOCAL_CALENDAR_CONNECTIONS_DEFAULT_PAGE_SIZE = 30;
export const NEETOCAL_CALENDAR_CONNECTIONS_MAX_PAGES = 20;

export const NEETOCAL_CALENDAR_CONNECTION_STATUSES = [
  "connected",
  "needs_reconnecting",
  "not_connected",
] as const;

export type NeetoCalCalendarConnectionStatus =
  (typeof NEETOCAL_CALENDAR_CONNECTION_STATUSES)[number];

export type NeetoCalCalendarConnection = {
  name: string;
  email: string;
  google_calendar: NeetoCalCalendarConnectionStatus;
  outlook: NeetoCalCalendarConnectionStatus;
  icloud: NeetoCalCalendarConnectionStatus;
};

export type NeetoCalCalendarConnectionsPagination = {
  total_records: number;
  total_pages: number;
  current_page_number: number;
  page_size: number;
};

export type NeetoCalCalendarConnectionsResponse = {
  calendar_connections: NeetoCalCalendarConnection[];
  pagination: NeetoCalCalendarConnectionsPagination;
};

export type NeetoCalCalendarConnectionQuery = {
  "emails[]"?: string[];
  page_number: number;
  page_size: number;
};

export type ListNeetoCalCalendarConnectionsArgs = {
  emails?: readonly string[];
  pageNumber?: number;
  pageSize?: number;
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STATUS_SET = new Set<string>(NEETOCAL_CALENDAR_CONNECTION_STATUSES);

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive integer`);
  }
  return value;
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
  return value;
}

function parseConnectionStatus(
  value: unknown,
  field: string,
  index: number
): NeetoCalCalendarConnectionStatus {
  if (typeof value !== "string" || !STATUS_SET.has(value)) {
    throw new RangeError(
      `NeetoCal calendar_connections[${index}].${field} must be connected, needs_reconnecting, or not_connected`
    );
  }
  return value as NeetoCalCalendarConnectionStatus;
}

/**
 * Validates and normalizes an `emails[]` query filter. At most 50 unique
 * addresses are allowed; emails are trimmed, lowercased, and deduplicated
 * preserving first-seen order. Error messages never echo an address.
 */
export function normalizeCalendarConnectionEmails(
  emails: readonly string[] | null | undefined
): string[] {
  if (!emails) return [];
  if (emails.length > NEETOCAL_CALENDAR_CONNECTIONS_MAX_EMAILS) {
    throw new RangeError(
      `NeetoCal calendar connections emails filter supports at most ${NEETOCAL_CALENDAR_CONNECTIONS_MAX_EMAILS} addresses`
    );
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of emails) {
    if (typeof raw !== "string") {
      throw new RangeError("NeetoCal calendar connections emails filter must contain only strings");
    }
    const email = raw.trim().toLowerCase();
    if (!email || !EMAIL_PATTERN.test(email)) {
      throw new RangeError("NeetoCal calendar connections emails filter contains an invalid address");
    }
    if (seen.has(email)) continue;
    seen.add(email);
    normalized.push(email);
  }
  if (normalized.length > NEETOCAL_CALENDAR_CONNECTIONS_MAX_EMAILS) {
    throw new RangeError(
      `NeetoCal calendar connections emails filter supports at most ${NEETOCAL_CALENDAR_CONNECTIONS_MAX_EMAILS} addresses`
    );
  }
  return normalized;
}

export function buildCalendarConnectionsQuery(
  args: ListNeetoCalCalendarConnectionsArgs = {}
): NeetoCalCalendarConnectionQuery {
  const pageNumber = assertPositiveInteger(args.pageNumber ?? 1, "pageNumber");
  const pageSize = assertPositiveInteger(
    args.pageSize ?? NEETOCAL_CALENDAR_CONNECTIONS_DEFAULT_PAGE_SIZE,
    "pageSize"
  );
  const emails = normalizeCalendarConnectionEmails(args.emails);
  return {
    ...(emails.length > 0 ? { "emails[]": emails } : {}),
    page_number: pageNumber,
    page_size: pageSize,
  };
}

/**
 * Pure response parser using only the documented fields. Unknown extra fields
 * are ignored, and malformed payloads fail fast without echoing values.
 */
export function parseNeetoCalCalendarConnectionsResponse(
  raw: unknown
): NeetoCalCalendarConnectionsResponse {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RangeError("NeetoCal calendar connections response must be an object");
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.calendar_connections)) {
    throw new RangeError("NeetoCal calendar_connections must be an array");
  }
  const calendar_connections = record.calendar_connections.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RangeError(`NeetoCal calendar_connections[${index}] must be an object`);
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.name !== "string") {
      throw new RangeError(`NeetoCal calendar_connections[${index}].name must be a string`);
    }
    if (typeof item.email !== "string" || !item.email.trim()) {
      throw new RangeError(`NeetoCal calendar_connections[${index}].email must be a non-empty string`);
    }
    return {
      name: item.name,
      email: item.email,
      google_calendar: parseConnectionStatus(
        item.google_calendar,
        "google_calendar",
        index
      ),
      outlook: parseConnectionStatus(item.outlook, "outlook", index),
      icloud: parseConnectionStatus(item.icloud, "icloud", index),
    };
  });

  if (
    record.pagination === null ||
    typeof record.pagination !== "object" ||
    Array.isArray(record.pagination)
  ) {
    throw new RangeError("NeetoCal calendar connections pagination must be an object");
  }
  const pagination = record.pagination as Record<string, unknown>;
  const total_records = assertNonNegativeInteger(
    pagination.total_records as number,
    "pagination.total_records"
  );
  const total_pages = assertNonNegativeInteger(
    pagination.total_pages as number,
    "pagination.total_pages"
  );
  const current_page_number = assertPositiveInteger(
    pagination.current_page_number as number,
    "pagination.current_page_number"
  );
  const page_size = assertPositiveInteger(
    pagination.page_size as number,
    "pagination.page_size"
  );

  return {
    calendar_connections,
    pagination: {
      total_records,
      total_pages,
      current_page_number,
      page_size,
    },
  };
}

/**
 * Read one page of NeetoCal calendar connections (GET only). Never logs or
 * returns API keys, tokens, or raw extra fields.
 */
export async function listNeetoCalCalendarConnections(
  args: ListNeetoCalCalendarConnectionsArgs = {}
): Promise<NeetoCalCalendarConnectionsResponse> {
  const query = buildCalendarConnectionsQuery(args);
  const raw = await neetoFetch<unknown>(NEETOCAL_CALENDAR_CONNECTIONS_PATH, {
    method: "GET",
    query,
  });
  return parseNeetoCalCalendarConnectionsResponse(raw);
}

/**
 * Bounded pagination helper for status surfaces: walks all pages for the
 * requested emails (<=50). Fails on a pagination safety-bound violation
 * rather than looping indefinitely.
 */
export async function listNeetoCalCalendarConnectionsForEmails(
  emails: readonly string[]
): Promise<NeetoCalCalendarConnection[]> {
  const normalized = normalizeCalendarConnectionEmails(emails);
  if (normalized.length === 0) return [];

  const connections: NeetoCalCalendarConnection[] = [];
  let pageNumber = 1;
  let totalPages = 1;

  do {
    const response = await listNeetoCalCalendarConnections({
      emails: normalized,
      pageNumber,
    });
    connections.push(...response.calendar_connections);
    totalPages = response.pagination.total_pages;
    pageNumber += 1;
    if (pageNumber > NEETOCAL_CALENDAR_CONNECTIONS_MAX_PAGES && pageNumber <= totalPages) {
      throw new RangeError(
        `NeetoCal calendar connections pagination exceeded ${NEETOCAL_CALENDAR_CONNECTIONS_MAX_PAGES} pages`
      );
    }
  } while (pageNumber <= totalPages);

  return connections;
}
