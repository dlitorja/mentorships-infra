import posthog from "posthog-js";

/**
 * Capture an error caught by a React error boundary. `capture_exceptions`
 * handles truly uncaught errors; Next error boundaries catch render errors
 * before autocapture sees them, so those need an explicit call.
 */
export function captureClientException(error: unknown): void {
  try {
    posthog.captureException(error);
  } catch {
    // Error reporting must never break the fallback UI.
  }
}
