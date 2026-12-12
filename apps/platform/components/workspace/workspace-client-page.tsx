"use client";

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { convexQuery } from "@convex-dev/react-query";
import { MessageSquare } from "lucide-react";
import { Id } from "../../../../convex/_generated/dataModel";
import { api } from "@/convex/_generated/api";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Loader2, Info, X } from "lucide-react";
import WorkspaceChat from "@/components/workspace/chat";
import WorkspaceImages from "@/components/workspace/images";
import WorkspaceLinks from "@/components/workspace/links";
import WorkspaceResources from "@/components/workspace/resources";
import WorkspaceCalls from "@/components/workspace/calls-tab";
import { RetentionWarningBanner } from "@/components/workspace/retention-warning-banner";
import { RecordingRetentionWarningBanner } from "@/components/workspace/recording-retention-warning-banner";
import { SessionCountControls } from "@/components/workspace/session-count-controls";
import { WorkspaceTabsList } from "@/components/workspace/workspace-tabs-list";
import { WorkspaceRenameTitle } from "@/components/workspace/workspace-rename-title";
import { VideoCallProvider } from "@/components/video/video-call-provider";
import { CallStatusPill } from "@/components/video/call-status-pill";
import { CallRejoinBanner } from "@/components/video/call-rejoin-banner";
import { CallOverlay } from "@/components/video/call-overlay";
import { StartAdhocButton } from "@/components/video/start-adhoc-button";
import { WaitingRoom } from "@/components/video/waiting-room";
import QuickCapture from "@/components/video/quick-capture";
import { WorkspaceRowBadge } from "@/components/workspace/workspace-row-badge";
import { useVideoCallContext, useIsInCall } from "@/lib/video/video-context";
import {
  ChatDataProvider,
  type ChatMessageRow,
} from "@/components/workspace/chat-data-context";
import { useWorkspaceMessagesPaginated, useArchiveWorkspace, useUnarchiveWorkspace } from "@/lib/queries/convex/use-workspaces";
import { toast } from "sonner";
import type { UserRole } from "@/lib/auth-helpers";

// Tiptap + ProseMirror is the largest dependency on this route (~137KB
// compressed) and Notes is not the default tab — Chat is. Lazy-loading it
// keeps the workspace shell, sidebar and Chat out of its shadow.
//
// This only delays the *first* mount. `<TabContent>` already unmounts
// `WorkspaceNotes` whenever the active tab changes, so the autosave-backup
// path (which flushes pending edits to sessionStorage on unmount) runs
// exactly as it does today.
const WorkspaceNotes = dynamic(() => import("@/components/workspace/notes"), {
  ssr: false,
  // Matches the component's own loading state so switching to Notes does
  // not shift layout while the chunk arrives.
  loading: () => (
    <div className="h-full flex items-center justify-center">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  ),
});

type UserWorkspace = {
  _id: Id<"workspaces">;
  name?: string;
  displayName?: string;
  description?: string;
  ownerId?: string;
  instructorId?: Id<"instructors">;
  sessionPackId?: Id<"sessionPacks">;
  endedAt?: number;
  type?: "mentorship" | "admin_student" | "admin_instructor";
  /**
   * PR archive-gating: archive timestamp from `convex/workspaces.ts`.
   * Read-only mirror of the row's `archivedAt`. Sidebar / picker
   * use this to mute the row + suppress the LIVE indicator; the
   * inner surface (WorkspaceInner) uses it to render the "Archived"
   * badge strip below the title.
   */
  archivedAt?: number;
};

/**
 * Provider-level wrapper that holds the workspace selection and chat subscription state.
 */
function WorkspaceContent({
  clerkUserId,
  workspaces,
  userRole,
  initialWorkspaceId,
  initialJoinSessionId,
  initialVideoSessionId,
}: {
  clerkUserId: string;
  workspaces: UserWorkspace[] | undefined;
  userRole: UserRole;
  initialWorkspaceId?: Id<"workspaces">;
  initialJoinSessionId?: Id<"sessions">;
  initialVideoSessionId?: Id<"sessions">;
}) {
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<Id<"workspaces"> | null>(
    initialWorkspaceId ?? null
  );

  // PR-A fix (Greptile round-2 P1): once the sidebar can switch
  // workspaces, `initialJoinSessionId` from the URL's `?join=` would
  // otherwise apply to *every* selected workspace — the new
  // `<VideoCallProvider>` mount queries that session by id and uses
  // it as the active call, so the new workspace would show/auto-join
  // the *previous* workspace's session. The deep link semantic is
  // "go to /workspace/{A} and auto-join session X in A" — it does
  // NOT carry over to /workspace/{B}. Clear the join prop whenever
  // the selected workspace no longer matches the workspace the
  // deep-link URL points to.
  const effectiveInitialJoinSessionId =
    initialJoinSessionId && selectedWorkspaceId === initialWorkspaceId
      ? initialJoinSessionId
      : undefined;
  // PR-A fix (Greptile round-3 P2): same scope as the join-id gate above.
  // The bell's `?videos={sessionId}` deep link targets a recording in
  // workspace A; when the user switches to workspace B, B's
  // `<RecordingDeepLinkHandler>` would still receive A's sessionId and
  // load up to eight extra pages of B's recordings looking for a
  // card that can't be there. Gate on `selectedWorkspaceId ===
  // initialWorkspaceId` so the videos tab scrolls + opens on the deep
  // link only while the original workspace is selected.
  const effectiveInitialVideoSessionId =
    initialVideoSessionId && selectedWorkspaceId === initialWorkspaceId
      ? initialVideoSessionId
      : undefined;
  // PR #3: when the bell deep-links to `?videos={sessionId}`,
  // open on the videos tab so the user lands directly on the
  // recording card that triggered the notification. Falls through
  // to "chat" (the historical default) when no deep-link is
  // present, so this is a non-breaking change for existing entry
  // points.
  const [activeTab, setActiveTab] = useState(
    effectiveInitialVideoSessionId ? "videos" : "chat"
  );
  // sessionId from the active call, passed down to Notes/Images/Links/Chat
  // composers for auto-tagging during the call. Read from
  // VideoCallContext inside `<WorkspaceInner>` so it tracks the active
  // session reactively (recomputed as `markCallStarted` fires).
  // null when no call is active.

  const workspacesLoading = false;

  // Map of workspace IDs to their active/joinable sessions so the
  // workspace list can show a "LIVE" indicator without a separate
  // query per row.
  //
  // PR workspace-live-calls: polls every 5s as a defensive fallback
  // because the Convex live subscription for this query occasionally
  // does not push updates when another party starts or ends a call.
  // Without the poll, the LIVE indicator can stay stale until the user
  // refreshes.
  const activeSessionsQuery = useQuery({
    ...convexQuery(
      api.sessions.getActiveSessionsForWorkspaces,
      workspaces && workspaces.length > 0
        ? { workspaceIds: workspaces.map((w) => w._id) }
        : "skip"
    ),
    refetchInterval: 5000,
  });
  const activeSessionsByWorkspaceId = activeSessionsQuery.data ?? {};

  useEffect(() => {
    if (
      workspaces &&
      workspaces.length > 0 &&
      !selectedWorkspaceId &&
      initialWorkspaceId === undefined
    ) {
      setSelectedWorkspaceId(workspaces[0]._id);
    }
  }, [workspaces, selectedWorkspaceId, initialWorkspaceId]);

  // PR #4c-4: hoist the chat subscription so messages posted during
  // an active call flow into the overlay's chat panel without a
  // refresh. Previously `<WorkspaceChat>` only mounted inside the
  // `{!isInCall && <WorkspaceTabs />}` branch (which unmounts when a
  // call starts), then remounted inside `<CallOverlay>`'s portal.
  // The unmount/remount churn caused TanStack Query to drop its
  // observer count to zero mid-call and miss the next
  // `setQueryData` push from Convex — incoming messages appeared
  // only after a manual refresh. Hosting the subscription at the
  // `WorkspaceContent` level keeps at least one observer alive
  // throughout the workspace lifecycle.
  //
  // PR #convex-egress-1: switch from the unbounded `useWorkspaceMessages`
  // subscription to a paginated `useWorkspaceMessagesPaginated`
  // subscription. The provider still owns the subscription so the
  // call-overlay chat panel continues to receive new messages without
  // a manual refresh, but now only the most recent page is pushed on
  // every write instead of the entire chat history.
  //
  // Hooks must be called BEFORE any conditional return (the loading
  // branch below), so `useWorkspaceMessagesPaginated` and `useMemo`
  // are declared up here even when `workspacesLoading` is false.
  const messagesQuery = useWorkspaceMessagesPaginated(selectedWorkspaceId);
  // useConvexPaginatedQuery's loadMore reference is recreated on every
  // render. Keep a ref to the latest callback and expose a stable
  // wrapper so the ChatDataProvider value doesn't churn and cause
  // WorkspaceChat / the call-overlay chat panel to re-render constantly.
  const loadMoreRef = useRef(messagesQuery.loadMore);
  loadMoreRef.current = messagesQuery.loadMore;
  const stableLoadMore = useCallback(
    (numItems: number) => loadMoreRef.current?.(numItems),
    []
  );

  const chatDataValue = useMemo(
    () => ({
      workspaceId: selectedWorkspaceId,
      messages: messagesQuery.results as ChatMessageRow[] | undefined,
      isLoading: messagesQuery.isLoading,
      status: messagesQuery.status,
      loadMore: stableLoadMore,
    }),
    [
      selectedWorkspaceId,
      messagesQuery.results,
      messagesQuery.isLoading,
      messagesQuery.status,
      stableLoadMore,
    ]
  );

  if (workspacesLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const selectedWorkspace = workspaces?.find((w: UserWorkspace) => w._id === selectedWorkspaceId);

  return (
    <ChatDataProvider value={chatDataValue}>
      <VideoCallProvider
        // key on workspaceId so the entire video call state (Daily
        // call, joined room, local PiP position, device state) is reset
        // when the user switches workspaces. Without the key, the same
        // provider instance would carry over the previous workspace's
        // call object — `useVideoCall` couldn't re-bind to the new
        // session, and unmount cleanup of the old call would never fire.
        key={selectedWorkspaceId}
        workspaceId={selectedWorkspaceId}
        initialJoinSessionId={effectiveInitialJoinSessionId}
      >
        <WorkspaceInner
          clerkUserId={clerkUserId}
          workspaces={workspaces}
          userRole={userRole}
          selectedWorkspaceId={selectedWorkspaceId}
          onSelectWorkspace={setSelectedWorkspaceId}
          activeTab={activeTab}
          onChangeTab={setActiveTab}
          selectedWorkspace={selectedWorkspace}
          initialVideoSessionId={effectiveInitialVideoSessionId}
          activeSessionsByWorkspaceId={activeSessionsByWorkspaceId}
        />
        {/*
         * PR #4b: QuickCapture mounts once inside the provider so
         * `useVideoCallContext().session` is available. The component
         * itself returns null when no call is active, so it has no
         * effect outside an active call.
         *
         * CallOverlay mounts inside `WorkspaceInner` (where it has
         * access to the reactive `activeSessionId` from
         * `useVideoCallContext`). See the call site there for the
         * rationale on portal-to-document-body mounting.
         */}
        <QuickCapture />
      </VideoCallProvider>
    </ChatDataProvider>
  );
}

/**
 * Renders the workspace chrome (sidebar + tab content) using the
 * `useVideoCallContext()` hook so the live sessionId is reactive.
 * Pulled out of `WorkspaceContent` so the hook can be called inside
 * the `<VideoCallProvider>` boundary.
 */
function WorkspaceInner({
  clerkUserId,
  workspaces,
  userRole,
  selectedWorkspaceId,
  onSelectWorkspace,
  activeTab,
  onChangeTab,
  selectedWorkspace,
  activeSessionsByWorkspaceId,
  initialVideoSessionId,
}: {
  clerkUserId: string;
  workspaces: UserWorkspace[] | undefined;
  userRole: UserRole;
  selectedWorkspaceId: Id<"workspaces"> | null;
  onSelectWorkspace: (id: Id<"workspaces">) => void;
  activeTab: string;
  onChangeTab: (tab: string) => void;
  selectedWorkspace: UserWorkspace | undefined;
  activeSessionsByWorkspaceId: Record<
    Id<"workspaces">,
    { sessionId: Id<"sessions">; status: "active" | "joinable" }
  >;
  initialVideoSessionId?: Id<"sessions">;
}) {
  const { session } = useVideoCallContext();
  // PR #4b: pass `sessionId` down to composers so posts during the
  // active call are auto-tagged. `null` outside an active call.
  const activeSessionId: Id<"sessions"> | null =
    session?.sessionId ?? null;
  const isInCall = useIsInCall();
  // PR archive-gating: confirmation-dialog state for the archive /
  // unarchive buttons rendered inside `<WorkspaceRenameTitle>`. The
  // mutation hooks invalidate every workspace read path on success
  // so the sidebar / picker / dashboard cards re-render the new
  // state synchronously (see `useArchiveWorkspace` /
  // `useUnarchiveWorkspace` for the invalidation set).
  const [archiveDialogOpen, setArchiveDialogOpen] = useState(false);
  const [unarchiveDialogOpen, setUnarchiveDialogOpen] = useState(false);
  const archiveMutation = useArchiveWorkspace();
  const unarchiveMutation = useUnarchiveWorkspace();
  // PR archive-gating: the `WorkspaceRenameTitle` / sidebar live on
  // server-rendered props fed from the parent page component's
  // `fetchQuery` call. The TanStack mutations already invalidate
  // the convex query keys, but a server prop refresh also has to
  // happen so the page re-runs `/workspace/[id]/page.tsx` and the
  // sidebar/header reflect the new `archivedAt` value. Mirror the
  // pattern in `workspace-rename-title.tsx`'s rename commit.
  const router = useRouter();
  // Stable workspace id captured at the moment the dialog opens so
  // a late-resolving mutation cannot race a workspace switch (a
  // user's archival intent is locked to the workspace they were
  // viewing when they clicked, not whichever the URL points to
  // when the response comes back).
  const archiveTargetIdRef = useRef<Id<"workspaces"> | null>(null);
  const unarchiveTargetIdRef = useRef<Id<"workspaces"> | null>(null);
  // PR #4b-fix: confirm a workspace switch while a call is active.
  // `<VideoCallProvider>` is keyed by `selectedWorkspaceId`, so a
  // workspace change would otherwise unmount the Daily call
  // mid-session and silently end it for the remote participant.
  // The dialog intercepts the click when `isInCall` is true and
  // asks the user to confirm. Cancel closes the dialog without
  // switching; Continue proceeds to `onSelectWorkspace` (which
  // triggers the unmount + `endCall` via the hook's cleanup path).
  const [pendingSwitchTo, setPendingSwitchTo] = useState<Id<"workspaces"> | null>(null);
  // PR #3 follow-up: dismiss the confirmation automatically if the
  // call ends while the dialog is open (remote hangup, network drop).
  // Without this, the dialog would be stuck on a stale "Leave this
  // call to switch workspaces?" message after the call is already over.
  useEffect(() => {
    if (!isInCall) {
      setPendingSwitchTo(null);
    }
  }, [isInCall]);
  const requestSwitch = (id: Id<"workspaces">): void => {
    if (id === selectedWorkspaceId) return;
    if (isInCall) {
      setPendingSwitchTo(id);
      return;
    }
    onSelectWorkspace(id);
  };
  // Chat tab gets the viewport-locked inner-scroll layout: the page
  // container, sidebar card, workspace card, and `<TabsContent>` all
  // switch to fixed-height flex chains so the existing
  // `flex-1 overflow-y-auto` markup inside `chat.tsx` lights up. Other
  // tabs (Notes, Images, Links, Resources) keep natural page-scroll.
  // The active-call UI no longer affects this — `<CallOverlay />`
  // portals to `document.body` and owns its own height constraints.
  const useFullHeight = activeTab === "chat";

  return (
    <div className={`container mx-auto p-4 md:p-6 ${useFullHeight ? "h-[calc(100dvh-128px)]" : ""}`}>
      <div className={`flex flex-col md:flex-row gap-6 ${useFullHeight ? "h-full" : ""}`}>
        <div className="w-full md:w-64 shrink-0">
          <Card className={useFullHeight ? "h-full" : ""}>
            <CardHeader className="pb-3">
              <CardTitle className="text-lg">Workspaces</CardTitle>
            </CardHeader>
            <CardContent className="pt-0">
              {workspaces && workspaces.length > 0 ? (
                <div className="space-y-1">
                  {workspaces.map((workspace: UserWorkspace) => {
                    // PR archive-gating: archived rows get opacity-60
                    // + an inline "Archived" badge, and we SUPPRESS
                    // the LIVE indicator even if the session is
                    // active — once archived the workspace is no
                    // longer bookable so a "live" ping would mislead
                    // participants into trying to join a session
                    // they're not part of.
                    const isArchived = workspace.archivedAt !== undefined;
                    const isLive =
                      !isArchived &&
                      activeSessionsByWorkspaceId[workspace._id]?.status === "active";
                    return (
                      <button
                        key={workspace._id}
                        onClick={() => requestSwitch(workspace._id)}
                        className={`w-full text-left px-3 py-2 rounded-md text-sm transition-colors ${
                          selectedWorkspaceId === workspace._id
                            ? "bg-primary text-primary-foreground"
                            : "hover:bg-muted"
                        } ${isArchived ? "opacity-60" : ""}`}
                      >
                        <div className="flex items-center">
                          <div className="font-medium truncate flex-1">
                            {workspace.displayName ?? workspace.name}
                          </div>
                          {isArchived && (
                            <Badge
                              variant="secondary"
                              className="ml-2 shrink-0 text-[10px] uppercase tracking-wide"
                              aria-label="Archived workspace"
                            >
                              Archived
                            </Badge>
                          )}
                          {isLive && (
                            <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-destructive px-1.5 py-0.5 text-[10px] font-bold text-destructive-foreground shrink-0">
                              <span className="relative flex h-1.5 w-1.5">
                                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-75" />
                                <span className="relative inline-flex h-full w-full rounded-full bg-white" />
                              </span>
                              LIVE
                            </span>
                          )}
                          {/* PR #4c-2: red dot on the workspace picker
                           * row when an ad-hoc call invite is active
                           * for the current user in this workspace. */}
                          <WorkspaceRowBadge workspaceId={workspace._id} />
                        </div>
                        <div className="text-xs opacity-70 truncate">
                          {workspace.type === "admin_student"
                            ? "Admin workspace"
                            : workspace.type === "admin_instructor"
                              ? "Instructor workspace"
                              : "Mentorship workspace"}
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="text-center py-8 text-muted-foreground">
                  <MessageSquare className="h-10 w-10 mx-auto mb-2 opacity-50" />
                  <p className="text-sm">No workspaces yet</p>
                  <p className="text-xs mt-1">
                    Workspaces are created when you purchase a session pack
                  </p>
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* PR #3 follow-up: leave-call confirmation when switching
         * workspaces mid-call. Uses the standard Radix `<Dialog>`
         * so we get focus trap, Escape-to-dismiss, and initial
         * focus for free (CodeRabbit review). Controlled by
         * `pendingSwitchTo`; Escape and the overlay both close
         * without switching. `onOpenChange(false)` is what Radix
         * calls on Escape, on overlay click, and on the
         * `DialogClose` button. */}
        <Dialog
          open={pendingSwitchTo !== null}
          onOpenChange={(open) => {
            if (!open) setPendingSwitchTo(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Leave this call to switch workspaces?</DialogTitle>
              <DialogDescription>
                You are currently in a video call. Switching workspaces will end
                the call for both you and the other participant.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setPendingSwitchTo(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  const target = pendingSwitchTo;
                  setPendingSwitchTo(null);
                  if (target) onSelectWorkspace(target);
                }}
              >
                Leave call and switch
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <div className="flex-1 min-w-0">
          {selectedWorkspace ? (
            <Card className={`flex flex-col ${useFullHeight ? "h-full" : ""}`}>
              {/* Per-user workspace aliasing replaces the prior
               * "Mentorship workspace for {student} with {instructor}"
               * description subheader. The displayName already encodes
               * the participant's chosen name and the type chips
               * below the title carry the role context, so the
               * subheader would be redundant.
               */}
              <CardHeader className="pb-3 shrink-0">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <WorkspaceRenameTitle
                      workspaceId={selectedWorkspace._id}
                      displayName={
                        selectedWorkspace.displayName ?? selectedWorkspace.name ?? ""
                      }
                      defaultName={selectedWorkspace.name ?? ""}
                      canRename={
                        userRole === "instructor" || userRole === "student"
                      }
                      archivedAt={selectedWorkspace.archivedAt}
                      // PR archive-gating: only pass archive callbacks
                      // for workspace types AND states the current
                      // caller can actually toggle. `admin_student` /
                      // `admin_instructor` workspaces are staff comms
                      // threads (`ensureAdminStudentWorkspace` /
                      // `ensureAdminInstructorWorkspace`) —
                      // participants can open them but cannot archive;
                      // admins do via the admin delete surface. Ended
                      // workspaces (`endedAt !== undefined`) are also
                      // blocked by `archiveWorkspaceImpl` so the
                      // Archive button is suppressed — but the
                      // Unarchive button stays available so a
                      // previously-archive-then-ended record can
                      // still be restored, since `unarchiveWorkspaceImpl`
                      // does not gate on `endedAt`.
                      onArchiveRequest={
                        (selectedWorkspace.type === undefined ||
                          selectedWorkspace.type === "mentorship") &&
                        selectedWorkspace.endedAt === undefined
                          ? () => {
                              archiveTargetIdRef.current = selectedWorkspace._id;
                              setArchiveDialogOpen(true);
                            }
                          : undefined
                      }
                      onUnarchiveRequest={
                        selectedWorkspace.type === undefined ||
                        selectedWorkspace.type === "mentorship"
                          ? () => {
                              unarchiveTargetIdRef.current = selectedWorkspace._id;
                              setUnarchiveDialogOpen(true);
                            }
                          : undefined
                      }
                    />
                    {/*
                     * PR archive-gating: muted "Archived" badge strip
                     * below the title when the participant opens a
                     * workspace they previously archived. Restates
                     * the visual state already shown in the sidebar
                     * + drawer card row so the inner context catches
                     * up with the user's mental model. The wording
                     * is intentionally scoped to "no longer
                     * bookable" rather than "read-only" because
                     * participants can still post chats / send notes
                     * after archive — only new session booking is
                     * gated (`resolveWorkspaceForNewSession` returns
                     * null for archived workspaces).
                     */}
                    {selectedWorkspace.archivedAt !== undefined && (
                      <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
                        <Badge
                          variant="secondary"
                          className="uppercase tracking-wide text-[10px]"
                        >
                          Archived
                        </Badge>
                        <span>
                          This workspace is no longer bookable, but prior
                          conversations and notes are preserved. Use
                          <strong> Unarchive</strong> to restore it for new
                          sessions.
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </CardHeader>

              {/* P1 rejoin fix: explains a forced departure from a call
               * whose session ended (or was replaced) while this client
               * was still joined. Hidden by the component outside the
               * idle state, so it never competes with the call overlay. */}
              <div className="px-6">
                <CallRejoinBanner />
              </div>

              {/* Action row: call status pill + start call button
               * (instructor only) + session-count pill (instructor only)
               * + waiting-room admit control.
               * Hidden during an active call — `<CallOverlay />`
               * renders these surfaces in its own header, so we
               * avoid duplicate live instances (CodeRabbit review).
               * The card still renders its header so the user keeps
               * context about which workspace the call belongs to. */}
              {!isInCall && (
                <div className="px-6 pb-3 flex flex-wrap items-center gap-3 shrink-0">
                  <CallStatusPill />
                  {/*
                   * PR archive-gating: hide StartAdhocButton when the
                   * selected workspace is archived. The backend
                   * also gates `startAdhocCall` on `archivedAt === undefined`
                   * (see `convex/sessions.ts:3000-3010`) so a hidden
                   * button is purely cosmetic — but a participant
                   * clicking an offered button would just hit a generic
                   * "Workspace is ended, deleted, or archived" toast
                   * that doesn't tell them their archive is the cause,
                   * so we hide it for parity with the badge strip below
                   * the title.
                   */}
                  {selectedWorkspace &&
                    selectedWorkspace.archivedAt === undefined && (
                      <StartAdhocButton workspaceId={selectedWorkspace._id} />
                    )}
                  {selectedWorkspace.sessionPackId && (
                    <SessionCountControls
                      sessionPackId={selectedWorkspace.sessionPackId}
                      readOnly={userRole !== "instructor"}
                    />
                  )}
                  <WaitingRoom role={userRole} />
                </div>
              )}

              <CardContent className={useFullHeight ? "flex-1 min-h-0 pt-0 flex flex-col" : "pt-0"}>
                <WorkspacePolicyBanner />
                {selectedWorkspace.endedAt && (
                  <RetentionWarningBanner
                    workspaceId={selectedWorkspace._id}
                    endedAt={selectedWorkspace.endedAt}
                  />
                )}
                {/* R12: call-recording retention warnings. Mounted
                 * below the workspace banner because recordings
                 * are a sub-resource of the workspace. Mounted
                 * unconditionally (no `selectedWorkspace.endedAt`
                 * gate) because recordings expire on their own
                 * schedule, not when the workspace ends. */}
                <RecordingRetentionWarningBanner />
                {/* During an active call `<CallOverlay />` owns the
                 * `<Tabs>` subtree (mounted via portal). Rendering
                 * `<WorkspaceTabs />` here too would double-mount
                 * `<TabContent />` and trigger duplicate Convex
                 * subscriptions and effects (Greptile P2). */}
                {!isInCall && (
                  <WorkspaceTabs
                    workspaceId={selectedWorkspace._id}
                    clerkUserId={clerkUserId}
                    role={userRole}
                    activeSessionId={activeSessionId}
                    activeTab={activeTab}
                    onChangeTab={onChangeTab}
                    useFullHeight={useFullHeight}
                    initialVideoSessionId={initialVideoSessionId}
                  />
                )}
              </CardContent>
            </Card>
          ) : (
            <Card className="h-full flex items-center justify-center">
              <div className="text-center text-muted-foreground">
                <MessageSquare className="h-12 w-12 mx-auto mb-4 opacity-50" />
                <p>Select a workspace to get started</p>
              </div>
            </Card>
          )}
        </div>
      </div>
      {/*
       * CallOverlay owns the call UI during an active call. It
       * portals to `document.body` and renders the Zoom-style
       * 70/30 horizontal split with the chat tabs on the right.
       * `activeTab` + `onChangeTab` are threaded through so the
       * overlay's tab strip stays in sync with the workspace's tab
       * state and the user's selection survives the end-of-call
       * unmount.
       */}
      {selectedWorkspaceId && (
        <CallOverlay
          workspaceId={selectedWorkspaceId}
          clerkUserId={clerkUserId}
          role={userRole}
          activeSessionId={activeSessionId}
          activeTab={activeTab}
          onChangeTab={onChangeTab}
        />
      )}
      {/*
       * PR archive-gating: confirmation dialogs for the
       * archive / unarchive buttons rendered inside
       * `<WorkspaceRenameTitle>`. Both dialogs are uncontrolled
       * outside Radix (`open` + `onOpenChange`), use the same
       * focus-trap / Escape-to-dismiss behavior as the existing
       * leave-call dialog above, and run their respective
       * mutations on the user-clicked Confirm action.
       *
       * `archiveTargetIdRef.current` / `unarchiveTargetIdRef.current`
       * snapshot the workspace id at dialog-open time so a
       * late-resolving mutation cannot archive a workspace the
       * user has since navigated away from via the sidebar's
       * `pendingSwitchTo` flow or the `/workspace/[id]` redirect.
       */}
      <Dialog
        open={archiveDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            archiveTargetIdRef.current = null;
          }
          setArchiveDialogOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Archive this workspace?</DialogTitle>
            <DialogDescription>
              The workspace moves to your dashboard&apos;s{" "}
              <strong>Archived Mentorships</strong> card. It stays readable here
              for things like chat history, but new session packs won&apos;t book
              against it and the row becomes muted in the picker sidebar. Any
              existing data — messages, notes, images, files — is preserved. You
              can restore the workspace anytime with <strong>Unarchive</strong>.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setArchiveDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={archiveMutation.isPending}
              onClick={() => {
                const targetId = archiveTargetIdRef.current;
                if (!targetId) {
                  setArchiveDialogOpen(false);
                  return;
                }
                archiveMutation.mutate(
                  { id: targetId },
                  {
                    onSuccess: () => {
                      setArchiveDialogOpen(false);
                      // Re-run the server component so the sidebar /
                      // header card re-fetch the workspace list with
                      // the new `archivedAt` value, the muted row
                      // styling flips from active to archived (or
                      // vice-versa), and the title bar stops showing
                      // a stale "Archive" button after the workspace
                      // is already archived.
                      router.refresh();
                    },
                    onError: (error) => {
                      toast.error("Could not archive workspace", {
                        description:
                          error instanceof Error ? error.message : String(error),
                      });
                    },
                  }
                );
              }}
            >
              {archiveMutation.isPending ? "Archiving…" : "Archive workspace"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={unarchiveDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            unarchiveTargetIdRef.current = null;
          }
          setUnarchiveDialogOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Unarchive this workspace?</DialogTitle>
            <DialogDescription>
              The workspace becomes active again — it returns to your
              instructor dashboard&apos;s <strong>Active Mentorships</strong> card,
              new session packs can book against it, and the sidebar row loses
              its muted styling. Existing data is unchanged.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setUnarchiveDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={unarchiveMutation.isPending}
              onClick={() => {
                const targetId = unarchiveTargetIdRef.current;
                if (!targetId) {
                  setUnarchiveDialogOpen(false);
                  return;
                }
                unarchiveMutation.mutate(
                  { id: targetId },
                  {
                    onSuccess: () => {
                      setUnarchiveDialogOpen(false);
                      // Re-run the server component so the sidebar /
                      // header card re-fetch with the new state —
                      // see the archive `onSuccess` block for the
                      // full rationale. The same argument applies to
                      // unarchive (the muted row should un-mute and
                      // the title button swap back).
                      router.refresh();
                    },
                    onError: (error) => {
                      toast.error("Could not unarchive workspace", {
                        description:
                          error instanceof Error ? error.message : String(error),
                      });
                    },
                  }
                );
              }}
            >
              {unarchiveMutation.isPending
                ? "Restoring…"
                : "Restore workspace"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * Renders the workspace body for whichever tab the user picked.
 * Centralizes the `activeTab` → workspace-component mapping so the
 * `<TabsContent>` body in the workspace view and the overlay's
 * `<TabsContent>` body share one switch (instead of two parallel
 * `<TabsContent>` blocks). Exported so `<CallOverlay />` can reuse
 * the exact same mapping for its right-panel tabs.
 */
export function TabContent({
  workspaceId,
  clerkUserId,
  role,
  activeSessionId,
  activeTab,
  initialVideoSessionId,
}: {
  workspaceId: Id<"workspaces">;
  clerkUserId: string;
  role: UserRole;
  activeSessionId: Id<"sessions"> | null;
  activeTab: string;
  initialVideoSessionId?: Id<"sessions">;
}): React.ReactElement {
  if (activeTab === "notes") {
    return (
      <WorkspaceNotes
        workspaceId={workspaceId}
        currentUserId={clerkUserId}
        activeSessionId={activeSessionId}
      />
    );
  }
  if (activeTab === "images") {
    return (
      <WorkspaceImages
        workspaceId={workspaceId}
        currentUserId={clerkUserId}
        role={role}
        activeSessionId={activeSessionId}
      />
    );
  }
  if (activeTab === "links") {
    return (
      <WorkspaceLinks
        workspaceId={workspaceId}
        activeSessionId={activeSessionId}
        currentUserId={clerkUserId}
      />
    );
  }
  if (activeTab === "videos") {
    return (
      <WorkspaceCalls
        workspaceId={workspaceId}
        initialSessionId={initialVideoSessionId}
        viewerRole={role}
      />
    );
  }
  if (activeTab === "resources") {
    if (role === "student") return <WorkspaceChat workspaceId={workspaceId} currentUserId={clerkUserId} role={role} activeSessionId={activeSessionId} />;
    return (
      <WorkspaceResources
        workspaceId={workspaceId}
        activeSessionId={activeSessionId}
      />
    );
  }
  // Greptile P2 (Phase 11): an explicit chat branch surfaces the
  // default and keeps the activeTab-vs-renderer mapping in one place.
  // An unknown tab value falls through to chat (the historical default)
  // so a missing if-branch above still renders something useful rather
  // than a blank surface.
  return (
    <WorkspaceChat
      workspaceId={workspaceId}
      currentUserId={clerkUserId}
      role={role}
      activeSessionId={activeSessionId}
    />
  );
}

/**
 * Renders the `<Tabs>` subtree for the workspace view (no active
 * call). The call UI lives in `<CallOverlay />` which portals to
 * `document.body` and renders its own `<Tabs>` subtree during an
 * active call. Sharing `TabContent` and `WorkspaceTabsList` between
 * the two surfaces keeps the activeTab → component mapping and the
 * trigger strip in one place each.
 */
function WorkspaceTabs({
  workspaceId,
  clerkUserId,
  role,
  activeSessionId,
  activeTab,
  onChangeTab,
  useFullHeight,
  initialVideoSessionId,
}: {
  workspaceId: Id<"workspaces">;
  clerkUserId: string;
  role: UserRole;
  activeSessionId: Id<"sessions"> | null;
  activeTab: string;
  onChangeTab: (tab: string) => void;
  useFullHeight: boolean;
  initialVideoSessionId?: Id<"sessions">;
}): React.ReactElement {
  return (
    <Tabs
      value={activeTab}
      onValueChange={onChangeTab}
      className={useFullHeight ? "flex flex-col h-full min-h-0" : "flex flex-col"}
    >
      <WorkspaceTabsList role={role} />
      <TabsContent
        value={activeTab}
        className={useFullHeight ? "flex-1 min-h-0 mt-4" : "mt-4"}
      >
        <TabContent
          workspaceId={workspaceId}
          clerkUserId={clerkUserId}
          role={role}
          activeSessionId={activeSessionId}
          activeTab={activeTab}
          initialVideoSessionId={initialVideoSessionId}
        />
      </TabsContent>
    </Tabs>
  );
}

/**
 * Dismissible policy banner shown at the top of the workspace tab content.
 */
function WorkspacePolicyBanner() {
  const [visible, setVisible] = useState(true);
  if (!visible) return null;
  return (
    <div className="mb-3 rounded-md border bg-muted/50 p-2 text-xs flex items-start gap-2">
      <Info className="h-4 w-4 mt-0.5 text-muted-foreground" />
      <div className="flex-1">
        Need to cancel or reschedule? Message your instructor here. Please try to inform them at least 24 hours in advance; instructors handle changes requested with less than 24 hours&apos; notice at their discretion.
      </div>
      <button
        type="button"
        aria-label="Dismiss"
        className="opacity-70 hover:opacity-100"
        onClick={() => setVisible(false)}
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

interface WorkspaceClientPageProps {
  clerkUserId: string;
  workspaces?: UserWorkspace[];
  userRole: UserRole;
  /**
   * PR #4c-2: pre-select this workspace instead of defaulting to
   * the first one in the list. Set by the `/workspace/[id]` route
   * so the deep-link from a notification lands the user in the
   * right workspace without a picker step.
   */
  initialWorkspaceId?: Id<"workspaces">;
  /**
   * PR #4c-2: auto-join the given session id once the page mounts.
   * Set by the `/workspace/[id]?join={sessionId}` route so the
   * deep-link from a notification skips the consent modal and
   * lands the user directly in the join flow.
   */
  initialJoinSessionId?: Id<"sessions">;
  /**
   * PR #3: when the bell deep-links to
   * `/workspace/{id}?videos={sessionId}`, open on the videos tab
   * AND scroll the matching recording card into view. Set by
   * the `/workspace/[id]` route alongside `initialJoinSessionId`;
   * the two are independent (one is for ad-hoc call invites, the
   * other for recording-ready notifications).
   */
  initialVideoSessionId?: Id<"sessions">;
}

/**
 * Client-side entry point for the workspace page.
 */
export default function WorkspaceClientPage({
  clerkUserId,
  workspaces,
  userRole,
  initialWorkspaceId,
  initialJoinSessionId,
  initialVideoSessionId,
}: WorkspaceClientPageProps) {
  return (
    <WorkspaceContent
      clerkUserId={clerkUserId}
      workspaces={workspaces}
      userRole={userRole}
      initialWorkspaceId={initialWorkspaceId}
      initialJoinSessionId={initialJoinSessionId}
      initialVideoSessionId={initialVideoSessionId}
    />
  );
}
