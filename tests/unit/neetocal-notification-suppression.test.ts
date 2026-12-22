import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@trigger.dev/sdk", () => ({
  task: (config: unknown) => config,
  schedules: {
    task: (config: unknown) => config,
  },
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const mockSendEmail = vi.fn();
vi.mock("../../packages/emails/src/send", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../packages/emails/src/send")>();
  return {
    ...actual,
    sendEmail: (...args: unknown[]) => mockSendEmail(...args),
  };
});

import {
  NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV,
  NEETOCAL_EMAIL_SUPPRESSION_ENV,
} from "@/lib/neetocal/email-suppression";
import { bookingNotifications } from "../../src/trigger/booking-notifications";
import { bookingSeriesNotifications } from "../../src/trigger/booking-series-notifications";
import {
  sessionCanceledNotifications,
  sessionRescheduledNotifications,
} from "../../src/trigger/session-change-notifications";

type RunnableTask<T> = { run: (payload: T) => Promise<unknown> };

const bookingPayload = {
  studentEmail: "student@example.com",
  studentName: "Synthetic Student",
  instructorEmail: "instructor@example.com",
  instructorName: "Synthetic Instructor",
  scheduledAtUtc: Date.parse("2026-12-22T16:00:00.000Z"),
  studentTimeZone: "America/Chicago",
  instructorTimeZone: "America/Chicago",
};

const seriesPayload = {
  studentEmail: "student@example.com",
  instructorEmail: "instructor@example.com",
  studentName: "Synthetic Student",
  instructorName: "Synthetic Instructor",
  timesUtc: [Date.parse("2026-12-22T16:00:00.000Z")],
  studentTimeZone: "America/Chicago",
  instructorTimeZone: "America/Chicago",
  skippedCount: 0,
};

describe("NeetoCal email suppression in notification tasks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "");
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV, "");
    mockSendEmail.mockResolvedValue({ ok: true, id: "email_test" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is default-off and sends booking notifications to both recipients", async () => {
    await (bookingNotifications as unknown as RunnableTask<typeof bookingPayload>).run(
      bookingPayload
    );
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    expect(mockSendEmail.mock.calls.map((c) => c[0].to)).toEqual([
      "student@example.com",
      "instructor@example.com",
    ]);
  });

  it("sends only to allowlisted booking recipients when enabled", async () => {
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "true");
    vi.stubEnv(
      NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV,
      "student@example.com"
    );
    await (bookingNotifications as unknown as RunnableTask<typeof bookingPayload>).run(
      bookingPayload
    );
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendEmail.mock.calls[0][0].to).toBe("student@example.com");
  });

  it("refuses non-allowlisted booking recipients with no email send", async () => {
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "true");
    vi.stubEnv(
      NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV,
      "other-approved@example.com"
    );
    await (bookingNotifications as unknown as RunnableTask<typeof bookingPayload>).run(
      bookingPayload
    );
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("fails closed for empty allowlists in booking and series tasks", async () => {
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "true");
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV, "");
    await (bookingNotifications as unknown as RunnableTask<typeof bookingPayload>).run(
      bookingPayload
    );
    await (
      bookingSeriesNotifications as unknown as RunnableTask<typeof seriesPayload>
    ).run(seriesPayload);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("applies the guard to booking series notifications when enabled", async () => {
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "true");
    vi.stubEnv(
      NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV,
      "instructor@example.com"
    );
    await (
      bookingSeriesNotifications as unknown as RunnableTask<typeof seriesPayload>
    ).run(seriesPayload);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendEmail.mock.calls[0][0].to).toBe("instructor@example.com");
  });

  it("applies the guard to canceled and rescheduled session notifications", async () => {
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "true");
    vi.stubEnv(
      NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV,
      "other-approved@example.com"
    );
    const cancelPayload = {
      sessionId: "session_1",
      studentEmail: "student@example.com",
      studentName: "Synthetic Student",
      instructorName: "Synthetic Instructor",
      scheduledAtUtc: Date.parse("2026-12-22T16:00:00.000Z"),
    };
    const reschedulePayload = {
      sessionId: "session_1",
      studentEmail: "student@example.com",
      studentName: "Synthetic Student",
      instructorName: "Synthetic Instructor",
      oldScheduledAtUtc: Date.parse("2026-12-22T16:00:00.000Z"),
      newScheduledAtUtc: Date.parse("2026-12-22T17:00:00.000Z"),
    };
    const canceledRun = await (
      sessionCanceledNotifications as unknown as RunnableTask<typeof cancelPayload>
    ).run(cancelPayload);
    const rescheduledRun = await (
      sessionRescheduledNotifications as unknown as RunnableTask<
        typeof reschedulePayload
      >
    ).run(reschedulePayload);
    expect(canceledRun).toMatchObject({ skipped: true });
    expect(rescheduledRun).toMatchObject({ skipped: true });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("sends session-change email when recipient is allowlisted", async () => {
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "true");
    vi.stubEnv(
      NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV,
      "student@example.com"
    );
    await (
      sessionCanceledNotifications as unknown as RunnableTask<{
        sessionId: string;
        studentEmail: string;
        studentName: string;
        instructorName: string;
        scheduledAtUtc: number;
      }>
    ).run({
      sessionId: "session_1",
      studentEmail: "student@example.com",
      studentName: "Synthetic Student",
      instructorName: "Synthetic Instructor",
      scheduledAtUtc: Date.parse("2026-12-22T16:00:00.000Z"),
    });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendEmail.mock.calls[0][0].to).toBe("student@example.com");
  });
});
