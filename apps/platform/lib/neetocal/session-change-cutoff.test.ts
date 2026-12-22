import { afterEach, describe, expect, it, vi } from "vitest";
import { getLocalDateTime, localDateTimeToUtcMillis } from "@/lib/timezone";
import {
  NEETOCAL_TEMPLATE_CUTOFF_FIELDS,
  SESSION_CHANGE_CUTOFF_ERROR_CODE,
  SESSION_CHANGE_CUTOFF_MESSAGE,
  SESSION_CHANGE_CUTOFF_MINUTES,
  SESSION_CHANGE_CUTOFF_MS,
  SessionChangeCutoffError,
  assertSessionChangeAllowedForNeetoCalApi,
  buildNeetoCalCutoffPayload,
  buildNeetoCalTemplateCutoffConfig,
  buildSessionChangeCutoffBlockedResult,
  evaluateSessionChangeCutoff,
  getSessionChangeCutoffAt,
  isSessionChangeCutoffBlockedResult,
  isSessionChangeCutoffError,
  isSessionChangeCutoffPassed,
} from "./session-change-cutoff";

describe("session change 12h cutoff", () => {
  const scheduled = Date.parse("2026-12-22T16:00:00.000Z"); // 10:00 CST
  const cutoff = Date.parse("2026-12-22T04:00:00.000Z"); // 22:00 CST previous day

  afterEach(() => {
    vi.useRealTimers();
  });

  it("computes cutoffAt as scheduledAt minus 12 hours in UTC milliseconds", () => {
    expect(SESSION_CHANGE_CUTOFF_MS).toBe(12 * 60 * 60 * 1000);
    expect(getSessionChangeCutoffAt(scheduled)).toBe(cutoff);
    expect(cutoff).toBe(scheduled - 12 * 60 * 60 * 1000);
  });

  it("allows at/before the cutoff and blocks after the cutoff", () => {
    // 12h00m01s before scheduled start -> allowed.
    expect(
      evaluateSessionChangeCutoff({
        scheduledAt: scheduled,
        now: scheduled - 12 * 60 * 60 * 1000 - 1_000,
        action: "reschedule",
      }).allowed
    ).toBe(true);
    // Exactly 12h00m00s before scheduled start -> allowed.
    const atBoundary = evaluateSessionChangeCutoff({
      scheduledAt: scheduled,
      now: cutoff,
      action: "reschedule",
    });
    expect(atBoundary).toMatchObject({
      allowed: true,
      scheduledAt: scheduled,
      now: cutoff,
      cutoffAt: cutoff,
      msUntilCutoff: 0,
    });
    expect(atBoundary.code).toBeUndefined();
    // 11h59m59s before scheduled start -> blocked.
    const inside = evaluateSessionChangeCutoff({
      scheduledAt: scheduled,
      now: scheduled - (11 * 60 * 60 + 59 * 60 + 59) * 1000,
      action: "cancel",
    });
    expect(inside).toMatchObject({
      allowed: false,
      action: "cancel",
      code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
      message: SESSION_CHANGE_CUTOFF_MESSAGE,
    });
    expect(isSessionChangeCutoffPassed(scheduled, cutoff)).toBe(false);
    expect(isSessionChangeCutoffPassed(scheduled, cutoff + 1)).toBe(true);
  });

  it("handles CST and CDT instants using absolute UTC durations", () => {
    const cstScheduled = Date.parse("2026-12-22T10:00:00-06:00");
    const cstCutoff = getSessionChangeCutoffAt(cstScheduled);
    expect(getLocalDateTime(new Date(cstCutoff), "America/Chicago")).toEqual({
      year: 2026,
      month: 12,
      day: 21,
      hour: 22,
      minute: 0,
      second: 0,
    });

    const cdtScheduled = Date.parse("2027-07-15T10:00:00-05:00");
    const cdtCutoff = getSessionChangeCutoffAt(cdtScheduled);
    expect(getLocalDateTime(new Date(cdtCutoff), "America/Chicago")).toEqual({
      year: 2027,
      month: 7,
      day: 14,
      hour: 22,
      minute: 0,
      second: 0,
    });
  });

  it("handles a DST-boundary scheduled session without off-by-one wall-clock shifts", () => {
    // 2027-03-14 is the America/Chicago spring-forward date.
    const scheduledLocal = localDateTimeToUtcMillis(
      { year: 2027, month: 3, day: 14, hour: 9, minute: 0, second: 0 },
      "America/Chicago"
    );
    expect(scheduledLocal).not.toBeNull();
    const cutoffAt = getSessionChangeCutoffAt(scheduledLocal!);
    expect(cutoffAt).toBe(scheduledLocal! - SESSION_CHANGE_CUTOFF_MS);
    expect(getLocalDateTime(new Date(cutoffAt), "America/Chicago")).toEqual({
      year: 2027,
      month: 3,
      day: 13,
      hour: 20,
      minute: 0,
      second: 0,
    });
    expect(
      evaluateSessionChangeCutoff({
        scheduledAt: scheduledLocal!,
        now: cutoffAt,
        action: "cancel",
      }).allowed
    ).toBe(true);
    expect(
      evaluateSessionChangeCutoff({
        scheduledAt: scheduledLocal!,
        now: cutoffAt + 1,
        action: "cancel",
      }).allowed
    ).toBe(false);
  });

  it("handles a half-hour timezone display case", () => {
    const scheduledLocal = localDateTimeToUtcMillis(
      { year: 2026, month: 12, day: 22, hour: 10, minute: 0, second: 0 },
      "Asia/Kolkata"
    );
    expect(scheduledLocal).not.toBeNull();
    const cutoffAt = getSessionChangeCutoffAt(scheduledLocal!);
    expect(getLocalDateTime(new Date(cutoffAt), "Asia/Kolkata")).toEqual({
      year: 2026,
      month: 12,
      day: 21,
      hour: 22,
      minute: 0,
      second: 0,
    });
  });

  it("builds/recognizes blocked results without leaking PII", () => {
    const decision = evaluateSessionChangeCutoff({
      scheduledAt: scheduled,
      now: cutoff + 1_000,
      action: "reschedule",
    });
    const blocked = buildSessionChangeCutoffBlockedResult(decision);
    expect(blocked).toEqual({
      ok: false,
      allowed: false,
      action: "reschedule",
      scheduledAt: scheduled,
      now: cutoff + 1_000,
      cutoffAt: cutoff,
      code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
      message: SESSION_CHANGE_CUTOFF_MESSAGE,
    });
    expect(isSessionChangeCutoffBlockedResult(blocked)).toBe(true);
    expect(
      isSessionChangeCutoffBlockedResult({ ok: true, scheduledAt: scheduled })
    ).toBe(false);
    expect(
      JSON.stringify(blocked).toLowerCase()
    ).not.toMatch(/email|student|instructor@|name/);
  });

  it("recognizes thrown cutoff errors and rejects invalid timestamps", () => {
    const error = Object.assign(new Error("anything"), {
      data: { code: SESSION_CHANGE_CUTOFF_ERROR_CODE },
    });
    expect(isSessionChangeCutoffError(error)).toBe(true);
    expect(
      isSessionChangeCutoffError(new Error(SESSION_CHANGE_CUTOFF_ERROR_CODE))
    ).toBe(true);
    expect(isSessionChangeCutoffError(new Error("other error"))).toBe(false);
    expect(() =>
      evaluateSessionChangeCutoff({
        scheduledAt: Number.NaN,
        now: 0,
        action: "cancel",
      })
    ).toThrow(RangeError);
    expect(() =>
      evaluateSessionChangeCutoff({
        scheduledAt: scheduled,
        now: Number.POSITIVE_INFINITY,
        action: "cancel",
      })
    ).toThrow(RangeError);
  });
});

describe("NeetoCal template cutoff mapping and pre-API enforcement", () => {
  const scheduled = Date.parse("2026-12-22T16:00:00.000Z");
  const cutoff = Date.parse("2026-12-22T04:00:00.000Z");

  it("maps the 12h cutoff to NeetoCal template fields keyed by template_id", () => {
    expect(NEETOCAL_TEMPLATE_CUTOFF_FIELDS).toEqual({
      cancel: "cancellation_lead_time",
      reschedule: "rescheduling_lead_time",
    });
    expect(SESSION_CHANGE_CUTOFF_MINUTES).toBe(720);
    expect(buildNeetoCalCutoffPayload()).toEqual({
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
    });
    expect(buildNeetoCalTemplateCutoffConfig("template_staging")).toEqual({
      template_id: "template_staging",
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
    });
  });

  it("rejects a missing template id or invalid cutoff minutes", () => {
    expect(() => buildNeetoCalTemplateCutoffConfig("  ")).toThrow(/template id/i);
    expect(() => buildNeetoCalTemplateCutoffConfig("tpl", -1)).toThrow(
      /cutoffMinutes/i
    );
    expect(() =>
      buildNeetoCalTemplateCutoffConfig("tpl", Number.NaN)
    ).toThrow(/cutoffMinutes/i);
    expect(() => buildNeetoCalCutoffPayload(1.5)).toThrow(/cutoffMinutes/i);
  });

  it("adopts API 720-minute payloads while Huckleberry still blocks inside 12h before API", () => {
    const linkPayload = buildNeetoCalCutoffPayload();
    const templatePayload = buildNeetoCalTemplateCutoffConfig("tpl_staging");
    expect(linkPayload).toEqual({
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
    });
    expect(templatePayload).toMatchObject({
      cancellation_lead_time: 720,
      rescheduling_lead_time: 720,
    });
    expect(() =>
      assertSessionChangeAllowedForNeetoCalApi({
        scheduledAt: scheduled,
        now: cutoff + 1,
        action: "cancel",
      })
    ).toThrow(SessionChangeCutoffError);
    expect(() =>
      assertSessionChangeAllowedForNeetoCalApi({
        scheduledAt: scheduled,
        now: cutoff + 1,
        action: "reschedule",
      })
    ).toThrow(SessionChangeCutoffError);
  });

  it("requires Huckleberry pre-API cutoff enforcement because NeetoCal API bypasses cutoff", () => {
    expect(
      assertSessionChangeAllowedForNeetoCalApi({
        scheduledAt: scheduled,
        now: cutoff,
        action: "cancel",
      })
    ).toMatchObject({ allowed: true, action: "cancel", cutoffAt: cutoff });

    for (const action of ["cancel", "reschedule"] as const) {
      let thrown: unknown;
      try {
        assertSessionChangeAllowedForNeetoCalApi({
          scheduledAt: scheduled,
          now: cutoff + 1,
          action,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(SessionChangeCutoffError);
      expect(thrown).toMatchObject({
        code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
        message: SESSION_CHANGE_CUTOFF_MESSAGE,
        data: {
          code: SESSION_CHANGE_CUTOFF_ERROR_CODE,
          action,
          scheduledAt: scheduled,
          cutoffAt: cutoff,
        },
      });
      expect(isSessionChangeCutoffError(thrown)).toBe(true);
    }
  });
});
