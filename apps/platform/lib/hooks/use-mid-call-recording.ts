"use client";

import { useCallback, useEffect, useState } from "react";
import { useUser } from "@clerk/nextjs";
import { useRecording } from "@daily-co/daily-react";
import { toast } from "sonner";

import { useVideoCallContext } from "@/lib/video/video-context";
import {
  postVideoConsent,
  startVideoRecording,
} from "@/lib/queries/api-client";
import { reportError } from "@/lib/observability";

export type MidCallRecordingResult = {
  /** Daily reports an active cloud recording for this room. */
  isRecording: boolean;
  /** A start request (consent + room PATCH + Daily call) is in flight. */
  isStarting: boolean;
  /** A recording was started during this call (one per call). */
  hasStarted: boolean;
  /** True when this user is the session's instructor. */
  isInstructor: boolean;
  /**
   * The record button should be actionable: instructor, joined, no
   * recording running, and no start already performed for this call.
   */
  canStart: boolean;
  /** Last user-facing start failure, if any. */
  errorMessage: string | null;
  start: () => Promise<void>;
};

/**
 * Instructor-only mid-call recording start (Tech Queue id 34).
 *
 * Recording used to be decided once, before/at join: the instructor's
 * meeting token carries `start_cloud_recording` only when the room was
 * provisioned with consent. If the instructor chose not to record and
 * later changed their mind, there was no way to turn it on — Daily's
 * client `startRecording()` refuses unless the room has
 * `enable_recording: "cloud"`, and only the room owner may start it.
 *
 * This hook:
 *   1. re-records the instructor's consent via
 *      `POST /api/video/consent/[sessionId]` and verifies the combined
 *      consent is still true (a student decline must not be overridden);
 *   2. asks the server to PATCH the Daily room to `"cloud"`;
 *   3. calls Daily's `startRecording({ type: "cloud" })`.
 *
 * Scope: one start per call. There is no stop/restart UI and the data
 * model keeps one recording per session (`sessions.recordingId` /
 * `recordingUrl`). `hasStarted` latches on the first
 * `recording-started` event so a Daily-side stop does not expose a
 * second start path.
 */
export function useMidCallRecording(): MidCallRecordingResult {
  const { session, status } = useVideoCallContext();
  const { user, isLoaded } = useUser();

  const [isStarting, setIsStarting] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const sessionId = session?.sessionId ?? null;

  // A new call starts with a clean recording UI. The hook instance may
  // survive across sessions inside the same provider, so reset lazily.
  useEffect(() => {
    setIsStarting(false);
    setHasStarted(false);
    setErrorMessage(null);
  }, [sessionId]);

  const handleRecordingStarted = useCallback((): void => {
    setHasStarted(true);
    setErrorMessage(null);
  }, []);

  const handleRecordingError = useCallback(
    (ev?: { errorMsg?: string }): void => {
      const message =
        typeof ev?.errorMsg === "string" && ev.errorMsg.length > 0
          ? ev.errorMsg
          : "Daily could not start the recording.";
      setErrorMessage(message);
      toast.error("Recording failed", { description: message });
      void reportError({
        source: "useMidCallRecording.recordingError",
        error: new Error(message),
        level: "error",
        message: "Daily reported a recording error after a mid-call start",
        context: { sessionId },
      });
    },
    [sessionId]
  );

  const { isRecording, startRecording } = useRecording({
    onRecordingStarted: handleRecordingStarted,
    onRecordingError: handleRecordingError,
  });

  // Auto-started recordings (consent at join) and a page reload during
  // an active recording both report `isRecording` without firing
  // `recording-started` in this hook instance. Treat them as started so
  // the one-shot button does not offer a duplicate start.
  useEffect(() => {
    if (isRecording) setHasStarted(true);
  }, [isRecording]);

  // Only the session's student is excluded here; the server route
  // independently enforces instructor-only (`getSessionParticipantForRecording`).
  // The workspace query only returns sessions to the student owner or
  // the instructor, so "authenticated and not the student" is the
  // instructor for every session this surface can see.
  const isInstructor = Boolean(
    isLoaded && user && session && user.id !== session.studentId
  );

  const canStart =
    isInstructor &&
    status === "joined" &&
    !isRecording &&
    !hasStarted &&
    !isStarting;

  const start = useCallback(async (): Promise<void> => {
    if (!session || isStarting || isRecording || hasStarted) return;
    setIsStarting(true);
    setErrorMessage(null);
    try {
      // Records the instructor's consent as `true` (idempotent) and
      // returns the combined instructor && student value. If the
      // student declined, recording stays disabled — their choice wins.
      const consent = await postVideoConsent(session.sessionId, true);
      if (!consent.recordingConsent) {
        throw new Error(
          "Recording needs both participants' consent. Your student has not consented to recording."
        );
      }

      const prepared = await startVideoRecording(session.sessionId);
      if (!prepared.recordingEnabled) {
        throw new Error("The server could not enable recording for this call.");
      }

      // Non-blocking: Daily reports `recording-started` (or
      // `recording-error`, handled above) asynchronously.
      startRecording({ type: "cloud" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setErrorMessage(message);
      toast.error("Could not start recording", { description: message });
      void reportError({
        source: "useMidCallRecording.start",
        error: err instanceof Error ? err : new Error(message),
        level: "error",
        message: "Mid-call recording start failed",
        context: { sessionId: session.sessionId },
      });
    } finally {
      setIsStarting(false);
    }
  }, [hasStarted, isRecording, isStarting, session, startRecording]);

  return {
    isRecording,
    isStarting,
    hasStarted,
    isInstructor,
    canStart,
    errorMessage,
    start,
  };
}
