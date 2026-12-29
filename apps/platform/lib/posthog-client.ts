import { getPostHogClient } from "./posthog/client";
import {
  resolveCorrelation,
  toPostHogCorrelationProperties,
} from "./alerts/correlation";

/**
 * Capture an error caught by a React error boundary. `capture_exceptions`
 * handles truly uncaught errors; Next error boundaries catch render errors
 * before autocapture sees them, so those need an explicit call.
 *
 * Uses the shared client created by `instrumentation-client.ts`; never
 * initializes a second instance.
 */
export function captureClientException(
  error: unknown,
  properties: Record<string, unknown> = {}
): void {
  try {
    // Browser release values must be read directly so Next.js inlines them.
    const publicReleaseSha =
      process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA ??
      process.env.NEXT_PUBLIC_RELEASE_SHA;
    const publicAppVersion = process.env.NEXT_PUBLIC_APP_VERSION;
    const correlation = resolveCorrelation({
      requestId: properties.requestId,
      releaseSha: properties.releaseSha,
      appVersion: properties.appVersion ?? properties["$app_version"],
      publicReleaseSha,
      publicAppVersion,
    });
    getPostHogClient()?.captureException(error, {
      ...properties,
      ...toPostHogCorrelationProperties(correlation),
    });
  } catch {
    // Error reporting must never break the fallback UI.
  }
}
