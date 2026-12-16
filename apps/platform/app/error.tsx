"use client";

import { useEffect, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { captureClientException } from "@/lib/posthog-client";

/**
 * Root route error boundary for the platform app.
 *
 * `global-error.tsx` only catches failures in the root layout; errors thrown
 * while rendering any page segment propagate here. Without this file Next
 * renders its generic "Application error" dead end with no recovery action.
 *
 * Recovery uses Next's `retry` prop (refetches and re-renders the segment)
 * when available, falling back to `reset` for clients that only provide the
 * non-refetching boundary reset. Never render `error.message`: server errors
 * are redacted in production and client-thrown values may not be an Error.
 */
function digestOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("digest" in error)) {
    return undefined;
  }
  const digest = error.digest;
  return typeof digest === "string" ? digest : undefined;
}

export default function RootError({
  error,
  retry,
  reset,
}: {
  error: unknown;
  retry?: () => void;
  reset?: () => void;
}): ReactNode {
  const attemptRecovery = retry ?? reset;
  const digest = digestOf(error);

  useEffect(() => {
    captureClientException(error);
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-md space-y-4 rounded-lg border bg-card p-6 text-center">
        <h1 className="text-2xl font-semibold">Something went wrong</h1>
        <p className="text-muted-foreground">
          This page hit an unexpected error. Try again — you are still signed in.
        </p>
        <Button onClick={() => attemptRecovery?.()}>Try again</Button>
        <p className="text-xs text-muted-foreground">
          If it keeps happening, contact support
          {digest ? ` and mention reference ${digest}` : ""}.
        </p>
      </div>
    </div>
  );
}
