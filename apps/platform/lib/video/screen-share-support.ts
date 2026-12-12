/**
 * Screen-share capability detection for the Daily-powered call.
 *
 * Daily starts a screen share by calling
 * `navigator.mediaDevices.getDisplayMedia()`. When that API is missing,
 * `startScreenShare()` is a documented no-op — the call machine ignores
 * the request and emits no start, stop, cancel, or error event at all.
 * That is why an unsupported device sees a button that appears to do
 * nothing rather than an error.
 *
 * As of today the API is absent on:
 *   - every iOS/iPadOS Safari before 27 (iPadOS 27 shipped the first
 *     implementation, September 2026),
 *   - every Android browser,
 *   - desktop browsers served from an insecure (http) origin, where
 *     `navigator.mediaDevices` is undefined entirely.
 *
 * Detection must run in the browser: `navigator` does not exist during
 * SSR, so callers should treat `false` before mount as "unknown" and let
 * the tap-time check make the decision.
 */
export function isScreenShareSupported(): boolean {
  if (typeof navigator === "undefined") return false;
  return typeof navigator.mediaDevices?.getDisplayMedia === "function";
}

/**
 * Whether the current device is touch-first (phone or tablet).
 *
 * Used only to decide where the screen-share watchdog is worth arming.
 * It is deliberately heuristic and must never gate functionality:
 * iPadOS reports a desktop "Macintosh" user agent, so touch points are
 * the reliable signal there, while Android and iPhone/iPad UAs cover the
 * rest.
 */
export function isTouchPrimaryDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  if (/Android|iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS 13+ reports a desktop "Macintosh" user agent. Touch points
  // distinguish an iPad from a real Mac, while a Windows touchscreen
  // laptop keeps its Windows UA and is correctly excluded.
  return /Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1;
}

/**
 * User-facing explanation shown when screen sharing cannot start.
 * Deliberately names the workaround: an instructor on an iPad needs to
 * know that joining from a laptop is the path to sharing, not that
 * something is broken.
 */
export const SCREEN_SHARE_UNSUPPORTED_MESSAGE =
  "This browser can't capture your screen. If you're on a phone or tablet, join from a laptop or desktop to share your screen.";

/**
 * Explanation shown when the touch-device picker never produced a
 * stream. Covers browsers that expose `getDisplayMedia` but never show a
 * system picker.
 */
export const SCREEN_SHARE_PICKER_DID_NOT_OPEN_MESSAGE =
  "If no screen picker appeared, this device or browser may not allow screen sharing — join from a laptop or desktop to share your screen.";

/**
 * Explanation shown when we captured the screen ourselves but Daily
 * still never reported the share as started — the call machine refusing
 * the handover. Worded so it does not claim the picker was missing.
 */
export const SCREEN_SHARE_DID_NOT_START_MESSAGE =
  "Your screen was captured but couldn't be shared. On a phone or tablet, join from a laptop or desktop to share your screen.";

/**
 * Kill switch for the touch-device "bring your own stream" fallback.
 *
 * Daily's call machine treats mobile browsers as receive-only, even on
 * iPadOS 27+ where Safari exposes `getDisplayMedia`. For those devices we
 * capture the screen ourselves and hand the stream to
 * `startScreenShare({ mediaStream })`, which is the documented
 * `DailyStartScreenShareFromStream` path for custom call-object apps.
 *
 * Keep this on while the fallback is being validated on a real iPadOS 27
 * device; flip to `false` in a one-line change if it regresses desktop or
 * produces a worse failure than the explanatory toast.
 */
export const ENABLE_TOUCH_SCREEN_SHARE_FALLBACK = true;

/**
 * True when a failed `getDisplayMedia()` call is a deliberate picker
 * cancellation rather than a permission block. Only `AbortError` is a
 * reliable cancellation signal: Safari also uses `NotAllowedError` when
 * permission is denied, and treating that as a dismissal is what made
 * the Dec 11 failure silent.
 */
export function isScreenSharePickerDismissal(error: unknown): boolean {
  return classifyScreenShareFailure(error) === "cancelled";
}

/**
 * User-facing explanation when the browser or OS refused the capture
 * itself (as opposed to the user cancelling the picker, or Daily
 * swallowing a supported request). This is the failure that produced
 * the Dec 11 silent screenshare: `NotAllowedError` was treated as a
 * dismissal, so a blocked instructor saw nothing at all.
 *
 * Kept short here; `screenSharePermissionGuidance()` appends the exact
 * OS path.
 */
export const SCREEN_SHARE_PERMISSION_BLOCKED_MESSAGE =
  "Your browser or operating system blocked screen capture. Allow screen recording, then click Try again and pick the window or screen to share.";

export type ScreenShareFailureKind =
  | "permission-blocked"
  | "cancelled"
  | "device-unavailable"
  | "unsupported"
  | "unknown";

function errorName(error: unknown): string {
  if (typeof error === "object" && error !== null && "name" in error) {
    return String((error as { name: unknown }).name);
  }
  return "";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "";
}

export function detectOperatingSystem():
  | "macos"
  | "ipados"
  | "windows"
  | "linux"
  | "other" {
  if (typeof navigator === "undefined") return "other";
  const ua = navigator.userAgent;
  // iPadOS 13+ reports a desktop Macintosh UA. Touch points distinguish
  // an iPad from a real Mac, and the permission path differs (Settings,
  // not System Settings), so do not send iPad users to macOS steps.
  if (/Macintosh|Mac OS X/i.test(ua)) {
    return (navigator.maxTouchPoints ?? 0) > 1 ? "ipados" : "macos";
  }
  if (/Windows/i.test(ua)) return "windows";
  if (/Linux|X11/i.test(ua)) return "linux";
  return "other";
}

export function detectBrowserName(): string {
  if (typeof navigator === "undefined") return "this browser";
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return "Microsoft Edge";
  if (/Firefox\//.test(ua)) return "Firefox";
  if (/Chrome\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return "this browser";
}

/**
 * The exact permission path for the device the user is on. macOS is the
 * common blocker for illustration instructors; Windows 11 moved the
 * control under Privacy & security. Linux delegates to the desktop
 * portal, so there is no single path to name.
 */
export function screenSharePermissionGuidance(): string {
  const os = detectOperatingSystem();
  if (os === "macos") {
    return `On macOS, open System Settings → Privacy & Security → Screen Recording, enable ${detectBrowserName()}, then quit and reopen the browser if macOS asks.`;
  }
  if (os === "ipados") {
    return "On iPad, screen sharing needs iPadOS 27 or later. If it is blocked, check Settings → Privacy & Security → Screen Recording for your browser, then retry.";
  }
  if (os === "windows") {
    return `On Windows, open Settings → Privacy & security → Screen recording and allow desktop apps to access your screen, then retry ${detectBrowserName()}.`;
  }
  if (os === "linux") {
    return `On Linux, allow screen capture in your desktop's privacy settings or in the ${detectBrowserName()} share picker, then retry.`;
  }
  return `Check ${detectBrowserName()}'s site permissions and your operating system's screen-recording privacy settings, then retry.`;
}

/**
 * Categorise a capture failure so the UI can show the right message and
 * telemetry can aggregate by cause. `NotAllowedError` is the important
 * one: browsers use it for a real permission block, and treating it as
 * a dismissal is what made the Dec 11 failure silent. `AbortError` is
 * the reliable "user cancelled the picker" signal.
 */
export function classifyScreenShareFailure(
  error: unknown
): ScreenShareFailureKind {
  const name = errorName(error);
  const message = errorMessage(error).toLowerCase();

  if (name === "AbortError") return "cancelled";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "permission-blocked";
  }
  if (
    name === "NotFoundError" ||
    name === "NotReadableError" ||
    name === "OverconstrainedError"
  ) {
    return "device-unavailable";
  }
  if (
    message.includes("permission") ||
    message.includes("denied") ||
    message.includes("not allowed") ||
    message.includes("blocked") ||
    message.includes("notallowederror") ||
    message.includes("screen recording") ||
    message.includes("privacy")
  ) {
    return "permission-blocked";
  }
  if (
    message.includes("not supported") ||
    message.includes("unsupported") ||
    message.includes("getdisplaymedia is not available") ||
    message.includes("screen sharing isn't available")
  ) {
    return "unsupported";
  }
  return "unknown";
}

/** User-facing description for a classified failure. */
export function screenShareFailureDescription(kind: ScreenShareFailureKind): string {
  switch (kind) {
    case "permission-blocked":
      return `${SCREEN_SHARE_PERMISSION_BLOCKED_MESSAGE} ${screenSharePermissionGuidance()}`;
    case "cancelled":
      return "Screen share was cancelled.";
    case "device-unavailable":
      return "No screen or window was available to share. Check that your display is connected, then try again.";
    case "unsupported":
      return SCREEN_SHARE_UNSUPPORTED_MESSAGE;
    default:
      return "Screen share could not start. Check your browser and operating-system screen-recording permissions, then try again.";
  }
}
