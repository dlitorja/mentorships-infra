import { clerkClient } from "@clerk/nextjs/server";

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

export interface DriveClerkRevocationTarget {
  clerkUserId: string;
  invitationIds?: string[];
  emails?: string[];
}

export interface DriveClerkRevocationResult {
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
  target: DriveClerkRevocationTarget,
  deps: { getClient?: () => Promise<ClerkRevocationClient> } = {}
): Promise<DriveClerkRevocationResult> {
  const getClient = deps.getClient ?? defaultGetClient;
  const client = await getClient();
  const errorCodes: string[] = [];
  let sessionsRevoked = 0;
  let invitationsRevoked = 0;

  try {
    const response = await client.sessions.getSessionList({
      userId: target.clerkUserId,
      limit: 100,
    });
    for (const session of response.data ?? []) {
      if (!session?.id) continue;
      try {
        await client.sessions.revokeSession(session.id);
        sessionsRevoked++;
      } catch (error) {
        if (errorStatus(error) === 404) {
          sessionsRevoked++;
        } else {
          errorCodes.push("session_revoke_failed");
        }
      }
    }
  } catch (error) {
    if (errorStatus(error) !== 404) {
      errorCodes.push("session_list_failed");
    }
  }

  const invitationIds = new Set<string>(
    (target.invitationIds ?? []).filter(Boolean)
  );
  for (const rawEmail of target.emails ?? []) {
    const email = rawEmail.trim().toLowerCase();
    if (!email) continue;
    try {
      const response = await client.invitations.getInvitationList({
        query: email,
        status: "pending",
        limit: 100,
      });
      for (const invitation of response.data ?? []) {
        if (invitation?.id) invitationIds.add(invitation.id);
      }
    } catch (error) {
      if (errorStatus(error) !== 404) {
        errorCodes.push("invitation_list_failed");
      }
    }
  }
  for (const invitationId of invitationIds) {
    try {
      await client.invitations.revokeInvitation(invitationId);
      invitationsRevoked++;
    } catch (error) {
      const status = errorStatus(error);
      if (status === 404 || status === 409) continue;
      errorCodes.push("invitation_revoke_failed");
    }
  }

  return { sessionsRevoked, invitationsRevoked, errorCodes };
}
