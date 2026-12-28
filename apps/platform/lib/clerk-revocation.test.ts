import { describe, expect, it, vi } from "vitest";
import { revokeClerkUserAccess, type ClerkRevocationClient } from "./clerk-revocation";

function fakeClient(overrides: Partial<{
  sessions: Array<{ id: string }>;
  invitations: Array<{ id: string }>;
  sessionRevokeFailures: Set<string>;
  invitationRevokeFailures: Map<string, unknown>;
  listSessionsError: unknown;
}> = {}): ClerkRevocationClient {
  const sessionRevokeFailures = overrides.sessionRevokeFailures ?? new Set();
  const invitationRevokeFailures = overrides.invitationRevokeFailures ?? new Map();
  return {
    sessions: {
      getSessionList: vi.fn(async () => {
        if (overrides.listSessionsError) throw overrides.listSessionsError;
        return { data: overrides.sessions ?? [] };
      }),
      revokeSession: vi.fn(async (id: string) => {
        if (sessionRevokeFailures.has(id)) throw new Error("session fail");
        return {};
      }),
    },
    invitations: {
      getInvitationList: vi.fn(async () => ({
        data: overrides.invitations ?? [],
      })),
      revokeInvitation: vi.fn(async (id: string) => {
        const failure = invitationRevokeFailures.get(id);
        if (failure) throw failure;
        return {};
      }),
    },
  };
}

describe("revokeClerkUserAccess", () => {
  it("revokes all active sessions and pending invitations (by id and email query)", async () => {
    const client = fakeClient({
      sessions: [{ id: "sess_1" }, { id: "sess_2" }],
      invitations: [{ id: "inv_from_email_1" }],
    });

    const result = await revokeClerkUserAccess(
      {
        clerkUserId: "user_synthetic_deleted",
        invitationIds: ["inv_explicit_1", "inv_explicit_1"],
        emails: ["Synthetic.Deleted@Example.Test"],
      },
      { getClient: async () => client }
    );

    expect(result).toEqual({
      sessionsRevoked: 2,
      invitationsRevoked: 2,
      errorCodes: [],
    });
    expect(client.sessions.revokeSession).toHaveBeenCalledWith("sess_1");
    expect(client.sessions.revokeSession).toHaveBeenCalledWith("sess_2");
    expect(client.invitations.getInvitationList).toHaveBeenCalledWith({
      query: "synthetic.deleted@example.test",
      status: "pending",
      limit: 100,
      offset: 0,
    });
    expect(client.invitations.revokeInvitation).toHaveBeenCalledWith(
      "inv_explicit_1"
    );
    expect(client.invitations.revokeInvitation).toHaveBeenCalledWith(
      "inv_from_email_1"
    );
  });

  it("treats 404/409 as already-gone and records other failures without leaking PII", async () => {
    const alreadyGone = Object.assign(new Error("gone"), { status: 404 });
    const consumed = Object.assign(new Error("consumed"), { status: 409 });
    const serverError = Object.assign(new Error("boom"), { status: 500 });
    const client = fakeClient({
      sessions: [{ id: "sess_ok" }, { id: "sess_fail" }],
      invitations: [{ id: "inv_server_fail" }],
      sessionRevokeFailures: new Set(["sess_fail"]),
      invitationRevokeFailures: new Map([
        ["inv_explicit_gone", alreadyGone],
        ["inv_explicit_consumed", consumed],
        ["inv_server_fail", serverError],
      ]),
    });

    const result = await revokeClerkUserAccess(
      {
        clerkUserId: "user_synthetic_deleted",
        invitationIds: [
          "inv_explicit_gone",
          "inv_explicit_consumed",
          "inv_server_fail",
        ],
        emails: ["synthetic.deleted@example.test"],
      },
      { getClient: async () => client }
    );

    expect(result.sessionsRevoked).toBe(1);
    expect(result.invitationsRevoked).toBe(0);
    expect(result.errorCodes).toEqual(
      expect.arrayContaining([
        "session_revoke_failed",
        "invitation_revoke_failed",
      ])
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("@");
    expect(serialized).not.toContain("user_synthetic_deleted");
  });

  it("fails closed without CLERK_SECRET_KEY only when the default client is used", async () => {
    const previous = process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_SECRET_KEY;
    try {
      await expect(
        revokeClerkUserAccess({ clerkUserId: "user_synthetic_deleted" })
      ).rejects.toThrow(/CLERK_SECRET_KEY/);
    } finally {
      if (previous !== undefined) process.env.CLERK_SECRET_KEY = previous;
    }
  });
});
