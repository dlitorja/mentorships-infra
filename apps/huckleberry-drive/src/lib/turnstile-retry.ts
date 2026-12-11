/**
 * Turnstile challenge lifecycle for the upload flow.
 *
 * Turnstile tokens are single-use and expire after 300 seconds. A widget that
 * has already produced (or failed) a challenge must therefore be reset before
 * it is executed again, otherwise Cloudflare either returns the previous,
 * already-consumed token or fails the challenge with a generic `600*` /
 * `300*` error.
 *
 * `TurnstileChallengeManager` serialises challenge execution and guarantees
 * that every caller receives a brand-new token from a freshly reset widget.
 * Retryable client error codes (Cloudflare documents `110600`, `110620`,
 * `200500`, `300*` and `600*` as retryable) are retried automatically with a
 * fresh challenge before the caller sees a failure. Non-retryable codes
 * (invalid/unauthorised sitekey, domain mismatch, clock problems) fail fast.
 */

export interface TurnstileWidgetHandle {
  reset: () => void;
  execute: () => void;
}

export interface TurnstileChallengeToken {
  token: string;
  issuedAt: number;
}

/** Cloudflare tokens are valid for 300 seconds. */
export const TURNSTILE_TOKEN_MAX_AGE_MS = 300_000;

export function isTurnstileTokenFresh(
  issuedAt: number,
  now: number = Date.now()
): boolean {
  const age = now - issuedAt;
  return age >= 0 && age < TURNSTILE_TOKEN_MAX_AGE_MS;
}

// Exact codes documented as retryable on the client. `300*` and `600*` are
// wildcard families, matched by pattern below.
const RETRYABLE_CLIENT_CODES = new Set([
  "110600", // challenge timed out (e.g. wrong clock)
  "110620", // interaction timed out
  "200500", // iframe load error
]);

/**
 * Cloudflare client-side error codes. `300*` and `600*` are generic challenge
 * failures ("bot behaviour detected") that are explicitly retryable.
 * https://developers.cloudflare.com/turnstile/troubleshooting/client-side-errors/error-codes/
 */
export function isRetryableTurnstileClientCode(code: string): boolean {
  const normalized = code.trim();
  if (RETRYABLE_CLIENT_CODES.has(normalized)) {
    return true;
  }
  return /^300\d*$/.test(normalized) || /^600\d*$/.test(normalized);
}

/**
 * User-facing explanation for a failed challenge. The raw code is kept in the
 * message so support can correlate it with Cloudflare's error reference.
 */
export function describeTurnstileClientError(
  code: string,
  retryable: boolean
): string {
  if (code === "challenge-timeout") {
    return (
      "Cloudflare's security check timed out. Retry the upload and complete " +
      "the verification prompt if it appears."
    );
  }
  if (code === "token-expired") {
    return (
      "Cloudflare's security check expired before the upload started. " +
      "Retry the upload."
    );
  }
  if (retryable) {
    return (
      `Cloudflare's security check didn't complete (code ${code}). This is ` +
      "usually caused by a VPN, proxy, ad-blocker, or browser extension. " +
      "Retry the upload; if it keeps failing, disable extensions or the VPN, " +
      "or try a private window."
    );
  }
  return (
    `Cloudflare could not verify this browser (code ${code}). Check that your ` +
    "browser is up to date and its clock is correct, then try again. If it " +
    "still fails, try a different browser or network."
  );
}

function readTurnstileErrorCodes(details: unknown): string[] {
  if (typeof details !== "object" || details === null) {
    return [];
  }
  const value = (details as { turnstileErrorCodes?: unknown })
    .turnstileErrorCodes;
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (code): code is string => typeof code === "string" && code.length > 0
  );
}

/**
 * User-facing explanation for a 401 from `/api/uploads/initiate`. The route
 * reports the siteverify error codes and whether a fresh challenge is worth
 * trying; never render the raw JSON payload in the UI.
 */
export function describeTurnstileServerFailure(
  details: unknown,
  retryable: boolean
): string {
  const codes = readTurnstileErrorCodes(details);
  const suffix = codes.length > 0 ? ` (code ${codes.join(", ")})` : "";
  if (retryable) {
    return (
      `Cloudflare's security check rejected the upload request${suffix}. ` +
      "This is usually temporary — retry the upload. If it keeps failing, " +
      "disable browser extensions or the VPN, or try a private window."
    );
  }
  return (
    `Cloudflare could not verify this upload request${suffix}. This is a ` +
    "browser or site configuration problem rather than a temporary challenge " +
    "failure — please contact support with this message."
  );
}

export class TurnstileChallengeError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, retryable: boolean) {
    super(describeTurnstileClientError(code, retryable));
    this.name = "TurnstileChallengeError";
    this.code = code;
    this.retryable = retryable;
  }
}

interface Waiter {
  resolve: (token: TurnstileChallengeToken) => void;
  reject: (error: Error) => void;
}

export interface TurnstileChallengeManagerOptions {
  /** Total challenges per token request, including the first one. */
  maxAttempts?: number;
  /** Base delay between automatic retries; multiplied by the attempt number. */
  retryDelayMs?: number;
  /** How long to wait for a callback before treating the challenge as failed. */
  challengeTimeoutMs?: number;
  now?: () => number;
}

type Phase = "idle" | "challenge" | "retrying";

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_CHALLENGE_TIMEOUT_MS = 20_000;

export class TurnstileChallengeManager {
  private readonly widget: TurnstileWidgetHandle;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly challengeTimeoutMs: number;
  private readonly now: () => number;

  private waiters: Waiter[] = [];
  private active: Waiter | null = null;
  private attempt = 0;
  private phase: Phase = "idle";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  // True between Cloudflare's before-interactive and after-interactive
  // callbacks. The no-callback timeout is suspended while the visitor is
  // answering a visible (managed) challenge; otherwise a slow human would be
  // reset mid-interaction and eventually fail the upload.
  private interactive = false;

  constructor(
    widget: TurnstileWidgetHandle,
    options: TurnstileChallengeManagerOptions = {}
  ) {
    this.widget = widget;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    this.challengeTimeoutMs = Math.max(
      0,
      options.challengeTimeoutMs ?? DEFAULT_CHALLENGE_TIMEOUT_MS
    );
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Resolve with a token from a challenge that was freshly executed for this
   * call. Never resolves with a token another caller already received.
   */
  requestToken(): Promise<TurnstileChallengeToken> {
    if (this.disposed) {
      return Promise.reject(new Error("Turnstile verification cancelled"));
    }
    return new Promise<TurnstileChallengeToken>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.startNext();
    });
  }

  /** Wire this to the widget's `onSuccess` callback. */
  handleSuccess(token: string): void {
    if (this.disposed) {
      return;
    }

    if (this.phase === "idle" || this.active === null) {
      // Unsolicited token (e.g. Turnstile's own auto-retry landing after the
      // manager gave up). Discard it so it can never be reused later.
      this.widget.reset();
      return;
    }

    this.clearTimer();
    this.phase = "idle";
    this.interactive = false;
    // Capture the token, then clear the widget immediately. Reset does not
    // invalidate the token string, but it guarantees this widget instance can
    // never hand the same token to another caller.
    this.widget.reset();

    const waiter = this.active;
    this.active = null;
    waiter.resolve({ token, issuedAt: this.now() });
    this.startNext();
  }

  /** Wire this to the widget's `onError` callback. */
  handleError(code: string): void {
    if (this.disposed) {
      return;
    }
    if (this.phase === "idle") {
      // Error from an idle widget (auto-retry). Clear it so the next request
      // starts from a clean state.
      this.widget.reset();
      return;
    }
    if (this.phase === "retrying") {
      // Already waiting to re-challenge; a late callback must not reschedule.
      return;
    }
    this.failChallenge(code, isRetryableTurnstileClientCode(code));
  }

  /** Wire this to the widget's `onExpire` callback. */
  handleExpire(): void {
    if (this.disposed) {
      return;
    }
    if (this.phase === "challenge") {
      this.failChallenge("token-expired", true);
      return;
    }
    if (this.phase === "idle") {
      this.widget.reset();
    }
  }

  /**
   * The visitor is being shown an interactive challenge. Suspend the
   * no-callback timeout until they finish so we never reset mid-answer.
   */
  handleBeforeInteractive(): void {
    if (this.disposed || this.phase !== "challenge") {
      return;
    }
    this.interactive = true;
    this.clearTimer();
  }

  /** The interactive part is over; resume the challenge timeout. */
  handleAfterInteractive(): void {
    if (this.disposed || this.phase !== "challenge" || !this.interactive) {
      return;
    }
    this.interactive = false;
    this.armTimeout();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearTimer();
    const cancelled = new Error("Turnstile verification cancelled");
    const pending = [this.active, ...this.waiters].filter(
      (waiter): waiter is Waiter => waiter !== null
    );
    this.active = null;
    this.waiters = [];
    this.phase = "idle";
    this.interactive = false;
    for (const waiter of pending) {
      waiter.reject(cancelled);
    }
  }

  private startNext(): void {
    if (this.disposed || this.phase !== "idle" || this.active !== null) {
      return;
    }
    const next = this.waiters.shift();
    if (!next) {
      return;
    }
    this.active = next;
    this.attempt = 0;
    this.beginChallenge();
  }

  private beginChallenge(): void {
    const waiter = this.active;
    if (this.disposed || waiter === null) {
      return;
    }
    this.phase = "challenge";
    this.interactive = false;
    // Reset first, always. Executing a widget that already holds a solved,
    // consumed, or failed challenge is what produces stale tokens and the
    // generic 600* failures this flow is recovering from.
    this.widget.reset();
    this.widget.execute();
    this.armTimeout();
  }

  private armTimeout(): void {
    this.clearTimer();
    if (this.interactive) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.phase !== "challenge" || this.interactive) {
        return;
      }
      // No callback at all (script blocked, widget never rendered, execute was
      // a no-op). Treat it as retryable so the flow cannot hang forever.
      this.failChallenge("challenge-timeout", true);
    }, this.challengeTimeoutMs);
  }

  private failChallenge(code: string, retryable: boolean): void {
    const waiter = this.active;
    if (waiter === null) {
      return;
    }
    this.clearTimer();
    this.interactive = false;

    if (retryable && this.attempt + 1 < this.maxAttempts) {
      this.attempt += 1;
      this.phase = "retrying";
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.disposed || this.active !== waiter) {
          return;
        }
        this.beginChallenge();
      }, this.retryDelayMs * this.attempt);
      return;
    }

    this.phase = "idle";
    this.active = null;
    this.widget.reset();
    waiter.reject(new TurnstileChallengeError(code, retryable));
    this.startNext();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
