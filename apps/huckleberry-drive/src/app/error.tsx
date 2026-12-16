"use client";

/**
 * Root route error boundary for Huckleberry Drive.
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
  const digest = (error as { digest?: unknown }).digest;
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
}) {
  const attemptRecovery = retry ?? reset;
  const digest = digestOf(error);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-md space-y-4 rounded-lg border bg-card p-6 text-center">
        <h1 className="text-2xl font-semibold">Something went wrong</h1>
        <p className="text-muted-foreground">
          This page hit an unexpected error. Please try again.
        </p>
        <button
          type="button"
          onClick={() => attemptRecovery?.()}
          className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        >
          Try again
        </button>
        <p className="text-xs text-muted-foreground">
          If it keeps happening, contact support
          {digest ? ` and mention reference ${digest}` : ""}.
        </p>
      </div>
    </div>
  );
}
