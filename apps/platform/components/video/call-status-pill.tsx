"use client";

import { useCallback, useEffect, useState } from "react";
import { useUser } from "@clerk/nextjs";
import {
  Phone,
  PhoneOff,
  Video,
  VideoOff,
  Loader2,
  AlertTriangle,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ConsentModal } from "@/components/video/consent-modal";
import { useVideoCallContext } from "@/lib/video/video-context";
import { cn } from "@/lib/utils";
import { reportError } from "@/lib/observability";
import { postVideoConsent } from "@/lib/queries/api-client";
import type { Id } from "@/convex/_generated/dataModel";

/**
 * Format `seconds` as `HH:MM:SS` for calls that cross the 1-hour
 * mark (PR #3 sessions can run up to 4 hours per the join window),
 * and `MM:SS` for shorter calls. Zero-pads each segment so the
 * duration chip's monospace width stays stable.
 */
function formatDuration(seconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const pad = (n: number) => n.toString().padStart(2, "0");
  if (hours > 0) {
    return `${pad(hours)}:${pad(minutes)}:${pad(secs)}`;
  }
  return `${pad(minutes)}:${pad(secs)}`;
}

/**
 * Format the countdown label for a scheduled session. Mirrors
 * `formatDuration` granularity — seconds when under a minute, minutes
 * when under an hour, hours when under a day, days beyond.
 */
function formatCountdown(msUntil: number): string {
  const clamped = Math.max(0, msUntil);
  const minutes = Math.floor(clamped / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  if (minutes >= 60 * 24) {
    const days = Math.floor(minutes / (60 * 24));
    return `Opens in ${days}d`;
  }
  if (minutes >= 60) {
    return `Opens in ${Math.ceil(minutes / 60)}h`;
  }
  if (minutes >= 1) {
    return `Opens in ${minutes}m ${seconds.toString().padStart(2, "0")}s`;
  }
  return `Opens in ${seconds}s`;
}

/**
 * Inline status indicator + Join/End button for the workspace UI.
 *
 * Three visual states:
 *   - `active`     → green dot + duration timer + End Call button (red)
 *   - `joinable`   → blue dot + "Join Call" button (primary)
 *   - `scheduled`  → gray dot + countdown chip + disabled "Scheduled" button
 *   - error/idle   → muted "—" + tooltip-style error
 *
 * Used in the action row between the workspace header Card and the
 * TabsList. The full VideoPanel mounts below the tabs only when
 * `status === "joined"`.
 *
 * PR #4a: the instructor Join button opens a consent modal before
 * proceeding so the starter can choose their recording preference.
 * The student joins directly — they are notified in-call only when a
 * recording is actively running (see `RecordingConsentNotice`). The
 * instructor's choice is persisted via
 * `POST /api/video/consent/[sessionId]` so the Daily room's
 * `enable_recording` flag matches on the next room creation.
 */
export function CallStatusPill({
  className,
}: {
  className?: string;
}): React.ReactElement | null {
  const {
    session,
    status,
    durationSeconds,
    errorMessage,
    join,
    leave,
  } = useVideoCallContext();
  // Used to gate the student-only "Waiting for instructor" branch.
  // We compare Clerk user id against `session.studentId` (mirrors
  // `convex/sessions.CurrentOrUpcomingSession.studentId`). Both
  // fields must be present before the role-specific affordance can
  // render — without `isLoaded`, the pill would briefly render the
  // instructor Join button for a student (or vice-versa) before
  // Clerk resolves the identity on mount. We early-return a muted
  // placeholder until both are ready.
  const { user, isLoaded } = useUser();

  // Tick once per second so the countdown chip ("Opens in 4m 30s")
  // updates without requiring a parent re-render. The interval is
  // only mounted when the pill is in the "scheduled" state.
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!session || session.status !== "scheduled") return;
    const interval = window.setInterval(() => {
      setNow(Date.now());
    }, 1_000);
    return () => {
      window.clearInterval(interval);
    };
  }, [session]);

  // PR #4a: consent modal state. The pill owns the modal lifecycle so
  // it stays adjacent to the Join button that triggers it.
  const [consentOpen, setConsentOpen] = useState(false);
  // We capture the sessionId at the moment Join was clicked so the
  // modal knows which session to persist consent for even if `session`
  // changes (e.g., another tab starts a call) before the user confirms.
  const [pendingJoinSessionId, setPendingJoinSessionId] = useState<
    Id<"sessions"> | null
  >(null);

  // The session's instructor is the call starter and still chooses
  // their recording preference before joining (e.g. to start a
  // scheduled call without recording). The student is the joiner: they
  // join directly and only get a recording consent notice in-call when
  // a recording is actually active (RecordingConsentNotice).
  const isInstructor = Boolean(
    isLoaded && user && session && user.id !== session.studentId
  );

  const handleJoinClick = useCallback((): void => {
    if (!session) return;
    if (isInstructor) {
      setPendingJoinSessionId(session.sessionId);
      setConsentOpen(true);
      return;
    }
    void join().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      toast.error("Could not join call", { description: message });
    });
  }, [isInstructor, join, session]);

  const handleConsentResolved = useCallback(
    async (consent: boolean): Promise<void> => {
      const target = pendingJoinSessionId;
      setConsentOpen(false);
      setPendingJoinSessionId(null);
      if (!target) return;
      try {
        await postVideoConsent(target, consent);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await reportError({
          source: "CallStatusPill.handleConsentResolved",
          error: err instanceof Error ? err : new Error(message),
          level: "error",
          message: "Failed to save consent before joining",
          context: { sessionId: target, consent },
        });
        toast.error("Could not save consent choice", { description: message });
        return;
      }
      if (pendingJoinSessionId === null && target !== null) {
        return;
      }
      try {
        await join();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error("Could not join call", { description: message });
      }
    },
    [join, pendingJoinSessionId]
  );

  const handleConsentCancel = useCallback((): void => {
    setConsentOpen(false);
    setPendingJoinSessionId(null);
  }, []);

  if (!session) {
    return null;
  }

  // While Clerk is still resolving the current user, we can't tell
  // whether to render the instructor Join button or the student
  // Waiting pill. Render a non-actionable muted placeholder so the
  // role-specific branch can't flash the wrong affordance on mount.
  if (!isLoaded || user === null) {
    return (
      <div
        className={cn(
          "inline-flex items-center gap-2 rounded-full border bg-muted/40 px-3 py-1.5 text-sm text-muted-foreground",
          className
        )}
        aria-label="Loading call status"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Loading call status
      </div>
    );
  }

  const isInCall =
    status === "joined" || status === "joining" || status === "leaving";
  const isError = status === "error";

  // Default consent for the modal: if a previous consent was captured,
  // match it; otherwise default to ON (matches the booking form's
  // `recordingConsent: true` default — see
  // `apps/platform/components/calendar/book-session-form.tsx:139`).
  const defaultConsent = session.recordingConsent ?? true;

  const consentModal = isInstructor ? (
    <ConsentModal
      open={consentOpen}
      defaultRecording={defaultConsent}
      onResolved={(consent) => {
        void handleConsentResolved(consent);
      }}
      onCancel={handleConsentCancel}
    />
  ) : null;

  if (isInCall) {
    return (
      <>
        <div className={cn("flex items-center gap-3", className)}>
          <div className="flex items-center gap-2 rounded-full border bg-card px-3 py-1.5 text-sm">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
            </span>
            <span className="font-medium">In call</span>
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {formatDuration(durationSeconds)}
            </span>
          </div>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={() => void leave()}
            disabled={status === "leaving"}
          >
            <PhoneOff className="h-4 w-4" />
            End Call
          </Button>
        </div>
        {consentModal}
      </>
    );
  }

  if (isError) {
    return (
      <>
        <div className={cn("flex items-center gap-3", className)}>
          <div className="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-1.5 text-sm text-destructive">
            <AlertTriangle className="h-4 w-4" />
            <span className="truncate max-w-[200px]" title={errorMessage ?? "Call error"}>
              {errorMessage ?? "Call error"}
            </span>
          </div>
          <Button
            type="button"
            variant="default"
            size="lg"
            onClick={handleJoinClick}
            className="font-semibold text-base shadow-sm"
          >
            <Phone className="h-5 w-5" />
            Retry joining
          </Button>
        </div>
        {consentModal}
      </>
    );
  }

  if (session.status === "active") {
    return (
      <>
        <div className={cn("flex items-center gap-3", className)}>
          <div className="flex items-center gap-2 rounded-full border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-sm font-medium text-destructive">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-destructive opacity-75" />
              <span className="relative inline-flex h-full w-full rounded-full bg-destructive" />
            </span>
            Call in progress
          </div>
          <Button
            type="button"
            variant="destructive"
            size="lg"
            onClick={handleJoinClick}
            className="animate-pulse font-semibold text-base shadow-sm"
          >
            <Video className="h-5 w-5" />
            Join video call
          </Button>
        </div>
        {consentModal}
      </>
    );
  }

  if (session.status === "joinable") {
    return (
      <>
        <div className={cn("flex items-center gap-3", className)}>
          <div className="flex items-center gap-2 rounded-full border border-blue-500/30 bg-blue-500/10 px-3 py-1.5 text-sm font-medium text-blue-600">
            <span className="relative flex h-2.5 w-2.5 rounded-full bg-blue-500" />
            Call is ready
          </div>
          <Button
            type="button"
            variant="default"
            size="lg"
            onClick={handleJoinClick}
            className="bg-blue-600 text-white hover:bg-blue-700 font-semibold text-base shadow-sm"
          >
            <Phone className="h-5 w-5" />
            Join video call
          </Button>
        </div>
        {consentModal}
      </>
    );
  }

  // scheduled (future, not yet in window) — use the tick `now` so the
  // countdown stays fresh without a parent re-render.
  const msUntil = session.windowOpensAt - now;
  return (
    <>
      <div className={cn("flex items-center gap-2", className)}>
        <div className="flex items-center gap-2 rounded-full border bg-card px-3 py-1.5 text-sm text-muted-foreground">
          <VideoOff className="h-4 w-4" />
          <span className="font-mono tabular-nums">
            {formatCountdown(msUntil)}
          </span>
        </div>
        <Button type="button" variant="outline" size="sm" disabled>
          <Loader2 className="h-4 w-4" />
          Scheduled
        </Button>
      </div>
      {consentModal}
    </>
  );
}
