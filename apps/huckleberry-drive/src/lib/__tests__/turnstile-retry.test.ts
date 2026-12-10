import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  TurnstileChallengeManager,
  TurnstileChallengeError,
  isRetryableTurnstileClientCode,
  isTurnstileTokenFresh,
  describeTurnstileServerFailure,
  TURNSTILE_TOKEN_MAX_AGE_MS,
} from "../turnstile-retry";

function createWidget() {
  const calls: string[] = [];
  return {
    calls,
    widget: {
      reset: () => {
        calls.push("reset");
      },
      execute: () => {
        calls.push("execute");
      },
    },
  };
}

describe("TurnstileChallengeManager", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resets before every execute and never hands out the same token twice", async () => {
    const { widget, calls } = createWidget();
    const manager = new TurnstileChallengeManager(widget, {
      retryDelayMs: 10,
      challengeTimeoutMs: 1_000,
    });

    const first = manager.requestToken();
    expect(calls).toEqual(["reset", "execute"]);
    manager.handleSuccess("token-1");
    await expect(first).resolves.toMatchObject({ token: "token-1" });
    // A successful token is captured and the widget is cleared immediately so
    // the token cannot be replayed to another caller.
    expect(calls).toEqual(["reset", "execute", "reset"]);

    const second = manager.requestToken();
    expect(calls).toEqual(["reset", "execute", "reset", "reset", "execute"]);
    manager.handleSuccess("token-2");
    await expect(second).resolves.toMatchObject({ token: "token-2" });

    expect(await first).not.toEqual(await second);
  });

  it("retries a retryable 600* failure with a fresh challenge", async () => {
    const { widget, calls } = createWidget();
    const manager = new TurnstileChallengeManager(widget, {
      retryDelayMs: 10,
      challengeTimeoutMs: 1_000,
    });

    const tokenPromise = manager.requestToken();
    manager.handleError("600010");
    expect(calls).toEqual(["reset", "execute"]);

    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toEqual(["reset", "execute", "reset", "execute"]);

    manager.handleSuccess("token-after-retry");
    await expect(tokenPromise).resolves.toMatchObject({
      token: "token-after-retry",
    });
  });

  it("retries a retryable 300* failure", async () => {
    const { widget, calls } = createWidget();
    const manager = new TurnstileChallengeManager(widget, {
      retryDelayMs: 10,
      challengeTimeoutMs: 1_000,
    });

    const tokenPromise = manager.requestToken();
    manager.handleError("300010");
    await vi.advanceTimersByTimeAsync(10);
    manager.handleSuccess("token-300");
    await expect(tokenPromise).resolves.toMatchObject({ token: "token-300" });
    expect(calls).toEqual(["reset", "execute", "reset", "execute", "reset"]);
  });

  it("fails fast for non-retryable configuration codes", async () => {
    const { widget } = createWidget();
    const manager = new TurnstileChallengeManager(widget, {
      retryDelayMs: 10,
      challengeTimeoutMs: 1_000,
    });

    const tokenPromise = manager.requestToken();
    const rejection = tokenPromise.catch((error: unknown) => error);
    manager.handleError("110200");

    const error = await rejection;
    expect(error).toBeInstanceOf(TurnstileChallengeError);
    expect((error as TurnstileChallengeError).code).toBe("110200");
    expect((error as TurnstileChallengeError).retryable).toBe(false);
  });

  it("gives up after the retry budget and reports the last code", async () => {
    const { widget } = createWidget();
    const manager = new TurnstileChallengeManager(widget, {
      maxAttempts: 3,
      retryDelayMs: 10,
      challengeTimeoutMs: 1_000,
    });

    const tokenPromise = manager.requestToken();
    const rejection = tokenPromise.catch((error: unknown) => error);

    manager.handleError("600010");
    await vi.advanceTimersByTimeAsync(10);
    manager.handleError("600010");
    await vi.advanceTimersByTimeAsync(20);
    manager.handleError("600010");

    const error = await rejection;
    expect(error).toBeInstanceOf(TurnstileChallengeError);
    expect((error as TurnstileChallengeError).code).toBe("600010");
    expect((error as TurnstileChallengeError).retryable).toBe(true);
    expect((error as TurnstileChallengeError).message).toContain("600010");
  });

  it("treats a challenge that never calls back as a retryable timeout", async () => {
    const { widget, calls } = createWidget();
    const manager = new TurnstileChallengeManager(widget, {
      retryDelayMs: 10,
      challengeTimeoutMs: 1_000,
    });

    const tokenPromise = manager.requestToken();
    expect(calls).toEqual(["reset", "execute"]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toEqual(["reset", "execute"]);
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toEqual(["reset", "execute", "reset", "execute"]);

    manager.handleSuccess("token-after-timeout");
    await expect(tokenPromise).resolves.toMatchObject({
      token: "token-after-timeout",
    });
  });

  it("suspends the timeout while the visitor answers an interactive challenge", async () => {
    const { widget, calls } = createWidget();
    const manager = new TurnstileChallengeManager(widget, {
      retryDelayMs: 10,
      challengeTimeoutMs: 1_000,
    });

    const tokenPromise = manager.requestToken();
    manager.handleBeforeInteractive();

    // A slow human must not be reset mid-answer.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toEqual(["reset", "execute"]);

    manager.handleAfterInteractive();
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toEqual(["reset", "execute"]);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toEqual(["reset", "execute", "reset", "execute"]);

    manager.handleSuccess("token-after-answer");
    await expect(tokenPromise).resolves.toMatchObject({
      token: "token-after-answer",
    });
  });

  it("discards unsolicited tokens instead of reusing them", async () => {
    const { widget, calls } = createWidget();
    const manager = new TurnstileChallengeManager(widget, {
      retryDelayMs: 10,
      challengeTimeoutMs: 1_000,
    });

    // Turnstile's own auto-retry can land after we stopped waiting.
    manager.handleSuccess("orphan-token");
    expect(calls).toEqual(["reset"]);

    const tokenPromise = manager.requestToken();
    expect(calls).toEqual(["reset", "reset", "execute"]);
    manager.handleSuccess("fresh-token");
    await expect(tokenPromise).resolves.toMatchObject({
      token: "fresh-token",
    });
  });

  it("rejects pending callers when disposed (navigation/unmount)", async () => {
    const { widget } = createWidget();
    const manager = new TurnstileChallengeManager(widget, {
      retryDelayMs: 10,
      challengeTimeoutMs: 1_000,
    });

    const tokenPromise = manager.requestToken();
    const rejection = tokenPromise.catch((error: unknown) => error);
    manager.dispose();

    const error = (await rejection) as Error;
    expect(error.message).toBe("Turnstile verification cancelled");
    await expect(manager.requestToken()).rejects.toThrow(
      "Turnstile verification cancelled"
    );
  });
});

describe("turnstile client error classification", () => {
  it.each(["600010", "600999", "300010", "110600", "110620", "200500"])(
    "marks %s as retryable",
    (code) => {
      expect(isRetryableTurnstileClientCode(code)).toBe(true);
    }
  );

  it.each(["110100", "110110", "110200", "200100", "400020", "400021", "400070"])(
    "marks %s as non-retryable",
    (code) => {
      expect(isRetryableTurnstileClientCode(code)).toBe(false);
    }
  );

  it("treats an unknown code as non-retryable", () => {
    expect(isRetryableTurnstileClientCode("999999")).toBe(false);
  });
});

describe("isTurnstileTokenFresh", () => {
  it("accepts tokens younger than the 300s validity window", () => {
    const now = 1_000_000;
    expect(isTurnstileTokenFresh(now, now)).toBe(true);
    expect(isTurnstileTokenFresh(now - (TURNSTILE_TOKEN_MAX_AGE_MS - 1), now)).toBe(
      true
    );
  });

  it("rejects expired or future-dated tokens", () => {
    const now = 1_000_000;
    expect(isTurnstileTokenFresh(now - TURNSTILE_TOKEN_MAX_AGE_MS, now)).toBe(
      false
    );
    expect(isTurnstileTokenFresh(now + 1, now)).toBe(false);
  });
});

describe("describeTurnstileServerFailure", () => {
  it("includes the siteverify codes and says it is retryable", () => {
    const message = describeTurnstileServerFailure(
      { turnstileErrorCodes: ["timeout-or-duplicate"] },
      true
    );
    expect(message).toContain("timeout-or-duplicate");
    expect(message.toLowerCase()).toContain("retry");
  });

  it("uses support guidance for non-retryable failures", () => {
    const message = describeTurnstileServerFailure(
      { turnstileErrorCodes: ["invalid-input-secret"] },
      false
    );
    expect(message).toContain("invalid-input-secret");
    expect(message.toLowerCase()).toContain("contact support");
  });

  it("handles missing details", () => {
    expect(describeTurnstileServerFailure(undefined, true)).toContain(
      "security check"
    );
  });
});
