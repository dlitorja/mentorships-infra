import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeRequest } from "tests/unit/api-route-utils";
import { POST } from "./route";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { getGoogleCalendarClient } from "@/lib/google";
import { tasks } from "@trigger.dev/sdk";

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: vi.fn(() => "user_123"),
}));

vi.mock("@/lib/errors", () => ({
  isUnauthorizedError: (error: unknown) =>
    error instanceof Error && error.message.includes("Unauthorized"),
  isArchivedWorkspaceBookingError: () => false,
  getWorkspaceBookingErrorCode: () => null,
}));

vi.mock("@/lib/convex", () => ({
  getAuthenticatedConvexClient: vi.fn(),
}));

vi.mock("@/lib/google", () => ({
  getGoogleCalendarClient: vi.fn(),
}));

vi.mock("@/lib/crypto", () => ({
  decryptInstructorRefreshToken: vi.fn(() => "decrypted_refresh_token"),
}));

vi.mock("@/lib/google-credentials", () => ({
  fetchInstructorGoogleCredentials: vi.fn(async () => ({
    googleRefreshToken: "encrypted_refresh_token",
    googleCalendarId: "primary",
    googleAvailabilityCalendarIds: [],
  })),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(() => ({ userId: "clerk_user_123" })),
  clerkClient: vi.fn(() => ({
    users: {
      getUser: vi.fn(() => ({
        id: "clerk_user_123",
        emailAddresses: [
          { id: "email_1", emailAddress: "student-synthetic@example.test" },
        ],
        primaryEmailAddressId: "email_1",
      })),
    },
  })),
}));

vi.mock("@trigger.dev/sdk", () => ({
  tasks: {
    trigger: vi.fn(),
  },
}));

vi.mock("@/lib/observability", () => ({
  reportError: vi.fn(),
}));

vi.mock("@/lib/neetocal/email-suppression", () => ({
  shouldSendHuckleberryEmail: vi.fn(() => true),
}));

vi.mock("@/lib/utils", () => ({
  withRetries: vi.fn((fn: () => Promise<unknown>) => fn()),
}));

const mockGetConvexClient = vi.mocked(getAuthenticatedConvexClient);
const mockGetGoogleCalendarClient = vi.mocked(getGoogleCalendarClient);
const mockTasksTrigger = vi.mocked(tasks.trigger);

const convexClient = {
  query: vi.fn(),
  mutation: vi.fn(),
};

const calendarClient = {
  freebusy: {
    query: vi.fn(),
  },
  events: {
    insert: vi.fn(),
    delete: vi.fn(),
  },
};

const instructor = {
  _id: "instructor_1",
  name: "Synthetic Instructor",
  email: "instructor-synthetic@example.test",
  timeZone: "UTC",
  googleCalendarId: "primary",
  googleAvailabilityCalendarIds: [],
};

function makeSeriesRequest(): ReturnType<typeof makeRequest> {
  return makeRequest({
    method: "POST",
    url: "https://platform.test/api/bookings/series",
    body: {
      instructorId: "instructor_1",
      start: "2026-12-01T10:00:00Z",
      timezone: "UTC",
      weeks: 3,
      studentName: "Synthetic Student",
    },
  });
}

describe("POST /api/bookings/series rate limiting", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    convexClient.mutation.mockReset();
    mockGetConvexClient.mockResolvedValue(convexClient);
    mockGetGoogleCalendarClient.mockResolvedValue(calendarClient);
    calendarClient.freebusy.query.mockResolvedValue({
      data: { calendars: { primary: { busy: [] } } },
    });
    calendarClient.events.insert.mockResolvedValue({
      data: { id: "google_event" },
    });
    mockTasksTrigger.mockReset();
    mockTasksTrigger.mockResolvedValue({ ok: true });
    convexClient.query.mockResolvedValue(instructor);
  });

  function mockTwoWeeksThenRateLimit(): void {
    let createPendingCalls = 0;
    let confirmCalls = 0;
    convexClient.mutation.mockImplementation(
      async (_api: unknown, args: unknown) => {
        if (typeof args !== "object" || args === null) return null;
        if ("idempotencyKey" in args) {
          createPendingCalls += 1;
          if (createPendingCalls <= 2) {
            return {
              conflict: false,
              bookingId: `booking_${createPendingCalls}`,
            };
          }
          throw Object.assign(new Error("rate limited"), {
            data: {
              code: "RATE_LIMITED",
              limit: "bookingCreateShort",
              retryAfter: 17,
            },
          });
        }
        if ("googleEventId" in args) {
          confirmCalls += 1;
          return {
            _id: `booking_${confirmCalls}`,
            startUtc: 1_900_000_000_000 + confirmCalls,
          };
        }
        return null;
      },
    );
  }

  it("stops at the rate limit, preserves completed weeks, and sends the summary before returning 429", async () => {
    mockTwoWeeksThenRateLimit();

    const response = await POST(makeSeriesRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("17");
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      error: "Too Many Requests",
      code: "RATE_LIMITED",
      retryAfter: 17,
      partial: true,
      created: 2,
      skipped: 0,
      summaryQueued: true,
    });
    expect(calendarClient.events.delete).not.toHaveBeenCalled();
    expect(mockTasksTrigger).toHaveBeenCalledTimes(1);
    expect(mockTasksTrigger).toHaveBeenCalledWith(
      "booking-series-notifications",
      expect.objectContaining({
        timesUtc: [
          new Date("2026-12-01T10:00:00Z").getTime(),
          1_900_000_000_001,
          1_900_000_000_002,
        ],
        skippedCount: 0,
      }),
    );
  });

  it("reports summaryQueued false when the summary trigger fails so the client keeps the fallback", async () => {
    mockTwoWeeksThenRateLimit();
    mockTasksTrigger.mockRejectedValueOnce(new Error("trigger failed"));

    const response = await POST(makeSeriesRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("17");
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      error: "Too Many Requests",
      code: "RATE_LIMITED",
      retryAfter: 17,
      partial: true,
      created: 2,
      skipped: 0,
      summaryQueued: false,
    });
    expect(mockTasksTrigger).toHaveBeenCalledTimes(1);
  });
});
