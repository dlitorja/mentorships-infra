"use client";

import { useFeatureFlagEnabled } from "@posthog/react";
import { POSTHOG_FLAGS } from "@/lib/posthog-flags";

/**
 * Proof-of-wiring feature flag: a non-critical explanatory line on the
 * dashboard. It renders only when the flag is enabled in PostHog; missing
 * PostHog config therefore behaves exactly like a disabled flag.
 */
export function DashboardInstructorHint() {
  const enabled = useFeatureFlagEnabled(
    POSTHOG_FLAGS.dashboardInstructorListHint
  );

  if (!enabled) return null;

  return (
    <p className="text-sm text-muted-foreground">
      Your remaining sessions are shown per instructor. Open a workspace to book
      your next call.
    </p>
  );
}
