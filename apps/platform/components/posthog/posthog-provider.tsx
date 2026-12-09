"use client";

import { useUser } from "@clerk/nextjs";
import { PostHogProvider as ReactPostHogProvider } from "@posthog/react";
import { useEffect, useState, type ReactNode } from "react";
import {
  getPostHogClient,
  type PostHogClient,
} from "@/lib/posthog/client";
import { PostHogReadyProvider } from "@/components/posthog/posthog-ready";

/**
 * Connects the single PostHog browser client to Clerk and to `@posthog/react`.
 *
 * Ordering matters: this component wraps the app, so its effect runs after the
 * effects of its children. Feature-flag consumers therefore subscribe before
 * `identify()` triggers a flag reload. We also call `reloadFeatureFlags()`
 * explicitly so a no-op `identify()` (the same user across page loads) still
 * produces a post-identity evaluation.
 */
export function PostHogProvider({ children }: { children: ReactNode }) {
  const { isLoaded, user } = useUser();
  const userId = user?.id;
  const [client, setClient] = useState<PostHogClient | null>(() =>
    getPostHogClient()
  );
  const [ready, setReady] = useState(false);

  // Instrumentation normally runs before hydration; adopt the client if it
  // became available slightly later instead of leaving consumers on a
  // different instance.
  useEffect(() => {
    if (client) return;
    setClient(getPostHogClient());
  }, [client]);

  useEffect(() => {
    if (!isLoaded) {
      setReady(false);
      return;
    }

    const posthog = client ?? getPostHogClient();
    if (!posthog) return;

    let settled = false;
    let reloadStarted = false;
    let unsubscribeFlags = () => {};
    let unsubscribeReloading = () => {};

    const settle = () => {
      if (settled) return;
      settled = true;
      unsubscribeFlags();
      unsubscribeReloading();
      setReady(true);
    };

    // Close the gate while the identity (and therefore the flag evaluation)
    // changes. It only reopens after a reload started below completes.
    setReady(false);

    // `onFeatureFlags` also fires immediately with the current cached flags.
    // Ignore that first call until a reload has actually started, so the gate
    // cannot open on the previous user's evaluation.
    unsubscribeFlags = posthog.onFeatureFlags(
      (_flags, _variants, context) => {
        if (!reloadStarted || context?.errorsLoading) return;
        settle();
      }
    );
    unsubscribeReloading = posthog.on("featureFlagsReloading", () => {
      reloadStarted = true;
    });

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

      // `identify()` reloads flags for a new/changed user, but is a no-op when
      // the same persisted identity is re-identified. Force a fresh load after
      // identity is settled so mounted flag consumers get a final evaluation.
      posthog.reloadFeatureFlags();
    } catch {
      // Analytics must never break authentication or rendering. No reload
      // started, so leave the gate closed rather than showing a stale value.
      settled = true;
      unsubscribeFlags();
      unsubscribeReloading();
      return;
    }

    return () => {
      settled = true;
      unsubscribeFlags();
      unsubscribeReloading();
    };
  }, [client, isLoaded, userId]);

  if (!client) {
    // PostHog is not configured (or instrumentation has not run): render the
    // app unchanged and leave the ready flag false so flag content stays off.
    return <PostHogReadyProvider ready={false}>{children}</PostHogReadyProvider>;
  }

  return (
    <ReactPostHogProvider client={client}>
      <PostHogReadyProvider ready={ready}>{children}</PostHogReadyProvider>
    </ReactPostHogProvider>
  );
}
