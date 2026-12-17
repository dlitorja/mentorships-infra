"use client";

import { Info, X } from "lucide-react";

import { useVideoCallContext } from "@/lib/video/video-context";

/**
 * Banner shown after `useVideoCall` leaves a Daily room that no longer
 * belongs to the workspace's current session (P1 rejoin fix, Tech
 * Queue id 33).
 *
 * The reported failure: the instructor ended a call, the student's
 * client stayed joined to the dead room with `status === "joined"`
 * forever, and every rejoin path (auto-join, incoming-call toast,
 * `?join=` deep link) bails while the status is not `"idle"`. A hard
 * reload was the only recovery. The hook now leaves the stale room and
 * resets to `"idle"`; this banner explains the silent disconnection so
 * the user knows why the call closed and whether a new call is waiting.
 *
 * We deliberately do NOT render a "Join" button here. Joining goes
 * through `<CallStatusPill />`, which owns the join flow (including
 * the starter's pre-join consent choice and the in-call recording
 * notice for the joiner). A second join path would bypass it.
 */
export function CallRejoinBanner(): React.ReactElement | null {
  const { rejoinNotice, dismissRejoinNotice, session, status } =
    useVideoCallContext();

  if (!rejoinNotice) return null;
  // Hide while any call surface is active (joining/joined/leaving) or
  // while the error UI is claiming the same screen space.
  if (status !== "idle") return null;

  const hasNewCall = session?.status === "active";

  return (
    <div
      role="status"
      className="mb-3 flex items-start gap-2 rounded-md border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-sm text-blue-900 dark:text-blue-100"
    >
      <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <p className="flex-1">
        {hasNewCall
          ? "The video call you were in has ended. A new call is in progress — use Join video call to rejoin."
          : "The video call you were in has ended. You can join again when a new call starts."}
      </p>
      <button
        type="button"
        aria-label="Dismiss call ended notice"
        className="opacity-70 hover:opacity-100"
        onClick={dismissRejoinNotice}
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
