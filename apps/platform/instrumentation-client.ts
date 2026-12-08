import { initPostHog } from "./lib/posthog/client";

/**
 * The single initialization entry point for the browser client. The React
 * provider and every PostHog hook share the instance this creates.
 */
initPostHog();
