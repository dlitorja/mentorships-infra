import { z } from "zod";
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
/** Short per-page budget for status-surface reads (one attempt, 1.5s max). */
export const NEETOCAL_STATUS_LOOKUP_TIMEOUT_MS = 1_500;
export const NEETOCAL_STATUS_LOOKUP_MAX_ATTEMPTS = 1;

export const NEETOCAL_CALENDAR_CONNECTION_STATUSES = [
  "connected",
  "needs_reconnecting",
  "not_connected",
] as const;

export const neetoCalCalendarConnectionStatusSchema = z.enum([
  "connected",
  "needs_reconnecting",
  "not_connected",
]);

export const neetoCalCalendarConnectionSchema = z.object({
  name: z.string(),
  email: z
    .string()
    .refine((value) => value.trim().length > 0, "email must be non-empty"),
  google_calendar: neetoCalCalendarConnectionStatusSchema,
  outlook: neetoCalCalendarConnectionStatusSchema,
  icloud: neetoCalCalendarConnectionStatusSchema,
});

export const neetoCalCalendarConnectionsPaginationSchema = z.object({
  total_records: z.number().int().nonnegative(),
  total_pages: z.number().int().nonnegative(),
  current_page_number: z.number().int().positive(),
  page_size: z.number().int().positive(),
});

export const neetoCalCalendarConnectionsResponseSchema = z.object({
  calendar_connections: z.array(neetoCalCalendarConnectionSchema),
  pagination: neetoCalCalendarConnectionsPaginationSchema,
});

export type NeetoCalCalendarConnectionStatus = z.infer<
  typeof neetoCalCalendarConnectionStatusSchema
>;
export type NeetoCalCalendarConnection = z.infer<
  typeof neetoCalCalendarConnectionSchema
>;
export type NeetoCalCalendarConnectionsPagination = z.infer<
  typeof neetoCalCalendarConnectionsPaginationSchema
>;
export type NeetoCalCalendarConnectionsResponse = z.infer<
  typeof neetoCalCalendarConnectionsResponseSchema
>;

export type NeetoCalCalendarConnectionQuery = {
  "emails[]"?: string[];
  page_number: number;
  page_size: number;
};

export type ListNeetoCalCalendarConnectionsArgs = {
  emails?: readonly string[];
  pageNumber?: number;
  pageSize?: number;
  timeoutMs?: number;
  maxAttempts?: number;
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive integer`);
  }
  return value;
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
 * Zod-validated response parser using only the documented fields. Zod strips
 * unknown extra fields (including any accidental token-bearing fields), and
 * validation errors report issue paths only, never raw values.
 */
export function parseNeetoCalCalendarConnectionsResponse(
  raw: unknown
): NeetoCalCalendarConnectionsResponse {
  const parsed = neetoCalCalendarConnectionsResponseSchema.safeParse(raw);
  if (!parsed.success) {
    const paths = parsed.error.issues
      .map((issue) =>
        issue.path.length > 0 ? issue.path.join(".") : "response"
      )
      .join(", ");
    throw new RangeError(
      `Invalid NeetoCal calendar connections response: ${paths}`
    );
  }
  return parsed.data;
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
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    ...(args.maxAttempts !== undefined ? { maxAttempts: args.maxAttempts } : {}),
  });
  return parseNeetoCalCalendarConnectionsResponse(raw);
}

/**
 * Bounded pagination helper for status surfaces: walks all pages for the
 * requested emails (<=50). Fails on a pagination safety-bound violation
 * rather than looping indefinitely.
 */
export async function listNeetoCalCalendarConnectionsForEmails(
  emails: readonly string[],
  options: { timeoutMs?: number; maxAttempts?: number } = {}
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
      timeoutMs: options.timeoutMs,
      maxAttempts: options.maxAttempts,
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
