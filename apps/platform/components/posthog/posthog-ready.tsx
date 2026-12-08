"use client";

import { createContext, useContext, type ReactNode } from "react";

/**
 * Tracks whether the PostHog client has a settled Clerk identity for this
 * page load. Feature-flag consumers wait for this before trusting a value, so
 * a first paint that happened before `identify()` cannot pin the flag to
 * false.
 */
const PostHogReadyContext = createContext(false);

export function PostHogReadyProvider({
  ready,
  children,
}: {
  ready: boolean;
  children: ReactNode;
}) {
  return (
    <PostHogReadyContext.Provider value={ready}>
      {children}
    </PostHogReadyContext.Provider>
  );
}

export function usePostHogReady(): boolean {
  return useContext(PostHogReadyContext);
}
