"use client";

import { useRecording } from "@daily-co/daily-react";

/**
 * Shared "Recording" pill for the call surface (Tech Queue id 34).
 *
 * Daily broadcasts recording state to every participant, so this
 * component is rendered in the call overlay header and both the
 * instructor and student see the same indicator without a Convex
 * round-trip. It returns null when nothing is being recorded.
 */
export function RecordingIndicator(): React.ReactElement | null {
  const { isRecording } = useRecording();

  if (!isRecording) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center gap-2 rounded-full border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-sm font-medium text-destructive"
    >
      <span className="relative flex h-2 w-2">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-destructive opacity-75" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-destructive" />
      </span>
      Recording
    </div>
  );
}
