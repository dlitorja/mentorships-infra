"use client";

import type { ReactNode } from "react";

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
    <div className="flex min-h-screen items-center justify-center bg-slate-950 p-4 text-slate-100">
      <div className="w-full max-w-md space-y-4 rounded-xl border border-slate-700 bg-slate-800/30 p-6 text-center">
        <h1 className="text-2xl font-semibold text-slate-100">Something went wrong</h1>
        <p className="text-slate-300">
          This page hit an unexpected error. Please try again.
        </p>
        <button
          type="button"
          onClick={() => attemptRecovery?.()}
          className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-500"
        >
          Try again
        </button>
        <p className="text-xs text-slate-400">
          If it keeps happening, contact support
          {digest ? ` and mention reference ${digest}` : ""}.
        </p>
      </div>
    </div>
  );
}
