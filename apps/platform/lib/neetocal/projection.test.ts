import { describe, expect, it } from "vitest";
import {
  applyProjectionOutcome,
  MAX_PROJECTION_ATTEMPTS,
  projectionRetryDelayMs,
  shouldRetryProjection,
  type ProjectionState,
} from "./projection";

describe("projection state machine", () => {
  it("marks success synced without changing attempts", () => {
    expect(
      applyProjectionOutcome({ status: "pending", attempts: 2 }, "success")
    ).toEqual({ status: "synced", attempts: 2 });
  });

  it("marks a slot conflict skipped, not retryable", () => {
    const next = applyProjectionOutcome(
      { status: "pending", attempts: 0 },
      "slot_conflict"
    );
    expect(next).toMatchObject({ status: "skipped", attempts: 1 });
    expect(shouldRetryProjection(next)).toBe(false);
  });

  it("retries a transient failure until the cap", () => {
    let state: ProjectionState = { status: "pending", attempts: 0 };
    for (let i = 0; i < MAX_PROJECTION_ATTEMPTS; i++) {
      expect(shouldRetryProjection(state)).toBe(true);
      state = applyProjectionOutcome(state, "retryable");
    }
    expect(state.attempts).toBe(MAX_PROJECTION_ATTEMPTS);
    expect(shouldRetryProjection(state)).toBe(false);
  });

  it("stops immediately on a permanent failure", () => {
    const next = applyProjectionOutcome(
      { status: "pending", attempts: 1 },
      "permanent",
      "invalid host"
    );
    expect(next).toEqual({
      status: "failed",
      attempts: MAX_PROJECTION_ATTEMPTS,
      error: "invalid host",
    });
    expect(shouldRetryProjection(next)).toBe(false);
  });

  it("backs off exponentially and caps at one hour", () => {
    expect(projectionRetryDelayMs(1)).toBe(60_000);
    expect(projectionRetryDelayMs(2)).toBe(120_000);
    expect(projectionRetryDelayMs(3)).toBe(240_000);
    expect(projectionRetryDelayMs(20)).toBe(3_600_000);
  });
});
