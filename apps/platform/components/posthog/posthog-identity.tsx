"use client";

import { useUser } from "@clerk/nextjs";
import posthog from "posthog-js";
import { useEffect } from "react";

/**
 * Connects PostHog to the signed-in Clerk user. Without this, PostHog feature
 * flags evaluate against an anonymous browser ID, so account-targeted rollouts
 * (including the staging test user) never receive the flag.
 */
export function PostHogIdentity(): null {
  const { isLoaded, user } = useUser();
  const userId = user?.id;

  useEffect(() => {
    if (!process.env.NEXT_PUBLIC_POSTHOG_KEY || !isLoaded) return;

    try {
      if (userId) {
        posthog.identify(userId);
      } else {
        // Signed out: do not let the next person inherit the previous person's
        // flags, errors, or session.
        posthog.reset();
      }
    } catch {
      // Analytics must never break authentication or rendering.
    }
  }, [isLoaded, userId]);

  return null;
}
