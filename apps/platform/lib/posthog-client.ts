import { getPostHogClient } from "./posthog/client";

/**
 * Capture an error caught by a React error boundary. `capture_exceptions`
 * handles truly uncaught errors; Next error boundaries catch render errors
 * before autocapture sees them, so those need an explicit call.
 *
 * Uses the shared client created by `instrumentation-client.ts`; never
 * initializes a second instance.
 */
export function captureClientException(error: unknown): void {
  try {
    getPostHogClient()?.captureException(error);
  } catch {
    // Error reporting must never break the fallback UI.
  }
}
