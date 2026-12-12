"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useUser } from "@clerk/nextjs";
import { useRecording } from "@daily-co/daily-react";
import { toast } from "sonner";

import { useVideoCallContext } from "@/lib/video/video-context";
import {
  ApiFetchError,
  postVideoConsent,
  releaseVideoRecordingStart,
  startVideoRecording,
} from "@/lib/queries/api-client";
import { reportError } from "@/lib/observability";

/**
 * How long to wait for Daily's `recording-started` / `recording-error`
 * after calling `startRecording()`. Daily is normally near-instant; the
 * watchdog exists so a silently ignored request does not leave the UI
 * stuck in "Starting…" forever.
 */
const RECORDING_START_WATCHDOG_MS = 20_000;

export type MidCallRecordingResult = {
  /** Daily reports an active cloud recording for this room. */
  isRecording: boolean;
  /** A start request is in flight or awaiting Daily's confirmation. */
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
 *   2. claims the one allowed start on the session and asks the server
 *      to PATCH the Daily room to `"cloud"`;
 *   3. calls Daily's `startRecording({ type: "cloud" })`.
 *
 * Scope: one start per call. There is no stop/restart UI and the data
 * model keeps one recording per session (`sessions.recordingId` /
 * `recordingUrl`). `sessions.recordingStartedAt` persists the claim, so
 * a reload cannot open a second start; Daily's `isRecording` covers the
 * live state for both parties.
 */
export function useMidCallRecording(): MidCallRecordingResult {
  const { session, status } = useVideoCallContext();
  const { user, isLoaded } = useUser();

  const [isPreparing, setIsPreparing] = useState(false);
  const [isAwaitingStart, setIsAwaitingStart] = useState(false);
  const [localHasStarted, setLocalHasStarted] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Claim id returned by the start route. Non-null means Daily has not
  // confirmed the start yet; cleared on `recording-started` (the claim
  // becomes permanent) or released on error/timeout for a retry.
  const claimStartedAtRef = useRef<number | null>(null);

  const sessionId = session?.sessionId ?? null;
  const serverHasStarted = session?.recordingStartedAt != null;
  const hasStarted = localHasStarted || serverHasStarted;

  // A new call starts with a clean recording UI. The hook instance may
  // survive across sessions inside the same provider, so reset lazily.
  useEffect(() => {
    setIsPreparing(false);
    setIsAwaitingStart(false);
    setLocalHasStarted(false);
    setErrorMessage(null);
    claimStartedAtRef.current = null;
  }, [sessionId]);

  const releaseClaim = useCallback(
    async (targetSessionId: string | null): Promise<void> => {
      const startedAt = claimStartedAtRef.current;
      if (!targetSessionId || startedAt === null) return;
      claimStartedAtRef.current = null;
      try {
        await releaseVideoRecordingStart(targetSessionId, startedAt);
      } catch (err) {
        // Best-effort: the recording did not start, so the claim is
        // stale. A failure here only means the retry stays blocked
        // until the session ends; log it for the operator.
        void reportError({
          source: "useMidCallRecording.releaseClaim",
          error: err instanceof Error ? err : new Error(String(err)),
          level: "warn",
          message: "Failed to release the mid-call recording-start claim",
          context: { sessionId: targetSessionId, startedAt },
        });
      }
    },
    []
  );

  const handleRecordingStarted = useCallback((): void => {
    // Daily confirmed the recording: the claim is now permanent and the
    // one-shot latch closes.
    claimStartedAtRef.current = null;
    setLocalHasStarted(true);
    setIsAwaitingStart(false);
    setErrorMessage(null);
  }, []);

  const handleRecordingError = useCallback(
    (ev?: { errorMsg?: string }): void => {
      const message =
        typeof ev?.errorMsg === "string" && ev.errorMsg.length > 0
          ? ev.errorMsg
          : "Daily could not start the recording.";
      setErrorMessage(message);
      setIsAwaitingStart(false);
      toast.error("Recording failed", { description: message });
      void reportError({
        source: "useMidCallRecording.recordingError",
        error: new Error(message),
        level: "error",
        message: "Daily reported a recording error after a mid-call start",
        context: { sessionId },
      });
      // Only release when this was the initial start (claim still
      // pending). Errors after `recording-started` must not allow a
      // second recording for the same call.
      void releaseClaim(sessionId);
    },
    [releaseClaim, sessionId]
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
    if (!isRecording) return;
    setLocalHasStarted(true);
    setIsAwaitingStart(false);
    claimStartedAtRef.current = null;
  }, [isRecording]);

  // If Daily neither confirms nor errors, don't leave the button in a
  // permanent spinner. Release the claim so the instructor can retry.
  useEffect(() => {
    if (!isAwaitingStart) return;
    const timer = window.setTimeout(() => {
      setIsAwaitingStart(false);
      const message = "The recording did not start. Please try again.";
      setErrorMessage(message);
      toast.error("Recording failed", { description: message });
      void reportError({
        source: "useMidCallRecording.startTimeout",
        error: new Error("No Daily recording event within the watchdog window"),
        level: "warn",
        message: "Mid-call recording start timed out",
        context: { sessionId },
      });
      void releaseClaim(sessionId);
    }, RECORDING_START_WATCHDOG_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isAwaitingStart, releaseClaim, sessionId]);

  // Only the session's student is excluded here; the server route
  // independently enforces instructor-only (`getSessionParticipantForRecording`).
  // The workspace query only returns sessions to the student owner or
  // the instructor, so "authenticated and not the student" is the
  // instructor for every session this surface can see.
  const isInstructor = Boolean(
    isLoaded && user && session && user.id !== session.studentId
  );

  const isStarting = isPreparing || isAwaitingStart;
  const canStart =
    isInstructor &&
    status === "joined" &&
    !isRecording &&
    !hasStarted &&
    !isStarting;

  const start = useCallback(async (): Promise<void> => {
    if (!session || isStarting || isRecording || hasStarted) return;
    setIsPreparing(true);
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
      claimStartedAtRef.current = prepared.recordingStartedAt;

      // Non-blocking: Daily reports `recording-started` (or
      // `recording-error`) asynchronously. Keep the UI pending until
      // one of those arrives so a second click cannot fire another
      // start while the first request is still being processed.
      setIsAwaitingStart(true);
      startRecording({ type: "cloud" });
    } catch (err) {
      const alreadyStarted =
        err instanceof ApiFetchError &&
        typeof err.data === "object" &&
        err.data !== null &&
        (err.data as { code?: unknown }).code ===
          "VIDEO_RECORDING_ALREADY_STARTED";
      if (alreadyStarted) {
        // Another tab / a previous page load already claimed the one
        // start. Close the latch without treating it as a failure.
        claimStartedAtRef.current = null;
        setLocalHasStarted(true);
        setErrorMessage("Recording was already started for this call.");
        return;
      }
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
      setIsPreparing(false);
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
