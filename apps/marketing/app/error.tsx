"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

/**
 * Root route error boundary for the marketing app.
 *
 * Renders a recoverable fallback instead of Next's generic application-error
 * dead end. Recovery uses Next's refetching `retry` prop when available and
 * falls back to `reset`. Never render `error.message` — it can contain server
 * internals or a non-Error value.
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

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-md space-y-4 rounded-lg border bg-card p-6 text-center">
        <h1 className="text-2xl font-semibold">Something went wrong</h1>
        <p className="text-muted-foreground">
          This page hit an unexpected error. Please try again.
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
