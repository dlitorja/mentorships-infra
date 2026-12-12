import { reportError, type ObservabilityLevel } from "@/lib/observability";
import {
  classifyScreenShareFailure,
  detectBrowserName,
  detectOperatingSystem,
  isScreenShareSupported,
  isTouchPrimaryDevice,
  type ScreenShareFailureKind,
} from "./screen-share-support";

/**
 * Client-side call telemetry.
 *
 * The Dec 11 screenshare failure was silent: Daily's `NotAllowedError`
 * was treated as a picker dismissal, no toast fired, and the only record
 * was a generic warn line without the browser/OS/permission state needed
 * to tell a blocked instructor from a cancelled picker. Every call
 * failure now goes through this helper so Axiom always has:
 *
 *   - a stable `call.failure` event,
 *   - the stage (join, screen-share.start, screen-share.daily-event, …),
 *   - the error name/message,
 *   - the browser, OS, touch/desktop shape and capture capability,
 *   - the `display-capture` permission state when the browser exposes it.
 */

export type CallFailureStage =
  | "join"
  | "leave"
  | "stale-room.leave"
  | "screen-share.start"
  | "screen-share.capture"
  | "screen-share.start-from-stream"
  | "screen-share.stop"
  | "screen-share.daily-event"
  | "screen-share.timeout"
  | "screen-share.capture-timeout"
  | "screen-share.unsupported"
  | "screen-share.track-ended"
  | "screen-share.no-video-track";

type ClientContext = {
  event: "call.failure";
  browser: string;
  operatingSystem: string;
  userAgent: string | null;
  touchDevice: boolean;
  screenShareSupported: boolean;
  secureContext: boolean | null;
  visibilityState: string | null;
};

function clientContext(): ClientContext {
  if (typeof navigator === "undefined") {
    return {
      event: "call.failure",
      browser: "unknown",
      operatingSystem: "unknown",
      userAgent: null,
      touchDevice: false,
      screenShareSupported: false,
      secureContext: null,
      visibilityState: null,
    };
  }
  return {
    event: "call.failure",
    browser: detectBrowserName(),
    operatingSystem: detectOperatingSystem(),
    userAgent: navigator.userAgent,
    touchDevice: isTouchPrimaryDevice(),
    screenShareSupported: isScreenShareSupported(),
    secureContext:
      typeof window !== "undefined" ? Boolean(window.isSecureContext) : null,
    visibilityState:
      typeof document !== "undefined" ? document.visibilityState : null,
  };
}

/**
 * `display-capture` is not implemented everywhere (Safari omits it), so
 * "unsupported" is a first-class answer rather than an error.
 */
export async function getDisplayCapturePermission(): Promise<
  "granted" | "denied" | "prompt" | "unsupported"
> {
  try {
    const permissions = navigator.permissions;
    if (!permissions?.query) return "unsupported";
    const status = await permissions.query({
      name: "display-capture" as PermissionName,
    });
    if (
      status.state === "granted" ||
      status.state === "denied" ||
      status.state === "prompt"
    ) {
      return status.state;
    }
    return "unsupported";
  } catch {
    return "unsupported";
  }
}

function normaliseError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof Error) return error;
  // jsdom (and some browsers) expose DOMException without making it an
  // `instanceof Error`. Preserve its name so telemetry can distinguish
  // NotAllowedError from a generic failure.
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    "name" in error
  ) {
    const domError = new Error(String((error as { message: unknown }).message));
    domError.name = String((error as { name: unknown }).name);
    return domError;
  }
  if (typeof error === "string") return new Error(error);
  return new Error(fallbackMessage);
}

export async function reportCallFailure(args: {
  stage: CallFailureStage;
  error?: unknown;
  message: string;
  level?: ObservabilityLevel;
  /** Explicit cause for paths whose error text is not diagnostic. */
  failureKind?: ScreenShareFailureKind;
  context?: Record<string, string | number | boolean | null>;
}): Promise<void> {
  const error = normaliseError(args.error, args.message);
  const kind: ScreenShareFailureKind | null = args.stage.startsWith(
    "screen-share"
  )
    ? (args.failureKind ?? classifyScreenShareFailure(args.error ?? error))
    : null;
  const permission = args.stage.startsWith("screen-share")
    ? await getDisplayCapturePermission()
    : "unsupported";

  await reportError({
    source: `useVideoCall.${args.stage}`,
    error,
    level: args.level ?? "error",
    message: `Call failure: ${args.message}`,
    context: {
      ...clientContext(),
      stage: args.stage,
      failureKind: kind,
      errorName: error.name,
      errorMessage: error.message,
      displayCapturePermission: permission,
      ...(args.context ?? {}),
    },
  });
}
