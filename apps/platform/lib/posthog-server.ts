import { PostHog } from "posthog-node";
import {
  resolveCorrelation,
  toPostHogCorrelationProperties,
} from "@/lib/alerts/correlation";

/**
 * Capture a server-side exception with PostHog. Returns silently when the
 * PostHog env vars are absent so local/dev/test runs do not create clients.
 *
 * The Node client is created per error and shut down immediately. Serverless
 * functions freeze after the response, so a queued event that is not flushed
 * would be lost.
 */
export async function captureServerException(
  error: unknown,
  properties: Record<string, unknown> = {}
): Promise<void> {
  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  const host = process.env.NEXT_PUBLIC_POSTHOG_HOST;
  if (!key || !host) return;

  const correlation = resolveCorrelation({
    requestId: properties.requestId,
    releaseSha: properties.releaseSha,
    appVersion: properties.appVersion ?? properties["$app_version"],
  });
  const correlatedProperties = {
    ...properties,
    ...toPostHogCorrelationProperties(correlation),
  };

  const client = new PostHog(key, {
    host,
    flushAt: 1,
    flushInterval: 0,
  });

  try {
    client.captureException(error, {
      distinctId: "server",
      properties: correlatedProperties,
    });
    await client.shutdown();
  } catch {
    // Error reporting must never change the response or mask the original error.
  }
}
