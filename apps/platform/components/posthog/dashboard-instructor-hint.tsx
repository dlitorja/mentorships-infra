"use client";

import { useFeatureFlagEnabled } from "@posthog/react";
import { usePostHogReady } from "@/components/posthog/posthog-ready";
import { POSTHOG_FLAGS } from "@/lib/posthog-flags";

/**
 * Proof-of-wiring feature flag: a non-critical explanatory line on the
 * dashboard. It renders only when the flag is enabled in PostHog; missing
 * PostHog config therefore behaves exactly like a disabled flag.
 *
 * The ready gate avoids rendering from a pre-identity evaluation. The provider
 * forces a flag reload after `identify()`, so the hook receives the settled
 * value even if the first load raced hydration.
 */
export function DashboardInstructorHint() {
  const ready = usePostHogReady();
  const enabled = useFeatureFlagEnabled(
    POSTHOG_FLAGS.dashboardInstructorListHint
  );

  if (!ready || !enabled) return null;

  return (
    <p className="text-sm text-muted-foreground">
      Your remaining sessions are shown per instructor. Open a workspace to book
      your next call.
    </p>
  );
}
