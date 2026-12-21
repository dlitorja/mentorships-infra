import { redirect } from "next/navigation";
import { requireAuth } from "@/lib/auth";
import { getConvexAuthToken, getServerUserRole } from "@/lib/auth-helpers";
import { ProtectedLayout } from "@/components/navigation/protected-layout";
import WorkspaceClientPage from "@/components/workspace/workspace-client-page";
import { Loader2 } from "lucide-react";
import { fetchMutation, fetchQuery } from "convex/nextjs";
import { api } from "@/convex/_generated/api";
import type { UserRole } from "@/lib/auth-helpers";

export const dynamic = "force-dynamic";

/**
 * PR #4c-2: when the user has exactly one workspace, redirect to
 * the dynamic route `/workspace/{id}` so the deep-link from an
 * ad-hoc call notification lands them directly in their only
 * workspace (no picker step). With multiple workspaces, render the
 * picker as before so the user can choose.
 *
 * Single-workspace redirect is also what users expect after a
 * notification click — the bell says "join call in workspace X" and
 * the page should land them in workspace X, not show them a picker
 * for them to click X again.
 */
export default async function WorkspacePage() {
  const clerkKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  const isBuildTime = !clerkKey || clerkKey.includes("placeholder");

  if (isBuildTime) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const clerkUserId = await requireAuth();
  const token = await getConvexAuthToken();
  // PR archive-gating: the picker surfaces ALL of the user's
  // workspaces (active + archived) as muted rows. We pass
  // `includeArchived: true` so the archived entry stays
  // navigable per the spec's "should not be inaccessible"
  // principle. The single-workspace redirect below additionally
  // skips the auto-bounce when the only workspace is already
  // archived — we don't redirect into a hidden archive.
  let workspaces = await fetchQuery(
    api.workspaces.getUserWorkspaces,
    { ownerId: clerkUserId, includeArchived: true },
    { token: token ?? undefined }
  );

  // Self-heal legacy placeholder-owned records before rendering the empty
  // picker. `claimOnboardingByEmailForCurrentUser` now also moves
  // `email:<address>` sessionPacks/seatReservations/workspaces to the
  // signed-in Clerk id (admin onboarding for an existing account, or a
  // delayed/missed `user.created` webhook). The workspace page fetches before
  // `ProtectedLayout` runs the usual claim, so an empty first load would
  // otherwise flash "no workspace" until a manual refresh.
  if (workspaces.length === 0 && token) {
    try {
      await fetchMutation(
        api.adminOnboarding.claimOnboardingByEmailForCurrentUser,
        {},
        { token }
      );
      workspaces = await fetchQuery(
        api.workspaces.getUserWorkspaces,
        { ownerId: clerkUserId, includeArchived: true },
        { token }
      );
    } catch (error) {
      // Best-effort self-heal; preserve the empty picker on failure.
      console.error("[workspace] self-heal claim failed:", error);
    }
  }

  if (
    workspaces &&
    workspaces.length === 1 &&
    workspaces[0].archivedAt === undefined
  ) {
    redirect(`/workspace/${workspaces[0]._id}`);
  }

  // Only resolve the user role when we're actually rendering the
  // picker. The single-workspace redirect above avoids the
  // `getServerUserRole` call (a Clerk API lookup) entirely on the
  // hot path so the user lands in their workspace without the
  // extra round-trip.
  const userRole: UserRole = (await getServerUserRole(clerkUserId)).role;

  return (
    <ProtectedLayout currentPath="/workspace">
      <WorkspaceClientPage
        clerkUserId={clerkUserId}
        workspaces={workspaces}
        userRole={userRole}
      />
    </ProtectedLayout>
  );
}