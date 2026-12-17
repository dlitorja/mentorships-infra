"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useUser } from "@clerk/nextjs";
import { useRecording } from "@daily-co/daily-react";
import { toast } from "sonner";

import { useVideoCallContext } from "@/lib/video/video-context";
import {
  ApiFetchError,
  confirmVideoRecordingStart,
  postVideoConsent,
  releaseVideoRecordingStart,
  startVideoRecording,
} from "@/lib/queries/api-client";
import { RECORDING_START_PENDING_TTL_MS } from "@/lib/video/constants";
import { reportError } from "@/lib/observability";

/**
 * How long to wait for Daily's `recording-started` / `recording-error`
 * after calling `startRecording()`. Daily is normally near-instant; the
 * watchdog exists so a silently ignored request does not leave the UI
 * stuck in "Starting…" forever.
 */
const RECORDING_START_WATCHDOG_MS = 20_000;

/**
 * Per-tab record of a Daily-confirmed start whose server confirmation
 * may still be in flight. Session storage survives a reload, so a
 * failed confirm request can be retried even if the recording stopped
 * before the page came back. Only written after `recording-started`,
 * so it can never mark a start that Daily never confirmed.
 */
const RECORDING_CONFIRM_STORAGE_PREFIX = "huckleberry:recording-start:";

function readStoredConfirmedStart(sessionId: string): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(
      `${RECORDING_CONFIRM_STORAGE_PREFIX}${sessionId}`
    );
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredConfirmedStart(sessionId: string, startedAt: number): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      `${RECORDING_CONFIRM_STORAGE_PREFIX}${sessionId}`,
      String(startedAt)
    );
  } catch {
    /* storage unavailable — retries still run in memory */
  }
}

function clearStoredConfirmedStart(sessionId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(
      `${RECORDING_CONFIRM_STORAGE_PREFIX}${sessionId}`
    );
  } catch {
    /* ignore */
  }
}

export type MidCallRecordingResult = {
  /** Daily reports an active cloud recording for this room. */
  isRecording: boolean;
  /** A start request is in flight or awaiting Daily's confirmation. */
  isStarting: boolean;
  /** A stop request is in flight or awaiting Daily's confirmation. */
  isStopping: boolean;
  /** A recording was started during this call (one per call). */
  hasStarted: boolean;
  /** True when this user is the session's instructor. */
  isInstructor: boolean;
  /**
   * The record button should start a recording: instructor, joined, no
   * recording running, and no start already performed for this call.
   */
  canStart: boolean;
  /**
   * The record button should stop the active recording: instructor,
   * joined, a recording is running, and no stop is already in flight.
   */
  canStop: boolean;
  /** Last user-facing recording failure, if any. */
  errorMessage: string | null;
  start: () => Promise<void>;
  /** Stop the active cloud recording (instructor only). */
  stop: () => void;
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
 * Scope: one start per call. The instructor can stop an active
 * recording (for example, after the joiner declines consent), but
 * cannot restart it — the data model keeps one recording per session
 * (`sessions.recordingId` / `recordingUrl`). `sessions.recordingStartedAt`
 * persists the start claim, so a reload cannot open a second start;
 * Daily's `isRecording` covers the live state for both parties.
 */
export function useMidCallRecording(): MidCallRecordingResult {
  const { session, status, joinedSessionId } = useVideoCallContext();
  const { user, isLoaded } = useUser();

  const [isPreparing, setIsPreparing] = useState(false);
  const [isAwaitingStart, setIsAwaitingStart] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [localHasStarted, setLocalHasStarted] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingClock, setPendingClock] = useState<number>(() => Date.now());

  // Claim id returned by the start route. Non-null means Daily has not
  // confirmed the start yet; cleared on `recording-started` (the claim
  // becomes permanent) or released on error/timeout for a retry.
  const claimStartedAtRef = useRef<number | null>(null);
  const restoredClaimRef = useRef<number | null>(null);
  // Non-null once this hook has initiated the explicit mid-call start
  // for the current session. Keeps the auto-start adoption effect from
  // racing that claim before Convex's reactive query catches up.
  const initiatedStartClaimRef = useRef<number | null>(null);
  // Auto-started recordings have no pending claim; adopt Daily's active
  // recording into the permanent server marker once per session.
  const adoptedAutoStartRef = useRef<string | null>(null);

  const sessionId = session?.sessionId ?? null;
  const serverHasStarted = session?.recordingStartedAt != null;
  const hasStarted = localHasStarted || serverHasStarted;

  // Latest call identity for async guards. `start()` awaits two
  // network round-trips; a late response must not start Daily against a
  // call the user already left or a different session.
  const currentSessionIdRef = useRef<string | null>(sessionId);
  const currentStatusRef = useRef(status);
  // Monotonic id for in-flight start work. Incremented on session
  // change and on unmount (VideoControls disappears as soon as the call
  // becomes "leaving"), so a late response can detect that it is stale.
  const startRequestIdRef = useRef(0);
  useEffect(() => {
    currentSessionIdRef.current = sessionId;
    currentStatusRef.current = status;
  }, [sessionId, status]);
  useEffect(() => {
    return () => {
      startRequestIdRef.current += 1;
    };
  }, []);

  // Only the session's student is excluded here; the server route
  // independently enforces instructor-only (`getSessionParticipantForRecording`).
  // The workspace query only returns sessions to the student owner or
  // the instructor, so "authenticated and not the student" is the
  // instructor for every session this surface can see.
  const isInstructor = Boolean(
    isLoaded && user && session && user.id !== session.studentId
  );

  // A pending claim belongs to an in-flight start (possibly in another
  // tab). It blocks the button only while fresh; after the takeover TTL
  // a retry may take it over, so the button must come back.
  const claimedAt = session?.recordingStartClaimedAt ?? null;
  // Refresh the clock whenever the claim changes — including when a
  // stale/expired claim arrives after a reconnect. Without this, an old
  // `pendingClock` can mark an already-expired claim as active and the
  // button stays disabled until a reload (Greptile P2).
  useEffect(() => {
    setPendingClock(Date.now());
  }, [claimedAt]);
  useEffect(() => {
    if (claimedAt === null) return;
    const remaining =
      claimedAt + RECORDING_START_PENDING_TTL_MS - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => {
      setPendingClock(Date.now());
    }, remaining + 50);
    return () => {
      window.clearTimeout(timer);
    };
  }, [claimedAt, pendingClock]);
  const pendingClaimActive =
    claimedAt !== null &&
    pendingClock - claimedAt < RECORDING_START_PENDING_TTL_MS;

  // A new call starts with a clean recording UI. The hook instance may
  // survive across sessions inside the same provider, so reset lazily.
  useEffect(() => {
    setIsPreparing(false);
    setIsAwaitingStart(false);
    setIsStopping(false);
    setLocalHasStarted(false);
    setErrorMessage(null);
    setPendingClock(Date.now());
    claimStartedAtRef.current = null;
    restoredClaimRef.current = null;
    initiatedStartClaimRef.current = null;
    adoptedAutoStartRef.current = null;
    startRequestIdRef.current += 1;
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

  /**
   * Confirms the pending claim after Daily's `recording-started`.
   * Retries transient failures (3 attempts) so a successful recording
   * is not lost when the first confirm request fails, and so the
   * permanent marker is in place before the pending TTL expires.
   */
  const confirmStart = useCallback(
    async (startedAt: number): Promise<void> => {
      if (!sessionId) return;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const result = await confirmVideoRecordingStart(
            sessionId,
            startedAt
          );
          if (!result.confirmed) {
            clearStoredConfirmedStart(sessionId);
            void reportError({
              source: "useMidCallRecording.confirmStart",
              error: new Error(
                "Server did not confirm the recording-start claim"
              ),
              level: "warn",
              message:
                "Daily started the recording but the pending claim was not confirmed",
              context: { sessionId, startedAt },
            });
          } else {
            clearStoredConfirmedStart(sessionId);
          }
          return;
        } catch (err) {
          if (attempt === 2) {
            void reportError({
              source: "useMidCallRecording.confirmStart",
              error: err instanceof Error ? err : new Error(String(err)),
              level: "warn",
              message: "Failed to confirm the mid-call recording start",
              context: { sessionId, startedAt },
            });
            return;
          }
          await new Promise((resolve) => {
            window.setTimeout(resolve, 500 * (attempt + 1));
          });
        }
      }
    },
    [sessionId]
  );

  /**
   * Persists the permanent one-recording marker for a recording Daily
   * auto-started from the instructor token (no pending claim). Retries
   * transient failures like `confirmStart` so a reload/rejoin after a
   * stop cannot auto-start a second recording for this session.
   */
  const adoptAutoStartedRecording = useCallback(
    async (startedAt: number): Promise<void> => {
      if (!sessionId) return;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const result = await confirmVideoRecordingStart(
            sessionId,
            startedAt,
            { autoStarted: true }
          );
          if (!result.confirmed) {
            void reportError({
              source: "useMidCallRecording.adoptAutoStart",
              error: new Error(
                "Server did not record the auto-started recording marker"
              ),
              level: "warn",
              message:
                "Daily auto-started a recording but the permanent marker was not recorded",
              context: { sessionId, startedAt },
            });
          }
          return;
        } catch (err) {
          if (attempt === 2) {
            void reportError({
              source: "useMidCallRecording.adoptAutoStart",
              error: err instanceof Error ? err : new Error(String(err)),
              level: "warn",
              message: "Failed to adopt the auto-started recording",
              context: { sessionId, startedAt },
            });
            return;
          }
          await new Promise((resolve) => {
            window.setTimeout(resolve, 500 * (attempt + 1));
          });
        }
      }
    },
    [sessionId]
  );

  const handleRecordingStarted = useCallback((): void => {
    // Daily confirmed the recording: promote the pending claim to the
    // permanent marker so reloads cannot start a second recording, and
    // close the one-shot latch locally. The claim id is captured before
    // clearing the ref because confirmation is retried asynchronously.
    const startedAt = claimStartedAtRef.current;
    claimStartedAtRef.current = null;
    setLocalHasStarted(true);
    setIsAwaitingStart(false);
    setErrorMessage(null);
    if (startedAt !== null && sessionId) {
      writeStoredConfirmedStart(sessionId, startedAt);
      void confirmStart(startedAt);
    }
  }, [confirmStart, sessionId]);

  const handleRecordingStopped = useCallback((): void => {
    setIsStopping(false);
  }, []);

  const handleRecordingError = useCallback(
    (ev?: { errorMsg?: string }): void => {
      const message =
        typeof ev?.errorMsg === "string" && ev.errorMsg.length > 0
          ? ev.errorMsg
          : "Daily could not start the recording.";
      setErrorMessage(message);
      setIsAwaitingStart(false);
      setIsStopping(false);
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

  const { isRecording, startRecording, stopRecording } = useRecording({
    onRecordingStarted: handleRecordingStarted,
    onRecordingError: handleRecordingError,
    onRecordingStopped: handleRecordingStopped,
  });

  // Auto-started recordings (consent at join) and a page reload during
  // an active recording both report `isRecording` without firing
  // `recording-started` in this hook instance. Treat them as started so
  // the one-shot button does not offer a duplicate start. When Daily
  // reports the recording is no longer running, clear any pending stop
  // latch so the UI settles on the post-stop disabled state.
  useEffect(() => {
    if (isRecording) {
      setLocalHasStarted(true);
      setIsAwaitingStart(false);
      return;
    }
    setIsStopping(false);
  }, [isRecording]);

  // If the page reloads (or reconnects) while Daily is already
  // recording, restore the permanent marker from Daily's live state by
  // confirming the still-pending claim. This is the reload half of the
  // lost-confirm recovery: without it, the pending claim would expire
  // after the TTL even though the recording is running.
  // Only the instructor can confirm a claim; students should stay
  // silent and rely on the shared `isRecording` indicator.
  useEffect(() => {
    if (!isInstructor || !isRecording || serverHasStarted) return;
    const pendingClaim = session?.recordingStartClaimedAt ?? null;
    if (pendingClaim === null) return;
    if (restoredClaimRef.current === pendingClaim) return;
    restoredClaimRef.current = pendingClaim;
    void confirmStart(pendingClaim);
  }, [
    confirmStart,
    isInstructor,
    isRecording,
    serverHasStarted,
    session?.recordingStartClaimedAt,
  ]);

  // Auto-started recordings (instructor token carried
  // `start_cloud_recording`) never create a pending claim. Persist the
  // same permanent marker once Daily reports the active recording so a
  // later reload/rejoin cannot auto-start a second recording after the
  // instructor stops this one.
  useEffect(() => {
    if (!isInstructor || !sessionId || !isRecording || serverHasStarted) {
      return;
    }
    // Daily can still report the old room's recording while the
    // workspace has already selected the next session. Only adopt when
    // this client is actually joined to the selected session's room.
    if (joinedSessionId !== sessionId) return;
    if ((session?.recordingStartClaimedAt ?? null) !== null) return;
    if (claimStartedAtRef.current !== null) return;
    if (initiatedStartClaimRef.current !== null) return;
    if (adoptedAutoStartRef.current === sessionId) return;
    adoptedAutoStartRef.current = sessionId;
    void adoptAutoStartedRecording(Date.now());
  }, [
    adoptAutoStartedRecording,
    isInstructor,
    isRecording,
    joinedSessionId,
    serverHasStarted,
    session?.recordingStartClaimedAt,
    sessionId,
  ]);

  // Retry a confirmation that failed before the page reloaded. The
  // stored value is only written after Daily's `recording-started`, so
  // this cannot promote a start that never happened.
  useEffect(() => {
    if (!isInstructor || !sessionId) return;
    const stored = readStoredConfirmedStart(sessionId);
    if (stored === null) return;
    if (restoredClaimRef.current === stored) return;
    restoredClaimRef.current = stored;
    void confirmStart(stored);
  }, [confirmStart, isInstructor, sessionId]);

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

  const isStarting = isPreparing || isAwaitingStart;
  const canStart =
    isInstructor &&
    status === "joined" &&
    !isRecording &&
    !hasStarted &&
    !pendingClaimActive &&
    !isStarting;
  const canStop =
    isInstructor &&
    status === "joined" &&
    isRecording &&
    !isStopping;

  const start = useCallback(async (): Promise<void> => {
    if (
      !session ||
      isStarting ||
      isRecording ||
      hasStarted ||
      pendingClaimActive
    ) {
      return;
    }
    // Capture the call identity at click time. Both awaited requests
    // below can outlive the call; a late response must not start Daily
    // against a session the user has left. The request id is bumped on
    // unmount and session change, which covers the "leaving" transition
    // (VideoControls unmounts and this hook stops receiving status).
    const targetSessionId = session.sessionId;
    const requestId = startRequestIdRef.current + 1;
    startRequestIdRef.current = requestId;
    const isCurrentCall = (): boolean =>
      startRequestIdRef.current === requestId &&
      currentSessionIdRef.current === targetSessionId &&
      currentStatusRef.current === "joined";

    setIsPreparing(true);
    setErrorMessage(null);
    try {
      // Records the instructor's consent as `true` (idempotent) and
      // returns the combined instructor && student value. If the
      // student declined, recording stays disabled — their choice wins.
      const consent = await postVideoConsent(targetSessionId, true);
      if (!isCurrentCall()) return;
      if (!consent.recordingConsent) {
        throw new Error(
          "Recording needs both participants' consent. Your student has not consented to recording."
        );
      }

      const prepared = await startVideoRecording(targetSessionId);
      if (!isCurrentCall()) {
        // The call ended/session switched while the claim was being
        // created. Release it so the next call is not blocked by an
        // orphaned pending claim (best-effort).
        void releaseVideoRecordingStart(
          targetSessionId,
          prepared.recordingStartedAt
        ).catch((releaseErr) => {
          void reportError({
            source: "useMidCallRecording.staleRelease",
            error:
              releaseErr instanceof Error
                ? releaseErr
                : new Error(String(releaseErr)),
            level: "warn",
            message:
              "Failed to release a recording claim for a call that is no longer current",
            context: { sessionId: targetSessionId },
          });
        });
        return;
      }
      if (!prepared.recordingEnabled) {
        throw new Error("The server could not enable recording for this call.");
      }
      claimStartedAtRef.current = prepared.recordingStartedAt;
      initiatedStartClaimRef.current = prepared.recordingStartedAt;

      // Non-blocking: Daily reports `recording-started` (or
      // `recording-error`) asynchronously. Keep the UI pending until
      // one of those arrives so a second click cannot fire another
      // start while the first request is still being processed.
      setIsAwaitingStart(true);
      startRecording({ type: "cloud" });
    } catch (err) {
      if (!isCurrentCall()) return;
      const errorCode =
        err instanceof ApiFetchError &&
        typeof err.data === "object" &&
        err.data !== null
          ? (err.data as { code?: unknown }).code
          : null;
      if (errorCode === "VIDEO_RECORDING_ALREADY_STARTED") {
        // Another tab / a previous page load already confirmed the one
        // start. Close the latch without treating it as a failure.
        claimStartedAtRef.current = null;
        setLocalHasStarted(true);
        setErrorMessage("Recording was already started for this call.");
        return;
      }
      if (errorCode === "VIDEO_RECORDING_START_PENDING") {
        // Another tab holds a fresh pending claim. Do NOT set a
        // permanent local flag: if that tab fails and releases, the
        // session query clears and this button must become usable
        // again without a reload.
        setErrorMessage(
          "A recording start is already in progress. Please wait a moment and try again."
        );
        setPendingClock(Date.now());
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
  }, [
    hasStarted,
    isRecording,
    isStarting,
    pendingClaimActive,
    session,
    startRecording,
  ]);

  const stop = useCallback((): void => {
    if (!isInstructor || !isRecording || isStopping) return;
    setIsStopping(true);
    setErrorMessage(null);
    try {
      stopRecording();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setIsStopping(false);
      setErrorMessage(message);
      toast.error("Could not stop recording", { description: message });
      void reportError({
        source: "useMidCallRecording.stop",
        error: err instanceof Error ? err : new Error(message),
        level: "error",
        message: "Mid-call recording stop failed",
        context: { sessionId: session?.sessionId ?? null },
      });
    }
  }, [isInstructor, isRecording, isStopping, session?.sessionId, stopRecording]);

  return {
    isRecording,
    isStarting,
    isStopping,
    hasStarted,
    isInstructor,
    canStart,
    canStop,
    errorMessage,
    start,
    stop,
  };
}
