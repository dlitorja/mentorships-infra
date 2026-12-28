import { NextResponse } from "next/server";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/convex";
import { auth } from "@clerk/nextjs/server";
import { clerkClient } from "@clerk/nextjs/server";
import { reportError } from "@/lib/observability";
import { isValidTimeZone } from "@/lib/timezone";

function resolveRequestTimeZone(request?: Request): string | undefined {
  if (!request) return undefined;
  const raw = new URL(request.url).searchParams.get("timeZone")?.trim();
  if (!raw || raw.length > 64 || !isValidTimeZone(raw)) {
    return undefined;
  }
  return raw;
}

/**
 * GET /api/auth/sync
 * Syncs user profile from Clerk to Convex. Reads Clerk user data (name, role),
 * updates or creates corresponding Convex user record via syncUser mutation.
 * Accepts an optional validated browser `timeZone` query parameter so the
 * first sign-in seeds users.timeZone without a "Set Your Timezone" prompt.
 * Returns synced user info (id, email, role). Used after Clerk auth changes.
 */
export async function GET(request?: Request) {
  try {
    const clerkAuth = await auth();
    const { userId: clerkUserId } = clerkAuth;
    if (!clerkUserId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const convex = getConvexClient();
    const token = await clerkAuth.getToken({ template: "convex" });
    if (!token) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    convex.setAuth(token);

    const client = await clerkClient();
    const clerkUser = await client.users.getUser(clerkUserId);
    const rawRole = clerkUser.publicMetadata?.role;
    const validRoles = ["student", "instructor", "admin", "video_editor"] as const;
    const role = typeof rawRole === "string" && validRoles.includes(rawRole as typeof validRoles[number])
      ? rawRole as typeof validRoles[number]
      : undefined;

    const user = await convex.mutation(api.users.syncUser, {
      firstName: clerkUser.firstName ?? undefined,
      lastName: clerkUser.lastName ?? undefined,
      role: role ?? undefined,
      timeZone: resolveRequestTimeZone(request),
    });

    if (!user) {
      return NextResponse.json({ error: "Failed to sync user" }, { status: 500 });
    }

    // Convex is authoritative for roles (admin.ts), but the middleware gate,
    // the admin layout and requireRoleForApi all read Clerk publicMetadata.
    // Mirror a Convex admin back to Clerk so an ADMIN_EMAILS-bootstrapped or
    // trusted-promoted admin is not denied by the Clerk-only gates. Only
    // admins are written: this can never elevate a user Convex does not
    // already consider an admin.
    let clerkRoleSynced = false;
    // Convex is authoritative for roles. Mirror whenever Convex says admin so
    // an allowlist bootstrap, a trusted promotion, or an ops repair is not
    // locked out by the Clerk-only gates. A Clerk-side demotion is applied to
    // Convex by the Clerk webhook; until that lands the user still has Convex
    // admin access, so aligning Clerk does not widen their effective access.
    if (user.role === "admin" && clerkUser.publicMetadata?.role !== "admin") {
      try {
        await client.users.updateUserMetadata(clerkUserId, {
          publicMetadata: {
            ...clerkUser.publicMetadata,
            role: "admin",
          },
        });
        clerkRoleSynced = true;
      } catch (error) {
        // The Convex role is already set; a failed metadata write means the
        // user may still be denied by the Clerk gates until the next attempt.
        // Do not fail the sync, but make the drift observable.
        await reportError({
          source: "auth/sync",
          error,
          message:
            "Failed to mirror the Convex admin role into Clerk publicMetadata",
          level: "warn",
        });
      }
    }

    return NextResponse.json({
      success: true,
      clerkRoleSynced,
      user: {
        id: user._id,
        email: user.email,
        role: user.role,
      },
    });
  } catch (error) {
    console.error("Error syncing user:", error);

    if (error instanceof Error && error.message.includes("Unauthorized")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Deleted/revoked users must receive a terminal 4xx, never a retryable
    // 500 and never a resurrected Convex row.
    if (
      error instanceof Error &&
      error.message.startsWith(
        "Account has been deleted and cannot be restored by sync"
      )
    ) {
      return NextResponse.json(
        { error: "Account is deleted or inactive" },
        { status: 403 }
      );
    }

    return NextResponse.json(
      { error: "Failed to sync user" },
      { status: 500 }
    );
  }
}
