import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NEETOCAL_CALENDAR_CONNECTIONS_DEFAULT_PAGE_SIZE,
  NEETOCAL_CALENDAR_CONNECTIONS_MAX_EMAILS,
  NEETOCAL_CALENDAR_CONNECTIONS_PATH,
  buildCalendarConnectionsQuery,
  listNeetoCalCalendarConnections,
  listNeetoCalCalendarConnectionsForEmails,
  normalizeCalendarConnectionEmails,
  parseNeetoCalCalendarConnectionsResponse,
} from "./calendarConnections";

const mockFetch = vi.fn();

const validResponse = {
  calendar_connections: [
    {
      name: "Synthetic Instructor",
      email: "instructor@example.com",
      google_calendar: "connected",
      outlook: "needs_reconnecting",
      icloud: "not_connected",
      access_token: "must-not-be-returned",
    },
  ],
  pagination: {
    total_records: 1,
    total_pages: 1,
    current_page_number: 1,
    page_size: 30,
  },
  ignored_extra_field: "must-not-be-returned",
};

describe("NeetoCal List calendar connections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", mockFetch);
    vi.stubEnv("NEETOCAL_SUBDOMAIN", "example");
    vi.stubEnv("NEETOCAL_API_KEY", "test_key");
    vi.stubEnv("NEETOCAL_WEBHOOK_SECRET", "whsec_test");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("builds bounded emails[] query with pagination defaults", () => {
    expect(buildCalendarConnectionsQuery()).toEqual({
      page_number: 1,
      page_size: NEETOCAL_CALENDAR_CONNECTIONS_DEFAULT_PAGE_SIZE,
    });
    expect(
      buildCalendarConnectionsQuery({
        emails: [" Student@Example.com ", "student@example.com", "second@example.com"],
        pageNumber: 2,
        pageSize: 10,
      })
    ).toEqual({
      "emails[]": ["student@example.com", "second@example.com"],
      page_number: 2,
      page_size: 10,
    });
    expect(NEETOCAL_CALENDAR_CONNECTIONS_MAX_EMAILS).toBe(50);
    expect(() => buildCalendarConnectionsQuery({ pageNumber: 0 })).toThrow(
      /pageNumber/
    );
    expect(() => buildCalendarConnectionsQuery({ pageSize: 1.5 })).toThrow(
      /pageSize/
    );
  });

  it("rejects more than 50 emails or malformed emails without echoing values", () => {
    const tooMany = Array.from(
      { length: 51 },
      (_, index) => `synthetic-${index}@example.com`
    );
    expect(() => normalizeCalendarConnectionEmails(tooMany)).toThrow(
      /at most 50/
    );
    expect(() =>
      normalizeCalendarConnectionEmails(["not-an-email"])
    ).toThrow(/invalid address/);
    try {
      normalizeCalendarConnectionEmails(["sensitive-looking-value"]);
    } catch (error) {
      expect(String(error)).not.toContain("sensitive-looking-value");
    }
    expect(() =>
      normalizeCalendarConnectionEmails(["a@example.com", 123 as unknown as string])
    ).toThrow(/only strings/);
  });

  it("parses only the documented response fields and statuses", () => {
    expect(parseNeetoCalCalendarConnectionsResponse(validResponse)).toEqual({
      calendar_connections: [
        {
          name: "Synthetic Instructor",
          email: "instructor@example.com",
          google_calendar: "connected",
          outlook: "needs_reconnecting",
          icloud: "not_connected",
        },
      ],
      pagination: {
        total_records: 1,
        total_pages: 1,
        current_page_number: 1,
        page_size: 30,
      },
    });
    const serialized = JSON.stringify(
      parseNeetoCalCalendarConnectionsResponse(validResponse)
    );
    expect(serialized).not.toContain("access_token");
    expect(serialized).not.toContain("must-not-be-returned");
    expect(serialized).not.toContain("ignored_extra_field");

    expect(() =>
      parseNeetoCalCalendarConnectionsResponse({
        ...validResponse,
        calendar_connections: [
          {
            ...validResponse.calendar_connections[0],
            google_calendar: "sensitive-status-value",
          },
        ],
      })
    ).toThrow(/google_calendar/);
    try {
      parseNeetoCalCalendarConnectionsResponse({
        ...validResponse,
        calendar_connections: [
          { ...validResponse.calendar_connections[0], outlook: "bad" },
        ],
      });
    } catch (error) {
      expect(String(error)).not.toContain("bad");
    }
    expect(() =>
      parseNeetoCalCalendarConnectionsResponse({
        ...validResponse,
        pagination: { ...validResponse.pagination, page_size: 0 },
      })
    ).toThrow(/page_size/);
    expect(() =>
      parseNeetoCalCalendarConnectionsResponse({ ...validResponse, pagination: null })
    ).toThrow(/pagination/);
  });

  it("calls GET /calendar-connections with repeated emails[] params and header", async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify(validResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const result = await listNeetoCalCalendarConnections({
      emails: ["instructor@example.com", "second@example.com"],
      pageNumber: 1,
      pageSize: 30,
    });
    expect(result.calendar_connections[0]).toMatchObject({
      google_calendar: "connected",
      outlook: "needs_reconnecting",
      icloud: "not_connected",
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [urlString, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const url = new URL(urlString);
    expect(url.pathname).toBe(`/api/external/v2${NEETOCAL_CALENDAR_CONNECTIONS_PATH}`);
    expect(url.searchParams.getAll("emails[]")).toEqual([
      "instructor@example.com",
      "second@example.com",
    ]);
    expect(url.searchParams.get("page_number")).toBe("1");
    expect(url.searchParams.get("page_size")).toBe("30");
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({ "X-Api-Key": "test_key" });
  });

  it("supports a single short attempt for status-surface lookups", async () => {
    mockFetch.mockRejectedValue(new TypeError("network down"));
    await expect(
      listNeetoCalCalendarConnections({
        emails: ["instructor@example.com"],
        timeoutMs: 1500,
        maxAttempts: 1,
      })
    ).rejects.toThrow(/network error/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects an oversized emails filter before any network call", async () => {
    const tooMany = Array.from(
      { length: 51 },
      (_, index) => `synthetic-${index}@example.com`
    );
    await expect(
      listNeetoCalCalendarConnections({ emails: tooMany })
    ).rejects.toThrow(/at most 50/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("walks bounded pages for status surfaces", async () => {
    mockFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ...validResponse,
            pagination: {
              total_records: 2,
              total_pages: 2,
              current_page_number: 1,
              page_size: 30,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            calendar_connections: [
              {
                name: "Second Synthetic",
                email: "second@example.com",
                google_calendar: "not_connected",
                outlook: "not_connected",
                icloud: "connected",
              },
            ],
            pagination: {
              total_records: 2,
              total_pages: 2,
              current_page_number: 2,
              page_size: 30,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const connections = await listNeetoCalCalendarConnectionsForEmails([
      "instructor@example.com",
      "second@example.com",
    ]);
    expect(connections).toHaveLength(2);
    expect(connections[1]).toMatchObject({
      email: "second@example.com",
      icloud: "connected",
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const secondUrl = new URL(mockFetch.mock.calls[1][0] as string);
    expect(secondUrl.searchParams.get("page_number")).toBe("2");

    mockFetch.mockClear();
    expect(await listNeetoCalCalendarConnectionsForEmails([])).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
