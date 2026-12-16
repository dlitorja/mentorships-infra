"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useUser } from "@clerk/nextjs";
import { useRecording } from "@daily-co/daily-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useVideoCallContext } from "@/lib/video/video-context";
import { postVideoConsent } from "@/lib/queries/api-client";
import { reportError } from "@/lib/observability";

const NOTICE_STORAGE_PREFIX = "huckleberry:recording-consent-notice:";

function storageKey(sessionId: string, userId: string): string {
  return `${NOTICE_STORAGE_PREFIX}${sessionId}:${userId}`;
}

const MAX_STORED_KEYS = 20;

function readHandledRecordings(sessionId: string, userId: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(storageKey(sessionId, userId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

function rememberHandledRecordings(
  sessionId: string,
  userId: string,
  keys: string[]
): void {
  if (typeof window === "undefined") return;
  try {
    const existing = readHandledRecordings(sessionId, userId);
    const merged = Array.from(new Set([...existing, ...keys])).slice(
      -MAX_STORED_KEYS
    );
    window.sessionStorage.setItem(
      storageKey(sessionId, userId),
      JSON.stringify(merged)
    );
  } catch {
    /* storage unavailable — the in-memory cycle guard still dedupes */
  }
}

function getRecordingKeys(args: {
  recordingId?: string;
  recordingStartedDate?: Date;
  sessionId: string;
  sessionRecordingStartedAt: number | null;
}): { strong: string[]; fallback: string } {
  const strong: string[] = [];
  if (args.recordingId) {
    strong.push(`recording:${args.recordingId}`);
  }
  if (
    args.recordingStartedDate instanceof Date &&
    Number.isFinite(args.recordingStartedDate.getTime())
  ) {
    strong.push(`started:${args.recordingStartedDate.getTime()}`);
  }
  if (args.sessionRecordingStartedAt !== null) {
    strong.push(`session-started:${args.sessionRecordingStartedAt}`);
  }
  return { strong, fallback: `session:${args.sessionId}` };
}

/**
 * In-call recording-consent notice for the joiner.
 *
 * Daily broadcasts recording state to every participant. A joiner who
 * arrives while a cloud recording is already running should be told
 * once, at that moment — not pre-join when no recording exists. The
 * notice:
 *   - only renders for the session's student (the joiner) while joined
 *     and Daily reports an active recording;
 *   - dedupes per joiner + active recording across re-renders, rejoin,
 *     and duplicate Daily state updates via sessionStorage;
 *   - persists the joiner's accept/decline through the existing consent
 *     route. Accepting leaves the recording running. Declining turns
 *     combined consent off; the instructor's recording button stops the
 *     already-running recording.
 */
export function RecordingConsentNotice(): React.ReactElement | null {
  const { session, status, joinedSessionId } = useVideoCallContext();
  const { user, isLoaded } = useUser();
  const { isRecording, recordingId, recordingStartedDate } =
    useRecording();

  const [open, setOpen] = useState(false);
  const [isResolving, setIsResolving] = useState(false);
  const [isAllowing, setIsAllowing] = useState(false);
  const activeCycleHandledRef = useRef(false);
  const resolvingRef = useRef(false);
  const allowingRef = useRef(false);

  const sessionId = session?.sessionId ?? null;
  const userId = user?.id ?? null;
  const isJoiner = Boolean(
    isLoaded &&
      user &&
      session &&
      user.id === session.studentId
  );
  const eligible =
    isJoiner &&
    status === "joined" &&
    sessionId !== null &&
    userId !== null &&
    joinedSessionId === sessionId;

  // Reset dedupe state when the call or viewer changes. The component
  // may stay mounted across sessions inside the call overlay.
  useEffect(() => {
    activeCycleHandledRef.current = false;
    resolvingRef.current = false;
    allowingRef.current = false;
    setIsResolving(false);
    setIsAllowing(false);
    setOpen(false);
  }, [sessionId, userId]);

  useEffect(() => {
    if (!isRecording) {
      activeCycleHandledRef.current = false;
      setOpen(false);
      return;
    }
    if (!eligible || !sessionId || !userId) {
      setOpen(false);
      return;
    }

    const { strong, fallback } = getRecordingKeys({
      recordingId,
      recordingStartedDate,
      sessionId,
      sessionRecordingStartedAt: session?.recordingStartedAt ?? null,
    });
    const handled = readHandledRecordings(sessionId, userId);
    // Keep every identifier Daily/Convex reveals for this active
    // recording so a later remount with fewer fields still dedupes.
    const allKeys = [...strong, fallback];
    if (allKeys.some((key) => !handled.includes(key))) {
      rememberHandledRecordings(sessionId, userId, allKeys);
    }

    if (activeCycleHandledRef.current) return;

    // Mark this active-recording cycle handled before touching state so
    // duplicate Daily events/re-renders cannot open a second dialog.
    activeCycleHandledRef.current = true;
    const alreadyHandled =
      strong.length > 0
        ? strong.some((key) => handled.includes(key))
        : handled.includes(fallback);
    if (alreadyHandled) return;
    setOpen(true);
  }, [
    eligible,
    isRecording,
    recordingId,
    recordingStartedDate,
    session?.recordingStartedAt,
    sessionId,
    userId,
  ]);

  const resolve = useCallback(
    async (consent: boolean): Promise<void> => {
      if (!sessionId || !userId || resolvingRef.current) return;
      resolvingRef.current = true;
      setIsResolving(true);
      try {
        await postVideoConsent(sessionId, consent);
        setOpen(false);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error("Could not save recording choice", { description: message });
        void reportError({
          source: "RecordingConsentNotice.resolve",
          error: err instanceof Error ? err : new Error(message),
          level: "error",
          message: "Failed to save in-call recording consent",
          context: { sessionId, consent },
        });
      } finally {
        resolvingRef.current = false;
        setIsResolving(false);
      }
    },
    [sessionId, userId]
  );

  const allowRecording = useCallback(async (): Promise<void> => {
    if (!sessionId || allowingRef.current) return;
    allowingRef.current = true;
    setIsAllowing(true);
    try {
      await postVideoConsent(sessionId, true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error("Could not update recording choice", { description: message });
      void reportError({
        source: "RecordingConsentNotice.allow",
        error: err instanceof Error ? err : new Error(message),
        level: "error",
        message: "Failed to enable recording consent while recording is off",
        context: { sessionId },
      });
    } finally {
      allowingRef.current = false;
      setIsAllowing(false);
    }
  }, [sessionId]);

  if (open) {
    return (
      <Dialog
        open={open}
        onOpenChange={(next) => {
          // Dismissing the notice (Esc / backdrop / close) is treated as
          // declining recording, which is the privacy-safe default.
          if (!next && !resolvingRef.current) {
            void resolve(false);
          }
        }}
      >
        <DialogContent data-testid="recording-consent-notice">
          <DialogHeader>
            <DialogTitle>Recording in progress</DialogTitle>
            <DialogDescription>
              This call is being recorded. Do you consent to continue with the
              recording? If you decline, the other participant will need to
              stop the recording.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              onClick={() => void resolve(false)}
              disabled={isResolving}
            >
              Decline recording
            </Button>
            <Button
              type="button"
              onClick={() => void resolve(true)}
              disabled={isResolving}
            >
              Accept recording
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  // Student-facing way to change a previously declined consent while no
  // recording is running. Without a pre-join prompt there would otherwise
  // be no way for a student to allow recording later in the call.
  if (eligible && !isRecording && session?.recordingConsent === false) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => void allowRecording()}
        disabled={isAllowing}
        aria-label="Allow recording"
      >
        {isAllowing ? "Allowing…" : "Allow recording"}
      </Button>
    );
  }

  return null;
}
