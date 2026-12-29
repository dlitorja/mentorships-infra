import { describe, expect, it } from "vitest";
import {
  evaluatePostHogResolution,
  shouldResolvePostHogIssue,
  type PostHogRecurrenceCheck,
} from "./recurrence";

const baseCheck: PostHogRecurrenceCheck = {
  issueId: "issue_42",
  checkedAt: 62_000,
  windowStart: 1_000,
  windowEnd: 61_000,
  lastSeenAt: 1_000,
  observedOccurrences: 0,
};

function input(overrides: Record<string, unknown> = {}) {
  return {
    issueId: "issue_42",
    now: 62_000,
    lastSeenAt: 1_000,
    recurrenceWindowMs: 60_000,
    check: baseCheck,
    ...overrides,
  };
}

describe("PostHog resolution recurrence checks", () => {
  it("resolves only after a fresh zero-recurrence check covers the window", () => {
    const decision = evaluatePostHogResolution(input());
    expect(decision).toEqual({
      resolve: true,
      reason: "resolved_after_clean_window",
      recordedCheck: baseCheck,
    });
    expect(shouldResolvePostHogIssue(input())).toBe(true);
  });

  it("refuses resolution without a recurrence check", () => {
    expect(evaluatePostHogResolution(input({ check: null }))).toEqual({
      resolve: false,
      reason: "missing_recurrence_check",
    });
  });

  it("refuses resolution before the recurrence window elapses", () => {
    expect(evaluatePostHogResolution(input({ now: 60_999 }))).toEqual({
      resolve: false,
      reason: "window_not_elapsed",
    });
  });

  it("refuses resolution when recurrence was observed", () => {
    expect(
      evaluatePostHogResolution(
        input({ check: { ...baseCheck, observedOccurrences: 2 } })
      )
    ).toEqual({ resolve: false, reason: "recurrence_observed" });
    expect(
      shouldResolvePostHogIssue(
        input({ check: { ...baseCheck, observedOccurrences: 1 } })
      )
    ).toBe(false);
  });

  it("rejects stale, future, mismatched, or malformed checks", () => {
    expect(
      evaluatePostHogResolution(input({ now: 1_000_000 }))
    ).toEqual({ resolve: false, reason: "stale_recurrence_check" });
    expect(
      evaluatePostHogResolution(input({ check: { ...baseCheck, checkedAt: 63_000 } }))
    ).toEqual({ resolve: false, reason: "invalid_recurrence_check" });
    expect(
      evaluatePostHogResolution(input({ check: { ...baseCheck, lastSeenAt: 2_000 } }))
    ).toEqual({ resolve: false, reason: "invalid_recurrence_check" });
    expect(
      evaluatePostHogResolution(
        input({ check: { ...baseCheck, checkedAt: 60_000 } })
      )
    ).toEqual({ resolve: false, reason: "invalid_recurrence_check" });
    expect(
      evaluatePostHogResolution(
        input({ check: { ...baseCheck, windowEnd: 1_000_000 } })
      )
    ).toEqual({ resolve: false, reason: "invalid_recurrence_check" });
    expect(
      evaluatePostHogResolution(
        input({ check: { ...baseCheck, observedOccurrences: -1 } })
      )
    ).toEqual({ resolve: false, reason: "invalid_recurrence_check" });
  });

  it("rejects invalid issue ids and timestamps", () => {
    expect(
      evaluatePostHogResolution(input({ issueId: "placeholder" }))
    ).toEqual({ resolve: false, reason: "invalid_issue_id" });
    expect(
      evaluatePostHogResolution(input({ lastSeenAt: 63_000 }))
    ).toEqual({ resolve: false, reason: "invalid_timestamps" });
  });
});
