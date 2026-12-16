"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useDaily,
  useDailyEvent,
  useMeetingState,
  useScreenShare,
} from "@daily-co/daily-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useConvexMutation, convexQuery } from "@convex-dev/react-query";
import { toast } from "sonner";
import { z } from "zod";

import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { DEFAULT_DAILY_DOMAIN } from "@/lib/daily";
import { reportError, reportInfo } from "@/lib/observability";
import { reportCallFailure } from "@/lib/video/call-telemetry";
import { getVideoToken } from "@/lib/queries/api-client";
import {
  ENABLE_TOUCH_SCREEN_SHARE_FALLBACK,
  SCREEN_SHARE_DID_NOT_START_MESSAGE,
  SCREEN_SHARE_PICKER_DID_NOT_OPEN_MESSAGE,
  SCREEN_SHARE_UNSUPPORTED_MESSAGE,
  classifyScreenShareFailure,
  isScreenSharePickerDismissal,
  isScreenShareSupported,
  isTouchPrimaryDevice,
  screenShareFailureDescription,
} from "@/lib/video/screen-share-support";

export type VideoCallStatus =
  | "idle"
  | "joining"
  | "joined"
  | "leaving"
  | "error";

export type UseVideoCallOptions = {
  /**
   * Whether the call hook should be live. When false, the hook does not
   * attempt to join, exposes `status: "idle"`, and skips all effects.
   */
  enabled: boolean;
  workspaceId: Id<"workspaces"> | null;
  sessionId: Id<"sessions"> | null;
  roomName: string | null;
  /**
   * Status of the workspace's current/upcoming session. Used by the
   * stale-room cleanup to distinguish "the joined session was deleted
   * and a new call replaced it" (leave) from "the joined-session query
   * transiently returned null while authenticated data is unavailable"
   * (stay). Joining does not require this value; it defaults to null.
   */
  sessionStatus?: "active" | "joinable" | "scheduled" | null;
};

/**
 * Describes the forced departure from a Daily room that no longer
 * belongs to the current session. This happens when the other party
 * ends a call and the workspace moves on (to a new ad-hoc call, a
 * future scheduled session, or no session at all) while this client
 * is still joined to the old room.
 *
 * The hook leaves the old room WITHOUT calling `endCall`: the old
 * session is already over server-side (or belongs to a different
 * call), so ending it again would be a duplicate write. Consumers
 * render a "call ended / new call started" banner from this value.
 */
export type StaleRoomNotice = {
  previousSessionId: Id<"sessions">;
  currentSessionId: Id<"sessions"> | null;
};

export type UseVideoCallResult = {
  status: VideoCallStatus;
  isMuted: boolean;
  isCameraOff: boolean;
  isScreenSharing: boolean;
  participantCount: number;
  remoteParticipantName: string | null;
  errorMessage: string | null;
  durationSeconds: number;
  /**
   * The session whose Daily room this client is actually joined to, or
   * null when not joined. Distinct from the provider's currently
   * selected session during a call/session transition; recording
   * adoption and joiner notices must match this before acting on Daily
   * recording state.
   */
  joinedSessionId: Id<"sessions"> | null;
  /**
   * PR #4c-4: flips to `true` synchronously when `leave()` is
   * invoked. The provider's auto-join effect uses this as a guard
   * so a programmatic leave does not race `endCall` into a
   * duplicate `GET /api/video/token/...` request that 403s once
   * `callEndedAt` is set server-side. Reset to `false` whenever
   * `sessionId` changes — a brand-new session is allowed to
   * auto-join again.
   */
  hasProgrammaticallyLeft: boolean;
  /**
   * Set when the hook had to leave a room whose session no longer
   * matches the hook's `sessionId` (see `StaleRoomNotice`). Cleared
   * by `dismissStaleRoomNotice()` or a successful `join()`.
   */
  staleRoomNotice: StaleRoomNotice | null;
  dismissStaleRoomNotice: () => void;
  join: () => Promise<void>;
  leave: () => Promise<void>;
  toggleMute: () => void;
  toggleCamera: () => void;
  toggleScreenShare: () => void;
};

/**
 * Shape of `GET /api/video/token/[roomName]`. Validated with zod
 * instead of casting through `as` so misconfigurations surface as a
 * clear parse error rather than a runtime null access.
 */
const tokenResponseSchema = z.object({
  token: z.string().min(1),
});

/**
 * How long to wait for the user to pick a screen after we call
 * `getDisplayMedia()` ourselves on a touch device. The system picker on
 * iPadOS 27 is a full-screen sheet outside the browser, so this has to
 * allow for deliberation — it only exists to catch a picker that never
 * appears at all.
 */
const SCREEN_SHARE_PICKER_WATCHDOG_MS = 20_000;

/**
 * How long to wait for Daily to report that a handed-over stream is
 * actually sharing. `startScreenShare()` is non-blocking and on
 * platforms that treat mobile as receive-only it is a documented no-op
 * that emits nothing — without this an instructor sees a dead button.
 * Short because the stream is already captured at this point.
 */
const SCREEN_SHARE_START_WATCHDOG_MS = 8_000;

/**
 * Hook that owns the Daily call lifecycle for a single workspace +
 * session. Returns immutable state + stable action handlers. Designed
 * to be called inside a `<DailyProvider>` (so `useDaily()` returns the
 * actual call object).
 *
 * Effects:
 *   1. When `enabled` + `roomName` flip from null → non-null, fetch a
 *      meeting token from `GET /api/video/token/[roomName]` and call
 *      `daily.join({ url, token })`.
 *   2. On unmount OR when the session is reset to null, call
 *      `daily.leave()` followed by `endCall` (only if we actually
 *      joined — never call `endCall` on a session we never entered).
 *   3. Track mute / camera / screenshare via Daily + local mirrors.
 *   4. Tick `durationSeconds` while in the meeting; reset on leave.
 *   5. Track the remote participant by `session_id` (not `user_name`,
 *      which can change mid-call via `setUserName`).
 *
 * The hook uses refs to track the latest `sessionId` and `workspaceId`
 * so the unmount cleanup uses the correct identifiers even if the
 * React state that spawned the effect has already closed over an
 * older value.
 */
export function useVideoCall(
  options: UseVideoCallOptions
): UseVideoCallResult {
  const { enabled, workspaceId, sessionId, roomName, sessionStatus = null } =
    options;
  const daily = useDaily();
  const meetingState = useMeetingState();

  const [status, setStatus] = useState<VideoCallStatus>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Watchdog for the fire-and-forget `startScreenShare()` call below.
  // Cleared by any Daily outcome event (started / stopped / canceled) or
  // by an error, so it only fires when the platform swallowed the
  // request without telling us anything.
  const screenShareWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const clearScreenShareWatchdog = useCallback((): void => {
    if (screenShareWatchdogRef.current !== null) {
      clearTimeout(screenShareWatchdogRef.current);
      screenShareWatchdogRef.current = null;
    }
  }, []);

  // Touch/iPad fallback ownership: when we call `getDisplayMedia()`
  // ourselves and hand the stream to Daily, we remain responsible for
  // stopping its tracks. Otherwise the OS screen-capture indicator can
  // stay lit after the share, the call, or the workspace is gone.
  const screenStreamRef = useRef<MediaStream | null>(null);
  const stopOwnedScreenStream = useCallback((): void => {
    const stream = screenStreamRef.current;
    if (!stream) return;
    screenStreamRef.current = null;
    for (const track of stream.getTracks()) {
      track.stop();
    }
  }, []);

  // Generation counter for `getDisplayMedia()` requests. A system picker
  // can stay open longer than the call; every cleanup path bumps this so
  // a late-resolving capture is rejected and its tracks are stopped
  // instead of starting a share after the user left.
  const screenCaptureRequestRef = useRef(0);
  // True from "capture requested" until Daily confirms the share (or it
  // fails/times out). Blocks a second concurrent request from replacing
  // the first one's timer or stream.
  const screenSharePendingRef = useRef(false);

  /**
   * Abandon any in-flight screen share: invalidate a pending capture,
   * clear the watchdog, clear the pending guard, and release an owned
   * stream. Used by every path that ends the request's context (leave,
   * session change, unmount, manual stop).
   */
  const cancelPendingScreenShare = useCallback((): void => {
    screenCaptureRequestRef.current += 1;
    screenSharePendingRef.current = false;
    clearScreenShareWatchdog();
    stopOwnedScreenStream();
  }, [clearScreenShareWatchdog, stopOwnedScreenStream]);

  // A call left mid-request must not toast after the panel unmounts, and
  // a self-captured stream must not keep recording. Dismiss the blocked
  // toast too: the root Toaster outlives this hook, so a persistent
  // "Try again" action would otherwise survive navigation.
  useEffect(
    () => () => {
      cancelPendingScreenShare();
      toast.dismiss("screen-share-permission-blocked");
    },
    [cancelPendingScreenShare]
  );

  // Dedupe the "unsupported device" telemetry: one report per session is
  // enough to spot the pattern in Axiom, and repeated taps say nothing
  // new. Reset when the session changes.
  const unsupportedScreenShareReportedRef = useRef(false);
  useEffect(() => {
    unsupportedScreenShareReportedRef.current = false;
    // A pending share request belongs to the previous session. The hook
    // itself stays mounted across sessions, so unmount cleanup alone
    // would let a stale watchdog fire against the new one.
    cancelPendingScreenShare();
  }, [cancelPendingScreenShare, sessionId]);

  // The hook stays mounted after the call ends (`status` flips to
  // "leaving"/"idle"), so unmount is not the last word either. A share
  // that was swallowed must not toast after the user left the call.
  useEffect(() => {
    if (status !== "joined") {
      cancelPendingScreenShare();
      toast.dismiss("screen-share-permission-blocked");
    }
  }, [cancelPendingScreenShare, status]);

  // Persistent permission toast: dismissing it is explicit, and its
  // "Try again" action re-enters the normal capture path so the user can
  // grant the OS permission and retry without leaving the call.
  const SCREEN_SHARE_BLOCKED_TOAST_ID = "screen-share-permission-blocked";
  const screenShareRetryRef = useRef<() => void>(() => {});

  const showScreenShareFailure = useCallback(
    (args: {
      error: unknown;
      stage:
        | "screen-share.start"
        | "screen-share.capture"
        | "screen-share.start-from-stream"
        | "screen-share.stop"
        | "screen-share.daily-event"
        | "screen-share.track-ended";
      message: string;
      description?: string;
      level?: "warn" | "error";
      failureKind?: ReturnType<typeof classifyScreenShareFailure>;
    }): void => {
      const kind = args.failureKind ?? classifyScreenShareFailure(args.error);
      // A deliberate picker cancel is not an error. Keep the breadcrumb
      // (the Dec 11 failure was diagnosable only once we distinguished
      // cancel from denial) but do not toast.
      if (kind === "cancelled") {
        void reportCallFailure({
          stage: args.stage,
          error: args.error,
          message: args.message,
          level: "warn",
          context: { workspaceId, sessionId, failureKind: "cancelled" },
        });
        return;
      }

      const description =
        args.description ?? screenShareFailureDescription(kind);
      if (kind === "permission-blocked") {
        toast.error("Screen sharing is blocked", {
          id: SCREEN_SHARE_BLOCKED_TOAST_ID,
          description,
          // Finite: a picker cancel also arrives as NotAllowedError in
          // Chrome/Firefox/Safari, so the guidance must not persist forever
          // over a deliberate cancel. The action keeps recovery one click
          // away; leaving or a successful share dismisses it sooner.
          duration: 15_000,
          action: {
            label: "Try again",
            onClick: () => {
              toast.dismiss(SCREEN_SHARE_BLOCKED_TOAST_ID);
              screenShareRetryRef.current();
            },
          },
        });
      } else {
        toast.error("Screen share failed", { description });
      }

      void reportCallFailure({
        stage: args.stage,
        error: args.error,
        message: args.message,
        level: args.level ?? "error",
        context: { workspaceId, sessionId, failureKind: kind },
      });
    },
    [sessionId, workspaceId]
  );

  const handleScreenShareError = useCallback(
    (ev: { errorMsg?: string | { message?: string } }) => {
      // A Daily error ends this attempt: invalidate a pending capture,
      // release the owned stream, and clear the pending guard so the
      // user can retry instead of tapping a silently ignored button for
      // the rest of the call.
      cancelPendingScreenShare();
      const message =
        typeof ev.errorMsg === "string"
          ? ev.errorMsg
          : ev.errorMsg?.message ?? "Screen share failed";
      showScreenShareFailure({
        error: new Error(message),
        stage: "screen-share.daily-event",
        message: "Daily emitted screen-share-error",
      });
    },
    [cancelPendingScreenShare, showScreenShareFailure]
  );

  const { isSharingScreen, startScreenShare, stopScreenShare } =
    useScreenShare({ onError: handleScreenShareError });

  // Mirror the active-share flag into a ref so the watchdog can check the
  // current value instead of the value captured when the button was
  // tapped (the start event may already have fired).
  const isSharingScreenRef = useRef(isSharingScreen);
  useEffect(() => {
    isSharingScreenRef.current = isSharingScreen;
  }, [isSharingScreen]);

  /**
   * Safari shows a system "Stop sharing" control outside our UI. When the
   * self-captured track ends, tell Daily so the remote side stops
   * rendering, and release our stream so the capture indicator clears.
   */
  const handleOwnedScreenTrackEnded = useCallback((): void => {
    if (screenStreamRef.current === null) return;
    cancelPendingScreenShare();
    try {
      stopScreenShare();
    } catch (err) {
      void reportCallFailure({
        stage: "screen-share.track-ended",
        error: err,
        level: "warn",
        message:
          "Failed to stop the Daily screen share after the captured track ended",
        context: { workspaceId, sessionId },
      });
    }
  }, [cancelPendingScreenShare, sessionId, stopScreenShare, workspaceId]);

  const queryClient = useQueryClient();
  const endCall = useMutation({
    mutationFn: useConvexMutation(api.sessions.endCall),
    onSuccess: () => {
      queryClient.invalidateQueries({
        predicate: (q) =>
          q.queryKey[0] === "convexQuery" &&
          typeof q.queryKey[1] === "string" &&
          q.queryKey[1].startsWith("sessions:"),
        refetchType: "all",
      });
    },
  });

  // PR platform-call-bugs: posts a system message to the workspace
  // chat when the LOCAL user joins or leaves the Daily room. Observer
  // events (`participant-joined` / `participant-left`) are NOT used
  // here because (a) Daily does not fire `participant-joined` for the
  // local user, so the first person's join would never be recorded,
  // and (b) when the last person leaves there is no observer client
  // left to record the departure. By writing from the joiner/leaver
  // themselves we cover both edges without risking duplicate
  // messages (each participant writes their own event exactly once).
  // Greptile round 3: the actor's display name is resolved server-
  // side from the caller's `users` row, NOT from a client-supplied
  // value, so a malicious participant cannot impersonate someone
  // else. Fire-and-forget: a transient Convex failure should not
  // interrupt the join / leave flow.
  //
  // Greptile round 7 P1+Security: the mutation now requires a
  // nonce minted by `prepareCallPresenceMessage`. Mint a fresh
  // nonce immediately before each record call so the server can
  // verify the caller actually performed the join / leave action.
  // The prepare mutation is itself authorized (workspace
  // participant + session-in-workspace), so a malicious caller
  // cannot mint nonces for arbitrary workspaces either. Failures
  // here are surfaced via `onError` so an operator can grep for
  // "presence-prepare" failures.
  const prepareCallPresenceMessage = useMutation({
    mutationFn: useConvexMutation(api.workspaces.prepareCallPresenceMessage),
    onError: (err) => {
      void reportError({
        source: "videoCall.prepareCallPresenceMessage",
        error: err instanceof Error ? err : new Error(String(err)),
        level: "warn",
        message: "Failed to prepare participant-joined/left nonce",
        context: { workspaceId, sessionId },
      });
    },
  });
  const recordCallPresenceMessage = useMutation({
    mutationFn: useConvexMutation(api.workspaces.recordCallPresenceMessage),
    // TanStack Query swallows errors from `mutate()` by default;
    // surface them via observability so the operator can grep for
    // "presence-message" failures. The participant count + chat
    // list stay correct either way.
    onError: (err) => {
      void reportError({
        source: "videoCall.recordCallPresenceMessage",
        error: err instanceof Error ? err : new Error(String(err)),
        level: "warn",
        message: "Failed to record participant-joined/left system message",
        context: { workspaceId, sessionId },
      });
    },
  });

  // Capture the stable `mutateAsync` reference in a ref so the
  // unmount cleanup doesn't need `endCall` (the whole mutation
  // object) in its dependency array. Otherwise the cleanup would
  // re-register whenever mutation-state flips (pending → success),
  // and a stale cleanup could call `endCall` against an already-
  // ended session.
  const endCallMutateRef = useRef(endCall.mutateAsync);
  useEffect(() => {
    endCallMutateRef.current = endCall.mutateAsync;
  }, [endCall.mutateAsync]);

  // Greptile round 4 P1: the cleanup `useEffect` (line ~581) must
  // NOT depend on `recordCallPresenceMessage` directly. When the
  // joiner's "joined" mutation result lands, the mutation object
  // reference changes, the effect re-runs, the cleanup tears
  // down the live call and posts a spurious "left" notice.
  // Mirror the existing `endCallMutateRef` pattern: capture the
  // mutate function in a ref so the cleanup only re-registers when
  // the Daily call instance changes.
  const recordCallPresenceMutateRef = useRef(recordCallPresenceMessage.mutate);
  useEffect(() => {
    recordCallPresenceMutateRef.current = recordCallPresenceMessage.mutate;
  }, [recordCallPresenceMessage.mutate]);

  // Greptile round 7 P1+Security: same ref-mirror pattern for the
  // new `prepareCallPresenceMessage` mutation. The cleanup path
  // uses this ref so it can mint a fresh nonce before recording a
  // "left" notice on unmount.
  const prepareCallPresenceMutateRef = useRef(prepareCallPresenceMessage.mutate);
  useEffect(() => {
    prepareCallPresenceMutateRef.current = prepareCallPresenceMessage.mutate;
  }, [prepareCallPresenceMessage.mutate]);

  // Track the latest remote participant's `session_id` (not name)
  // so we can clear `remoteParticipantName` correctly on leave —
  // independent of `setUserName` mid-call.
  const remoteSessionIdRef = useRef<string | null>(null);

  // Synchronous mirror of `status` so `join()` can re-entrancy-guard
  // itself before the first `setStatus("joining")` has committed.
  // Without this, two rapid callers (auto-join effect re-fire, button
  // double-click) can both pass the `call.status !== "idle"` check at
  // the provider level and issue duplicate `GET /api/video/token/...`
  // fetches — each 403s after `endCall` because
  // `getSessionByVideoRoomName` returns null for sessions whose
  // `callEndedAt` is set. The ref updates synchronously inside `join`
  // so the second caller bails before issuing the duplicate request.
  const statusRef = useRef<VideoCallStatus>("idle");
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  const [isMuted, setIsMuted] = useState(false);
  const [isCameraOff, setIsCameraOff] = useState(false);
  const [remoteParticipantName, setRemoteParticipantName] = useState<
    string | null
  >(null);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [participantCount, setParticipantCount] = useState(0);
  const [joinedSessionId, setJoinedSessionId] = useState<Id<"sessions"> | null>(
    null
  );
  // PR #4c-4: see `UseVideoCallResult.hasProgrammaticallyLeft`. Set
  // synchronously inside `leave()` and reset on `sessionId` change
  // so the provider's auto-join effect can gate on "did the user
  // intentionally leave THIS session". Used to break the race
  // where `meetingState === "left-meeting"` flips `status` to
  // `"idle"` while `endCall.mutateAsync` is still in flight — the
  // auto-join effect would otherwise re-fire `call.join()` and the
  // token fetch would 403 against a `callEndedAt` set by the
  // in-flight endCall.
  const [hasProgrammaticallyLeft, setHasProgrammaticallyLeft] = useState(false);
  useEffect(() => {
    setHasProgrammaticallyLeft(false);
  }, [sessionId]);

  // P1 rejoin fix: tracks a forced departure from a room that belongs
  // to a different session. Mirrored to a ref so the async cleanup
  // path can guard against a re-entrant effect (React can run the
  // effect again between `daily.leave()` starting and resolving).
  const [staleRoomNotice, setStaleRoomNotice] = useState<StaleRoomNotice | null>(
    null
  );
  const staleRoomLeaveInFlightRef = useRef(false);
  const dismissStaleRoomNotice = useCallback((): void => {
    setStaleRoomNotice(null);
  }, []);

  // A `sessionId` change alone is NOT proof that the joined call ended:
  // `getCurrentOrUpcomingSessionForWorkspace` drops a session once its
  // `scheduledAt` is more than four hours in the past, even when the
  // call started late and is still inside its `callStartedAt + 4h`
  // window. The workspace selector can therefore stop returning the
  // session we are legitimately still in (Greptile P1 on this PR).
  // Subscribe to the joined session's own row and require an
  // authoritative `callEndedAt` / `deletedAt` before forcing the
  // departure.
  //
  // `null` is ambiguous: `api.sessions.getSessionById` also returns
  // null when `ctx.auth.getUserIdentity()` is empty (transient token
  // refresh / expiry), so a null row alone must not eject a live call.
  // Treat it as "row is gone" only when the workspace selector has
  // already moved to a DIFFERENT active call, which means a new session
  // replaced the deleted one.
  const joinedSessionQuery = useQuery(
    convexQuery(
      api.sessions.getSessionById,
      joinedSessionId ? { id: joinedSessionId } : "skip"
    )
  );
  const joinedSessionDoc = joinedSessionQuery.data;
  const joinedSessionEnded =
    (joinedSessionDoc !== undefined &&
      joinedSessionDoc !== null &&
      (joinedSessionDoc.callEndedAt !== undefined ||
        joinedSessionDoc.deletedAt !== undefined)) ||
    (joinedSessionDoc === null &&
      sessionStatus === "active" &&
      sessionId !== null &&
      String(sessionId) !== String(joinedSessionId));

  // Track the latest session/workspace for the unmount cleanup path,
  // which runs after React has cleared local state. Without refs, the
  // cleanup closure would capture the values from when the call
  // effect first fired, not the current values.
  const latestSessionIdRef = useRef<Id<"sessions"> | null>(null);
  const latestWorkspaceIdRef = useRef<Id<"workspaces"> | null>(null);
  const didJoinRef = useRef(false);

  useEffect(() => {
    latestSessionIdRef.current = sessionId;
    latestWorkspaceIdRef.current = workspaceId;
  }, [sessionId, workspaceId]);

  // Mirror Daily's local device state into React state so consumers
  // don't need access to the `daily` call object. `meetingState` is
  // included so we re-sync immediately after `join()` completes —
  // `daily` is the same object reference before and after
  // `daily.join()`, so without this dependency the effect would not
  // fire on join and `isMuted` could be stale.
  useEffect(() => {
    if (!daily) return;
    setIsMuted(!daily.localAudio());
    setIsCameraOff(!daily.localVideo());
  }, [daily, meetingState]);

  // Track meeting-state transitions into our higher-level `status`.
  //
  // PR #4c-4 follow-up: when `meetingState === "left-meeting"` fires
  // synchronously after `await daily.leave()` resolves, mapping to
  // `"idle"` here races `endCall.mutateAsync` (still in flight). Status
  // flips to `"idle"` while the session is still cached as `"active"`,
  // so the overlay stays visible AND `<VideoCall>` shows the
  // loading-state "Preparing call…" branch (it gates on
  // `status === "idle" || "joining" || "leaving"`). Suppress the
  // `left-meeting → idle` mapping when we've latched
  // `hasProgrammaticallyLeft` — `leave()` owns the terminal
  // `status: "idle"` transition once `endCall` completes. The mapping
  // still fires for network-drop-style "left-meeting" events that
  // arrive WITHOUT a programmatic leave (e.g., Daily lost the WebSocket
  // mid-call) because `hasProgrammaticallyLeft` stays false in that
  // path, surfacing the error UI via the existing `useVideoCall.join`
  // re-entrancy guard.
  //
  // PR platform-call-bugs round 7 P2: when the disconnect path
  // fires (network drop, Daily lost the WebSocket mid-call), the
  // chat is missing a "left" notice because the user did not
  // call `leave()` programmatically. Mint a fresh nonce and
  // post the "left" notice from this branch too so the chat
  // accurately reflects the user's departure. The mutation is
  // idempotent server-side (the nonce is consumed on use), so a
  // rapid leave + unmount double-fire cannot write two notices.
  useEffect(() => {
    if (meetingState === "joined-meeting") {
      // Only mirror Daily's `joined-meeting` while this hook still
      // owns a joined session. During the stale-room cleanup below we
      // clear `joinedSessionId` (and latch `hasProgrammaticallyLeft`)
      // while Daily may briefly keep reporting `joined-meeting`; without
      // these guards the cleanup's `leaving`/`idle` state is overwritten.
      if (!hasProgrammaticallyLeft && joinedSessionId) {
        setStatus("joined");
      }
    } else if (meetingState === "joining-meeting") {
      setStatus("joining");
    } else if (meetingState === "left-meeting") {
      if (hasProgrammaticallyLeft) return;
      // Non-programmatic disconnect: surface a "left" notice via
      // the prepare + record chain so the chat reflects the user's
      // departure. The server-side nonce TTL (30s) and consumed
      // flag prevent duplicate writes if the unmount cleanup
      // also fires for the same session.
      if (workspaceId && sessionId && didJoinRef.current) {
        prepareCallPresenceMutateRef.current(
          { workspaceId, sessionId, kind: "left" },
          {
            onSuccess: (nonceId) => {
              recordCallPresenceMutateRef.current({
                workspaceId,
                sessionId,
                kind: "left",
                nonceId,
              });
            },
          }
        );
        didJoinRef.current = false;
      }
      // A non-programmatic departure means we are no longer in the
      // room. Clear the joined-session marker so the mismatch effect
      // below doesn't treat the (now stale) id as "still joined" and
      // fire a second `daily.leave()`.
      setJoinedSessionId(null);
      setStatus("idle");
    }
  }, [meetingState, hasProgrammaticallyLeft, joinedSessionId, workspaceId, sessionId]);

  // P1 video-call rejoin fix (Tech Queue id 33).
  //
  // Scenario: the instructor presses End Call. The student's client is
  // still joined to the old Daily room, and the workspace's
  // current/upcoming session moves on — to a new ad-hoc call, a future
  // scheduled session, or `null`. `useVideoCall` never left the old
  // room, so `meetingState` stayed `"joined-meeting"` and `status`
  // stayed `"joined"` forever. Two things then deadlock:
  //
  //   1. `<VideoCallProvider>`'s gated auto-join only runs when
  //      `status === "idle"`, so the student could never be pulled into
  //      the instructor's new call.
  //   2. The "incoming call" toast / `?join=` deep link sets a request,
  //      but the auto-join effect keeps bailing on the same guard.
  //
  // Only a hard reload fixed it (unmount cleanup left the room and reset
  // state). This effect detects the mismatch — we joined session A, the
  // hook now tracks session B (or null) — leaves the room WITHOUT
  // calling `endCall` (session A is already over server-side, so ending
  // it again would be a duplicate write) and resets to `"idle"` so the
  // normal join paths can take over. The departure is surfaced through
  // `staleRoomNotice` for a user-visible banner.
  useEffect(() => {
    if (!daily) return;
    if (!joinedSessionId) return;
    if (String(joinedSessionId) === String(sessionId)) return;
    if (staleRoomLeaveInFlightRef.current) return;
    // Only leave once the server says the joined session is over. See
    // the `joinedSessionQuery` comment above: the workspace selector
    // can legitimately stop returning a still-active session.
    if (!joinedSessionEnded) return;
    // A user-initiated `leave()` (or one that is mid-flight) owns its
    // own teardown and already clears `joinedSessionId`. Don't treat it
    // as a stale room or show the "call ended" banner for a voluntary
    // hangup.
    if (hasProgrammaticallyLeft) return;
    if (statusRef.current === "leaving") return;

    staleRoomLeaveInFlightRef.current = true;
    const previousSessionId = joinedSessionId;
    const currentSessionId = sessionId;

    // Latch the programmatic-leave guard BEFORE awaiting `daily.leave()`
    // so the `left-meeting` mapping above doesn't post a "left" presence
    // notice for a call the user didn't choose to leave, or race this
    // cleanup's terminal `status: "idle"`.
    setHasProgrammaticallyLeft(true);
    statusRef.current = "leaving";
    setStatus("leaving");
    didJoinRef.current = false;

    void (async () => {
      try {
        await daily.leave();
      } catch (err) {
        await reportCallFailure({
          stage: "stale-room.leave",
          error: err,
          level: "warn",
          message:
            "Failed to leave the previous session's Daily room; forcing local state reset",
          context: { previousSessionId, currentSessionId, workspaceId },
        });
      } finally {
        setJoinedSessionId(null);
        setParticipantCount(0);
        setRemoteParticipantName(null);
        remoteSessionIdRef.current = null;
        setStaleRoomNotice({ previousSessionId, currentSessionId });
        statusRef.current = "idle";
        setStatus("idle");
        // This was not a user-initiated leave, so the next session is
        // allowed to auto-join. Without this reset the provider's
        // auto-join effect would stay blocked for a session that
        // replaces the old one in a single transition.
        setHasProgrammaticallyLeft(false);
        staleRoomLeaveInFlightRef.current = false;
      }
    })();
  }, [daily, hasProgrammaticallyLeft, joinedSessionEnded, joinedSessionId, sessionId, sessionStatus, status, workspaceId]);

  // Reset per-session state when the session changes (e.g. switching
  // workspaces or after a previous call ended).
  useEffect(() => {
    setRemoteParticipantName(null);
    setDurationSeconds(0);
    setParticipantCount(0);
    setErrorMessage(null);
  }, [sessionId]);

  // Duration ticker. Re-renders once per second while joined. The
  // interval is cleared on status change or unmount so it doesn't
  // leak.
  useEffect(() => {
    if (status !== "joined") return;
    const interval = window.setInterval(() => {
      setDurationSeconds((prev) => prev + 1);
    }, 1_000);
    return () => {
      window.clearInterval(interval);
    };
  }, [status]);

  const join = useCallback(async (): Promise<void> => {
    if (!enabled || !roomName || !sessionId) return;
    if (!daily) {
      setErrorMessage("Video provider not ready. Please retry in a moment.");
      setStatus("error");
      return;
    }
    // Re-entrancy guard: bail if a join/leave round is in flight or
    // the call is already joined. Two rapid callers (auto-join
    // effect re-fire, button double-click) can both pass the
    // provider-level `call.status !== "idle"` check before this
    // hook's `setStatus("joining")` has committed, causing duplicate
    // token fetches. `statusRef.current` updates synchronously below
    // so the second caller sees `"joining"` / `"joined"` / `"leaving"`
    // and bails. `"idle"` and `"error"` both allow entry — the
    // latter so the Retry button works after a failed join.
    if (
      statusRef.current === "joining" ||
      statusRef.current === "joined" ||
      statusRef.current === "leaving"
    ) {
      return;
    }
    statusRef.current = "joining";
    setErrorMessage(null);
    setStatus("joining");
    // Greptile round 6 P2: if the previous call dropped without a
    // programmatic leave (e.g., Daily disconnected, network blip),
    // `participantCount` and `remoteParticipantName` may still hold
    // stale values from that call. Reset BEFORE daily.join() so a
    // rejoin starts from a clean slate — the functional update
    // below adds +1 for the local user without inheriting the
    // dropped call's participant count. Remote observer events
    // fired during the pending period accumulate on top.
    setRemoteParticipantName(null);
    setParticipantCount(0);
    try {
      const raw = await getVideoToken(roomName);
      const parsed = tokenResponseSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error("Invalid token response from server.");
      }
      const token = parsed.data.token;

      const domain = process.env.NEXT_PUBLIC_DAILY_DOMAIN ?? DEFAULT_DAILY_DOMAIN;
      const roomUrl = `https://${domain}/${roomName}`;
      // Camera off by default — users opt in via the webcam button.
      // `startVideoOff` tells Daily not to auto-start the camera on
      // this join, so there's no flash of video before we can call
      // setLocalVideo. Audio stays on so participants can join the
      // conversation hands-free without an extra click.
      await daily.join({ url: roomUrl, token, startVideoOff: true });
      setIsCameraOff(true);
      setJoinedSessionId(sessionId);
      // A successful join of the current session supersedes any
      // "your previous call ended" banner.
      setStaleRoomNotice(null);
      didJoinRef.current = true;
      // PR platform-call-bugs: account for the local user in the
      // participant count. Daily does not fire `participant-joined`
      // for the local user, so without this the indicator chip
      // would stay at 0 until a remote joiner arrived. Use a
      // functional update so any remote joiners whose
      // `participant-joined` event already fired during the pending
      // period are preserved (Greptile round 5 P2): if a remote
      // joined while `daily.join()` was in flight, the observer
      // already incremented the count; we add +1 for the local
      // user without clobbering that increment.
      setParticipantCount((prev) => prev + 1);
      // PR platform-call-bugs round 2: post a self-authored "joined
      // the call" system message so workspace chat captures the
      // first join even when nobody is observing yet. Only the
      // joiner writes (not remote observers), so there's no risk
      // of duplicate entries when both A and B are present.
      //
      // Greptile round 3: the actor name is resolved server-side
      // from the caller's `users` row — we no longer pass a client-
      // supplied `systemActorName`. This prevents a malicious
      // participant from impersonating someone else in chat.
      //
      // Greptile round 7 P1+Security: mint a fresh nonce first
      // and pass its id to the record mutation. Without this the
      // server rejects the record call. We chain the two via the
      // prepare mutation's resolved id rather than awaiting the
      // record itself so a transient server failure on the
      // presence write does not roll back the just-successful
      // join. `onError` above surfaces failures to observability.
      if (workspaceId && sessionId) {
        prepareCallPresenceMessage.mutate(
          { workspaceId, sessionId, kind: "joined" },
          {
            onSuccess: (nonceId) => {
              recordCallPresenceMessage.mutate({
                workspaceId,
                sessionId,
                kind: "joined",
                nonceId,
              });
            },
          }
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setErrorMessage(message);
      // Reset `statusRef.current` synchronously alongside
      // `setStatus("error")` so a rapid Retry click (or any caller
      // that invokes `join()` before the React commit lands) is not
      // silently blocked by the re-entrancy guard above. The
      // mirror `useEffect` will eventually overwrite this with the
      // committed `"error"`, so the manual write is purely a
      // synchronous fallback for the in-between window.
      statusRef.current = "error";
      setStatus("error");
      await reportCallFailure({
        stage: "join",
        error: err,
        level: "error",
        message: "Failed to join video call",
        context: { workspaceId, sessionId, roomName },
      });
      throw err;
    }
  }, [daily, enabled, prepareCallPresenceMessage, recordCallPresenceMessage, roomName, sessionId, workspaceId]);

  const leave = useCallback(async (): Promise<void> => {
    if (!daily) return;
    if (meetingState !== "joined-meeting") {
      // We never successfully joined this session — don't burn the
      // `endCall` mutation by claiming we did.
      // Mirror `join()`'s synchronous statusRef pattern so a rapid
      // `join()` after this short-circuit isn't blocked by a stale
      // ref value. But don't clobber a `"joining"` or `"leaving"`
      // statusRef value — an in-flight join/leave is managing its
      // own status transitions, and resetting would reopen the
      // re-entrancy guard at the top of `join()`, allowing a
      // duplicate `GET /api/video/token/...` fetch to race the
      // first one.
      if (statusRef.current !== "joining" && statusRef.current !== "leaving") {
        // Don't reset to "idle" — that's what triggers the auto-join
        // effect in <VideoCallProvider> to immediately retry the
        // failed join, looping `GET /api/video/token/...` until the
        // server-side guard (callEndedAt set, or instructor userId
        // mismatch) 403s again. Instead, keep the current status so
        // the auto-join effect's `call.status !== "idle"` guard
        // blocks the retry. The `join()` re-entrancy guard already
        // accepts `"error"` so the Retry button still works.
        //
        // When the user clicked Leave specifically because they
        // want OUT (not Retry), also fire `endCall` so the session
        // is marked ended server-side — the `["convexQuery",
        // "sessions:..."]` query refetch (triggered by the
        // `endCall.onSuccess` predicate above) makes `session` null,
        // the auto-join effect short-circuits on `!session`, and the
        // overlay unmounts via `useIsCallOverlayVisible`. Without
        // this, the user is stuck on the error UI with no way back
        // to the workspace.
        if (statusRef.current === "error" && sessionId) {
          endCall.mutateAsync({ sessionId }).catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            void reportError({
              source: "useVideoCall.leave.endCall",
              error: err instanceof Error ? err : new Error(message),
              level: "warn",
              message: "endCall from leave-from-error path failed; session may remain active server-side",
              context: { workspaceId, sessionId },
            });
          });
        }
      }
      return;
    }
    statusRef.current = "leaving";
    setStatus("leaving");
    // PR #4c-4: latch the auto-join guard BEFORE awaiting `daily.leave()`
    // so the provider's auto-join effect can't fire when
    // `meetingState === "left-meeting"` flips `status` to `"idle"`
    // before `endCall` completes. Without this, `call.status === "idle"`
    // AND a still-cached `"active"` session both become true and the
    // auto-join effect issues a duplicate `GET /api/video/token/...`
    // request that races `endCall` for the server — `endCall` wins
    // and sets `callEndedAt`, so the token endpoint returns null and
    // the request 403s.
    setHasProgrammaticallyLeft(true);
    // PR platform-call-bugs round 7 P2: clear `didJoinRef.current`
    // BEFORE awaiting `endCall.mutateAsync`. The unmount cleanup
    // path (line ~601) checks this ref before posting a "left"
    // notice — if it stayed true until after the await, a
    // component unmount racing the in-flight leave() could double-
    // post the notice. Setting it synchronously before the await
    // closes the race window.
    didJoinRef.current = false;
    try {
      await daily.leave();
      if (joinedSessionId) {
        await endCall.mutateAsync({ sessionId: joinedSessionId });
      }
      setJoinedSessionId(null);
      // PR platform-call-bugs round 2: post a self-authored "left
      // the call" system message so the last departure is recorded
      // (no observer client remains to fire `participant-left`).
      // Only the leaver writes; observers stay silent to avoid
      // duplicates when multiple clients observe the same leave.
      //
      // Greptile round 3: the actor name is resolved server-side
      // from the caller's `users` row — we no longer pass a client-
      // supplied `systemActorName`. This prevents a malicious
      // participant from impersonating someone else in chat.
      //
      // Greptile round 7 P1+Security: mint a fresh nonce first
      // and pass its id to the record mutation. Same chain as
      // the join path above; fire-and-forget so a transient
      // server failure does not interrupt the leave flow.
      if (workspaceId && sessionId) {
        prepareCallPresenceMessage.mutate(
          { workspaceId, sessionId, kind: "left" },
          {
            onSuccess: (nonceId) => {
              recordCallPresenceMessage.mutate({
                workspaceId,
                sessionId,
                kind: "left",
                nonceId,
              });
            },
          }
        );
      }
      // PR platform-call-bugs: reset `participantCount` on local
      // leave. Daily fires `participant-left` for the local
      // user too, but `Math.max(prev - 1, 0)` is a no-op when
      // we've already manually adjusted the count above (e.g.,
      // remote decrements brought it to 1). Resetting here
      // guarantees the indicator chip returns to its hidden
      // state when the local user leaves an otherwise-empty
      // room.
      setParticipantCount(0);
      // Synchronously flip statusRef so a rapid rejoin after End Call
      // (e.g., user immediately clicks Join again) doesn't see a
      // stale `"leaving"` value before the `useEffect` mirror fires.
      statusRef.current = "idle";
      setStatus("idle");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await reportCallFailure({
        stage: "leave",
        error: err,
        level: "error",
        message: "Failed to leave video call cleanly",
        context: { workspaceId, sessionId },
      });
      statusRef.current = "error";
      setStatus("error");
      setErrorMessage(message);
    }
  }, [daily, endCall, joinedSessionId, meetingState, prepareCallPresenceMessage, recordCallPresenceMessage, sessionId, workspaceId]);

  // Cleanup on unmount: leave + endCall if we joined. Captured
  // refs for `mutateAsync` and `invalidateQueries` so the cleanup
  // doesn't re-register when mutation state flips mid-call.
  const invalidateSessionsRef = useRef(() => {
    queryClient.invalidateQueries({
      predicate: (q) =>
        q.queryKey[0] === "convexQuery" &&
        typeof q.queryKey[1] === "string" &&
        q.queryKey[1].startsWith("sessions:"),
      refetchType: "all",
    });
  });
  useEffect(() => {
    invalidateSessionsRef.current = () => {
      queryClient.invalidateQueries({
        predicate: (q) =>
          q.queryKey[0] === "convexQuery" &&
          typeof q.queryKey[1] === "string" &&
          q.queryKey[1].startsWith("sessions:"),
        refetchType: "all",
      });
    };
  }, [queryClient]);

  // Cleanup on unmount: leave + endCall if we joined. We depend on
  // `daily` only — `endCall` and `queryClient` are accessed via
  // refs so the cleanup only re-registers when the Daily call
  // instance changes (rare in practice).
  //
  // Greptile round 3 P1 (outside-diff): the unmount cleanup also
  // writes a self-authored "left the call" system message when the
  // user joined but the workspace is unmounting before they could
  // hit the End Call button (e.g. workspace switch, page
  // navigation, error-state auto-remount). Without this, the
  // remote observer's `participant-left` handler used to be the
  // only writer — and there may be no observer left in the room.
  // Fire-and-forget; the workspace/session/role checks inside
  // `recordCallPresenceMessage` will still run server-side, so a
  // stale workspaceId/sessionId just rejects the write without
  // crashing the unmount path.
  useEffect(() => {
    return () => {
      const d = daily;
      if (!d) return;
      const ms = d.meetingState();
      if (ms === "joined-meeting") {
        const sid = latestSessionIdRef.current;
        const wid = latestWorkspaceIdRef.current;
        d.leave().catch(() => {
          /* swallow — unmount path */
        });
        if (sid && didJoinRef.current) {
          endCallMutateRef
            .current({ sessionId: sid })
            .then(() => {
              invalidateSessionsRef.current();
            })
            .catch(() => {
              /* swallow — unmount path */
            });
          // Self-authored departure so the chat captures the user
          // leaving even when there is no observer client in the
          // room to fire `participant-left`. Called via a ref to
          // avoid re-running this cleanup when the mutation's
          // internal state changes (Greptile round 4 P1).
          //
          // Greptile round 7 P1+Security: mint a fresh nonce
          // before recording. The cleanup path uses both
          // prepare + record refs so the unmount flow stays
          // self-contained.
          if (wid) {
            prepareCallPresenceMutateRef.current(
              { workspaceId: wid, sessionId: sid, kind: "left" },
              {
                onSuccess: (nonceId) => {
                  recordCallPresenceMutateRef.current({
                    workspaceId: wid,
                    sessionId: sid,
                    kind: "left",
                    nonceId,
                  });
                },
              }
            );
          }
        }
      }
    };
  }, [daily]);

  const toggleMute = useCallback((): void => {
    const d = daily;
    if (!d) return;
    const next = !d.localAudio();
    d.setLocalAudio(next);
    setIsMuted(!next);
  }, [daily]);

  const toggleCamera = useCallback((): void => {
    const d = daily;
    if (!d) return;
    const next = !d.localVideo();
    d.setLocalVideo(next);
    setIsCameraOff(!next);
  }, [daily]);

  const toggleScreenShare = useCallback((): void => {
    if (isSharingScreen) {
      cancelPendingScreenShare();
      (async () => {
        try {
          await stopScreenShare();
        } catch (err) {
          showScreenShareFailure({
            error: err,
            stage: "screen-share.stop",
            message: "Failed to stop the screen share",
            level: "warn",
          });
        }
      })();
      return;
    }

    // A capture is already in flight (picker open or Daily confirming).
    // Ignore duplicate taps instead of racing a second request against
    // the first one's timer and stream.
    if (screenSharePendingRef.current) return;

    // Daily's `startScreenShare()` no-ops (and emits nothing) when the
    // browser has no `getDisplayMedia`. Explain the limitation instead of
    // leaving an instructor tapping a dead button.
    if (!isScreenShareSupported()) {
      toast.error("Screen sharing isn't available", {
        id: "screen-share-unsupported",
        description: SCREEN_SHARE_UNSUPPORTED_MESSAGE,
        // Longer than the default 4s: this is the only feedback an iPad
        // user gets, and it carries the workaround.
        duration: 10_000,
      });
      // Report once per call — a frustrated user may tap repeatedly and
      // each tap is the same environment fact.
      if (!unsupportedScreenShareReportedRef.current) {
        unsupportedScreenShareReportedRef.current = true;
        void reportCallFailure({
          stage: "screen-share.unsupported",
          error: new Error(
            "getDisplayMedia is not available in this browser"
          ),
          failureKind: "unsupported",
          level: "warn",
          message: "Screen share requested on an unsupported device",
          context: { workspaceId, sessionId },
        });
      }
      return;
    }

    // The API exists, but a touch device can still refuse silently (Daily
    // documents mobile browsers as receive-only even where
    // `getDisplayMedia` is exposed). Watch the two phases separately:
    // the picker appearing, then Daily actually starting the share.
    clearScreenShareWatchdog();
    const armScreenShareWatchdog = (
      delayMs: number,
      source: string,
      description: string
    ): void => {
      clearScreenShareWatchdog();
      screenShareWatchdogRef.current = setTimeout(() => {
        screenShareWatchdogRef.current = null;
        if (isSharingScreenRef.current) return;
        // The request is dead: invalidate a late-resolving capture and
        // release any stream we already own.
        screenCaptureRequestRef.current += 1;
        screenSharePendingRef.current = false;
        stopOwnedScreenStream();
        toast.error("Screen sharing hasn't started", {
          id: "screen-share-did-not-start",
          description,
          duration: 8_000,
        });
        void reportCallFailure({
          stage:
            source === "useVideoCall.toggleScreenShare.captureTimeout"
              ? "screen-share.capture-timeout"
              : "screen-share.timeout",
          error: new Error(
            "No screen-share event within the watchdog window"
          ),
          level: "warn",
          message: "Screen share did not start or cancel",
          context: { workspaceId, sessionId },
        });
      }, delayMs);
    };
    const touchDevice = isTouchPrimaryDevice();
    const selfCapture = ENABLE_TOUCH_SCREEN_SHARE_FALLBACK && touchDevice;
    if (selfCapture) {
      armScreenShareWatchdog(
        SCREEN_SHARE_PICKER_WATCHDOG_MS,
        "useVideoCall.toggleScreenShare.captureTimeout",
        SCREEN_SHARE_PICKER_DID_NOT_OPEN_MESSAGE
      );
    } else if (touchDevice) {
      // Kill switch is off: keep the #1076 behaviour so a tablet still
      // gets an explanation when Daily silently ignores the request.
      armScreenShareWatchdog(
        SCREEN_SHARE_START_WATCHDOG_MS,
        "useVideoCall.toggleScreenShare.timeout",
        SCREEN_SHARE_PICKER_DID_NOT_OPEN_MESSAGE
      );
    }

    // Daily's call machine treats mobile as receive-only even on iPadOS
    // 27+, where Safari finally exposes getDisplayMedia. Capture the
    // stream ourselves and use Daily's documented `mediaStream` path
    // (`DailyStartScreenShareFromStream`). Without this, the request is a
    // silent no-op.
    if (selfCapture) {
      const { mediaDevices } = navigator;
      // Mark pending before capture so a second tap is ignored while the
      // system picker is open.
      screenSharePendingRef.current = true;
      const requestId = ++screenCaptureRequestRef.current;
      // Invoked synchronously from the tap/keypress: getDisplayMedia
      // requires transient user activation, and an `await` before this
      // call would lose it.
      let capture: Promise<MediaStream>;
      try {
        capture = mediaDevices.getDisplayMedia({ video: true });
      } catch (err) {
        cancelPendingScreenShare();
        showScreenShareFailure({
          error: err,
          stage: "screen-share.capture",
          message: "getDisplayMedia threw before returning a stream",
        });
        return;
      }
      capture
        .then((stream) => {
          // The request was abandoned while the picker was open (leave,
          // session change, unmount, or the picker timeout). Do not start
          // a share after the fact — release the capture immediately.
          if (requestId !== screenCaptureRequestRef.current) {
            for (const track of stream.getTracks()) track.stop();
            return;
          }
          const [videoTrack] = stream.getVideoTracks();
          if (!videoTrack) {
            for (const track of stream.getTracks()) track.stop();
            cancelPendingScreenShare();
            showScreenShareFailure({
              error: new Error("getDisplayMedia returned no video track"),
              stage: "screen-share.capture",
              failureKind: "device-unavailable",
              message: "Screen capture returned no video track",
              description:
                "This device did not return a screen video track. Check that a display is connected, then try again.",
            });
            return;
          }
          stopOwnedScreenStream();
          screenStreamRef.current = stream;
          // Safari's system "Stop sharing" control ends the track.
          videoTrack.addEventListener(
            "ended",
            handleOwnedScreenTrackEnded
          );
          try {
            startScreenShare({
              mediaStream: stream,
              // Illustration software is closer to motion + detail than
              // to static slides; Daily's balanced preset is the closest
              // match to its desktop default.
              screenVideoSendSettings: "motion-and-detail-balanced",
            });
          } catch (err) {
            cancelPendingScreenShare();
            showScreenShareFailure({
              error: err,
              stage: "screen-share.start-from-stream",
              message: "Daily rejected the captured screen stream",
            });
            return;
          }
          // Stream is handed over; now wait for Daily to confirm it is
          // sharing. Separate from the picker window so a slow selection
          // cannot fire this while the user is still choosing.
          armScreenShareWatchdog(
            SCREEN_SHARE_START_WATCHDOG_MS,
            "useVideoCall.toggleScreenShare.timeout",
            SCREEN_SHARE_DID_NOT_START_MESSAGE
          );
          // Breadcrumb for the on-device rollout: proves the fallback was
          // reached even when the remote side never receives a frame.
          void reportInfo({
            source: "useVideoCall.toggleScreenShare.selfCapture",
            message: "Handed a self-captured screen stream to Daily",
            level: "info",
            context: {
              workspaceId,
              sessionId,
              userAgent: navigator.userAgent,
            },
          });
        })
        .catch((err: unknown) => {
          if (requestId !== screenCaptureRequestRef.current) {
            // Abandoned request; cleanup already ran.
            return;
          }
          cancelPendingScreenShare();
          if (isScreenSharePickerDismissal(err)) {
            // Only a deliberate AbortError lands here now. Permission
            // denials (NotAllowedError) fall through to the blocked toast
            // below — treating them as a dismissal is what made the Dec 11
            // failure silent.
            void reportCallFailure({
              stage: "screen-share.capture",
              error: err,
              level: "warn",
              message: "Screen share picker dismissed",
              context: { workspaceId, sessionId, failureKind: "cancelled" },
            });
            return;
          }
          showScreenShareFailure({
            error: err,
            stage: "screen-share.capture",
            message: "getDisplayMedia rejected",
          });
        });
      return;
    }

    (async () => {
      try {
        await startScreenShare();
      } catch (err) {
        clearScreenShareWatchdog();
        showScreenShareFailure({
          error: err,
          stage: "screen-share.start",
          message: "Daily startScreenShare rejected",
        });
      }
    })();
  }, [
    clearScreenShareWatchdog,
    cancelPendingScreenShare,
    handleOwnedScreenTrackEnded,
    isSharingScreen,
    showScreenShareFailure,
    startScreenShare,
    stopOwnedScreenStream,
    stopScreenShare,
    sessionId,
    workspaceId,
  ]);

  // The permission toast's "Try again" action must invoke the latest
  // toggle handler (the callback closes over the current share state).
  useEffect(() => {
    screenShareRetryRef.current = toggleScreenShare;
  }, [toggleScreenShare]);

  // Any recorded outcome means the user got feedback from the platform:
  // stop the watchdog so it cannot toast over a successful share or a
  // deliberate picker cancellation.
  useDailyEvent(
    "local-screen-share-started",
    useCallback(() => {
      screenSharePendingRef.current = false;
      clearScreenShareWatchdog();
      toast.dismiss("screen-share-permission-blocked");
    }, [clearScreenShareWatchdog])
  );

  useDailyEvent(
    "local-screen-share-canceled",
    useCallback(() => {
      // A cancel after a successful capture (Daily refusing the stream)
      // must not leave the OS capture indicator on.
      cancelPendingScreenShare();
    }, [cancelPendingScreenShare])
  );

  useDailyEvent(
    "local-screen-share-stopped",
    useCallback(() => {
      cancelPendingScreenShare();
    }, [cancelPendingScreenShare])
  );

  // Track participant count + remote name. Key identity by
  // `session_id` (not `user_name`) so a mid-call `setUserName` does
  // not corrupt our tracking. The remote session id is mirrored to a
  // ref so the participant-left handler can compare against the
  // latest value. Daily does NOT fire `participant-joined` for the
  // local user on join, so we initialize the count to 1 from
  // `join()`'s success path; remote joins / leaves increment and
  // decrement via these handlers.
  useDailyEvent(
    "participant-joined",
    useCallback(
      (evt: {
        participant: {
          session_id?: string;
          user_name?: string;
          local?: boolean;
        };
      }) => {
        if (evt.participant.local) {
          // Local join is handled in `join()`'s success path; this
          // event is here for defensive counter bookkeeping if Daily
          // ever starts firing it. Skip to avoid double-counting.
          return;
        }
        setParticipantCount((prev) => prev + 1);
        if (evt.participant.session_id) {
          remoteSessionIdRef.current = evt.participant.session_id;
          if (evt.participant.user_name) {
            setRemoteParticipantName(evt.participant.user_name);
          }
        }
        // System-message writes live in `join()` / `leave()` so
        // each participant authors their own event exactly once.
        // Observers stay silent — otherwise two clients present
        // in the same call would each write the same join/leave
        // notice for every remote transition, doubling the chat
        // history. See the round-2 comment on
        // `recordCallPresenceMessage` above.
      },
      []
    )
  );

  useDailyEvent(
    "participant-left",
    useCallback(
      (evt: {
        participant: {
          session_id?: string;
          user_name?: string;
          local?: boolean;
        };
      }) => {
        if (evt.participant.local) {
          // Local leave is handled in `leave()`'s success path
          // (which resets `participantCount` to 0 and posts the
          // self-authored "left the call" system message). Skip
          // here to avoid double-decrement.
          return;
        }
        setParticipantCount((prev) => Math.max(prev - 1, 0));
        // Only clear the remote name if the leaving participant's
        // session_id matches the one we recorded — name changes via
        // setUserName won't match.
        if (
          evt.participant.session_id &&
          evt.participant.session_id === remoteSessionIdRef.current
        ) {
          remoteSessionIdRef.current = null;
          setRemoteParticipantName(null);
        }
        // System-message writes live in `join()` / `leave()` (see
        // the comment in the `participant-joined` handler above).
      },
      []
    )
  );

  return useMemo<UseVideoCallResult>(
    () => ({
      status,
      isMuted,
      isCameraOff,
      isScreenSharing: isSharingScreen,
      participantCount,
      remoteParticipantName,
      errorMessage,
      durationSeconds,
      joinedSessionId,
      hasProgrammaticallyLeft,
      staleRoomNotice,
      dismissStaleRoomNotice,
      join,
      leave,
      toggleMute,
      toggleCamera,
      toggleScreenShare,
    }),
    [
      status,
      isMuted,
      isCameraOff,
      isSharingScreen,
      participantCount,
      remoteParticipantName,
      errorMessage,
      durationSeconds,
      joinedSessionId,
      hasProgrammaticallyLeft,
      staleRoomNotice,
      dismissStaleRoomNotice,
      join,
      leave,
      toggleMute,
      toggleCamera,
      toggleScreenShare,
    ]
  );
}
