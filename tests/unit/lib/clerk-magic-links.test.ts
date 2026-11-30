import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock observability with spies we can assert on (mock via alias path)
const reportInfo = vi.fn().mockResolvedValue(undefined);
const reportError = vi.fn().mockResolvedValue(undefined);

vi.mock("@/lib/observability", () => ({
  reportInfo,
  reportError,
}));

// Helper to build a mock Clerk client
function createMockClerkClient({
  emailId = "email_1",
  getUserImpl,
  prepareImpl,
}: {
  emailId?: string;
  getUserImpl?: () => Promise<any>;
  prepareImpl?: () => Promise<any>;
} = {}) {
  return {
    users: {
      getUser: vi.fn(getUserImpl ?? (async () => ({ emailAddresses: [{ id: emailId }] }))),
    },
    emailAddresses: {
      prepareVerification: vi.fn(prepareImpl ?? (async () => undefined)),
    },
  };
}

// Provide a test-only override for the Clerk client used by the helper
let mockClient = createMockClerkClient();

describe("sendEmailLinkForUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClient = createMockClerkClient();
    (globalThis as any).__TEST_CLERK_CLIENT__ = mockClient;
  });

  it("succeeds on first attempt", async () => {
    const mod = await import("../../../apps/platform/lib/clerk-magic-links");
    const res = await mod.sendEmailLinkForUser("user_1", "https://example.com/auth-redirect");

    expect(res).toEqual({ ok: true });
    expect(mockClient.users.getUser).toHaveBeenCalledTimes(1);
    expect(mockClient.emailAddresses.prepareVerification).toHaveBeenCalledTimes(1);
    expect(reportInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "clerk/magic-links",
        message: "Magic link sent",
      })
    );
  });

  it("retries on transient failure then succeeds", async () => {
    let called = 0;
    mockClient = createMockClerkClient({
      prepareImpl: async () => {
        called += 1;
        if (called === 1) {
          const err: any = new Error("server error");
          err.status = 500;
          throw err;
        }
        return undefined;
      },
    });
    (globalThis as any).__TEST_CLERK_CLIENT__ = mockClient;

    const mod = await import("../../../apps/platform/lib/clerk-magic-links");
    const res = await mod.sendEmailLinkForUser("user_1", "https://example.com/auth-redirect");

    expect(res).toEqual({ ok: true });
    expect(mockClient.emailAddresses.prepareVerification).toHaveBeenCalledTimes(2);
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "clerk/magic-links",
        message: "Magic link send failed",
        level: "warn",
      })
    );
  });

  it("does not retry on 4xx (except 429)", async () => {
    mockClient = createMockClerkClient({
      prepareImpl: async () => {
        const err: any = new Error("bad request");
        err.status = 400;
        throw err;
      },
    });
    (globalThis as any).__TEST_CLERK_CLIENT__ = mockClient;

    const mod = await import("../../../apps/platform/lib/clerk-magic-links");
    const res = await mod.sendEmailLinkForUser("user_1", "https://example.com/auth-redirect");

    expect(res.ok).toBe(false);
    expect(mockClient.emailAddresses.prepareVerification).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "clerk/magic-links",
        message: "Magic link send failed",
        level: "error",
      })
    );
  });

  it("logs invalid redirectUrl but proceeds", async () => {
    const mod = await import("../../../apps/platform/lib/clerk-magic-links");
    const res = await mod.sendEmailLinkForUser("user_1", "not-a-url");

    expect(res).toEqual({ ok: true });
    expect(reportInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "clerk/magic-links",
        level: "warn",
        message: "Invalid redirectUrl",
      })
    );
  });

  it("respects ENABLE_MAGIC_LINKS flag", async () => {
    process.env.ENABLE_MAGIC_LINKS = "false";
    const mod = await import("../../../apps/platform/lib/clerk-magic-links");
    const res = await mod.sendEmailLinkForUser("user_1", "https://example.com/auth-redirect");
    expect(res).toEqual({ ok: true });
    expect(mockClient.emailAddresses.prepareVerification).not.toHaveBeenCalled();
    expect(reportInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "clerk/magic-links",
        message: "Magic link send skipped by flag",
      })
    );
    delete process.env.ENABLE_MAGIC_LINKS;
  });
});

describe("createSignInUrlForUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.ENABLE_MAGIC_LINKS;
  });

  function clientWithToken(
    createSignInToken: () => Promise<{ url: string }>
  ) {
    return {
      users: { getUser: vi.fn() },
      emailAddresses: { prepareVerification: vi.fn() },
      signInTokens: { createSignInToken: vi.fn(createSignInToken) },
    };
  }

  it("returns a ticket URL that redirects to the requested page", async () => {
    mockClient = clientWithToken(async () => ({
      url: "https://clerk.example.com/v1/tickets/accept?ticket=ticket_123",
    })) as any;
    (globalThis as any).__TEST_CLERK_CLIENT__ = mockClient;

    const mod = await import("../../../apps/platform/lib/clerk-magic-links");
    const res = await mod.createSignInUrlForUser(
      "user_1",
      "https://app.example.com/dashboard"
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const url = new URL(res.url);
    expect(url.searchParams.get("ticket")).toBe("ticket_123");
    expect(url.searchParams.get("redirect_url")).toBe(
      "https://app.example.com/dashboard"
    );
    expect(mockClient.signInTokens.createSignInToken).toHaveBeenCalledWith({
      userId: "user_1",
      expiresInSeconds: 60 * 60 * 24 * 30,
    });
  });

  it("returns ok:false instead of throwing when Clerk rejects the token", async () => {
    mockClient = clientWithToken(async () => {
      throw new Error("no such user");
    }) as any;
    (globalThis as any).__TEST_CLERK_CLIENT__ = mockClient;

    const mod = await import("../../../apps/platform/lib/clerk-magic-links");
    const res = await mod.createSignInUrlForUser("user_missing", "https://app.example.com/dashboard");

    expect(res.ok).toBe(false);
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Failed to create sign-in token" })
    );
  });
});
