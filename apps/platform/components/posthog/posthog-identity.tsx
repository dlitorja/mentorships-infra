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
      } else if (posthog._isIdentified()) {
        // Signed out after being identified on an earlier page load too: do not
        // let the next person inherit the previous person's flags, errors, or
        // session. A first-time anonymous visitor stays anonymous — resetting
        // would discard the ID that already owns this pageview.
        posthog.reset();
      }
    } catch {
      // Analytics must never break authentication or rendering.
    }
  }, [isLoaded, userId]);

  return null;
}
