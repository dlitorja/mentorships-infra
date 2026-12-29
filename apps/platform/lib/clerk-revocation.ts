import { clerkClient } from "@clerk/nextjs/server";

/**
 * Narrow adapter around the Clerk Backend SDK used by the deleted-user
 * consumer. Keeping the surface small makes it trivial to fake in tests and
 * keeps all secret handling inside `clerkClient()` (env var name
 * `CLERK_SECRET_KEY`; values are never read/logged here).
 */
export interface ClerkRevocationClient {
  sessions: {
    getSessionList(params: {
      userId: string;
      limit?: number;
      offset?: number;
    }): Promise<{ data: Array<{ id: string }> }>;
    revokeSession(sessionId: string): Promise<unknown>;
  };
  invitations: {
    getInvitationList(params: {
      query?: string;
      status?: "pending";
      limit?: number;
      offset?: number;
    }): Promise<{ data: Array<{ id: string }> }>;
    revokeInvitation(invitationId: string): Promise<unknown>;
  };
}

export interface ClerkRevocationTarget {
  clerkUserId: string;
  invitationIds?: string[];
  emails?: string[];
}

export interface ClerkRevocationResult {
  sessionsRevoked: number;
  invitationsRevoked: number;
  errorCodes: string[];
}

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const direct = (error as { status?: unknown }).status;
  if (typeof direct === "number") return direct;
  const errors = (error as { errors?: unknown }).errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0] as { status?: unknown } | undefined;
    if (typeof first?.status === "number") return first.status;
  }
  return undefined;
}

async function defaultGetClient(): Promise<ClerkRevocationClient> {
  // Secret value is consumed by the Clerk SDK; never read/print it here.
  if (!process.env.CLERK_SECRET_KEY) {
    throw new Error("CLERK_SECRET_KEY is not configured");
  }
  return (await clerkClient()) as unknown as ClerkRevocationClient;
}

export async function revokeClerkUserAccess(
  target: ClerkRevocationTarget,
  deps: { getClient?: () => Promise<ClerkRevocationClient> } = {}
): Promise<ClerkRevocationResult> {
  const getClient = deps.getClient ?? defaultGetClient;
  const client = await getClient();
  const errorCodes: string[] = [];
  let sessionsRevoked = 0;
  let invitationsRevoked = 0;

  // 1) Revoke every active session for the deleted Clerk user.
  const seenSessionIds = new Set<string>();
  const pageSize = 100;
  const maxOffset = 10_000;
  for (let offset = 0; offset < maxOffset; offset += pageSize) {
    let page: Array<{ id: string }> = [];
    try {
      const response = await client.sessions.getSessionList({
        userId: target.clerkUserId,
        limit: pageSize,
        offset,
      });
      page = response.data ?? [];
    } catch (error) {
      if (errorStatus(error) !== 404) {
        errorCodes.push("session_list_failed");
      }
      break;
    }
    for (const session of page) {
      if (!session?.id || seenSessionIds.has(session.id)) continue;
      seenSessionIds.add(session.id);
      try {
        await client.sessions.revokeSession(session.id);
        sessionsRevoked++;
      } catch (error) {
        const status = errorStatus(error);
        if (status === 404) {
          // Already gone on Clerk's side.
          sessionsRevoked++;
        } else {
          errorCodes.push("session_revoke_failed");
        }
      }
    }
    if (page.length < pageSize) break;
    if (offset + pageSize >= maxOffset) {
      errorCodes.push("session_list_truncated");
    }
  }

  // 2) Revoke pending Clerk invitations by explicit stored id and by email.
  const invitationIds = new Set<string>(
    (target.invitationIds ?? []).filter(
      (id): id is string => typeof id === "string" && id.length > 0
    )
  );
  for (const rawEmail of target.emails ?? []) {
    const email = rawEmail.trim().toLowerCase();
    if (!email) continue;
    for (let offset = 0; offset < maxOffset; offset += pageSize) {
      let page: Array<{ id: string }> = [];
      try {
        const response = await client.invitations.getInvitationList({
          query: email,
          status: "pending",
          limit: pageSize,
          offset,
        });
        page = response.data ?? [];
      } catch (error) {
        if (errorStatus(error) !== 404) {
          errorCodes.push("invitation_list_failed");
        }
        break;
      }
      for (const invitation of page) {
        if (invitation?.id) invitationIds.add(invitation.id);
      }
      if (page.length < pageSize) break;
      if (offset + pageSize >= maxOffset) {
        errorCodes.push("invitation_list_truncated");
      }
    }
  }

  for (const invitationId of invitationIds) {
    try {
      await client.invitations.revokeInvitation(invitationId);
      invitationsRevoked++;
    } catch (error) {
      const status = errorStatus(error);
      if (status === 404 || status === 409) {
        // 404 = already revoked/missing; 409 = already consumed/terminal.
        // Nothing left to revoke on Clerk's side.
        continue;
      }
      errorCodes.push("invitation_revoke_failed");
    }
  }

  return { sessionsRevoked, invitationsRevoked, errorCodes };
}
