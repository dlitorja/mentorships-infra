import posthog from "posthog-js";
import {
  resolveReleaseIdentity,
  toPostHogCorrelationProperties,
} from "../alerts/correlation";

/**
 * One PostHog browser client for the whole app.
 *
 * `instrumentation-client.ts` is the only place that calls `initPostHog()`.
 * The React provider reads the same instance through `getPostHogClient()`, so
 * hooks and error capture never fall back to a second, uninitialized copy of
 * `posthog-js`.
 *
 * The instance is also parked on `globalThis`. Next compiles the client
 * instrumentation entry separately from the app chunks; the global is what
 * makes "one instance" true even if the bundler emits the module in more than
 * one chunk.
 */
export type PostHogClient = typeof posthog;

type PostHogGlobal = typeof globalThis & {
  __mentorshipsPostHogClient?: PostHogClient;
};

const GLOBAL_KEY = "__mentorshipsPostHogClient" as const;

function postHogGlobal(): PostHogGlobal {
  return globalThis as PostHogGlobal;
}

/**
 * Returns the initialized browser client, or null before instrumentation has
 * run / when PostHog is not configured. Safe to call during SSR.
 */
export function getPostHogClient(): PostHogClient | null {
  if (typeof window === "undefined") return null;
  return postHogGlobal()[GLOBAL_KEY] ?? null;
}

/**
 * Initializes PostHog once. Called from `instrumentation-client.ts`.
 *
 * If the module is evaluated twice (separate instrumentation/app chunks), the
 * global guard returns the first instance instead of calling `init` again.
 */
export function initPostHog(): PostHogClient | null {
  if (typeof window === "undefined") return null;

  const existing = getPostHogClient();
  if (existing) return existing;

  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  const host = process.env.NEXT_PUBLIC_POSTHOG_HOST;
  if (!key || !host) return null;

  try {
    // A second module copy can still be pre-initialized even when the global
    // is absent; adopt it instead of initializing over it.
    if (!posthog.__loaded) {
      posthog.init(key, {
        api_host: host,
        capture_exceptions: true,
        autocapture: false,
        capture_pageview: true,
        person_profiles: "identified_only",
      });
    }

    // Next.js inlines direct public env member access in browser bundles; an
    // aliased process.env object would leave these as "unknown" client-side.
    const publicReleaseSha =
      process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA ??
      process.env.NEXT_PUBLIC_RELEASE_SHA;
    const publicAppVersion = process.env.NEXT_PUBLIC_APP_VERSION;
    const identity = resolveReleaseIdentity({
      publicReleaseSha,
      publicAppVersion,
    });
    const correlation = {
      requestId: "client-session",
      ...identity,
    };
    const registered = toPostHogCorrelationProperties(correlation);
    posthog.register({
      releaseSha: registered.releaseSha,
      $app_version: registered["$app_version"],
    });

    postHogGlobal()[GLOBAL_KEY] = posthog;
    return posthog;
  } catch {
    // Analytics must never break the app.
    return null;
  }
}
