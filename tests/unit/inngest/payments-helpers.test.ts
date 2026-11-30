import { beforeEach, describe, expect, it, vi } from "vitest";

const getClerkUser = vi.fn();
const convexServerCall = vi.fn(async () => ({}));

beforeEach(() => {
  (globalThis as any).__TEST_CLERK_CLIENT__ = {
    users: { getUser: getClerkUser },
  };
});

vi.mock("../../../apps/platform/lib/convex-server-call", () => ({
  convexServerCall,
}));

describe("ensureBuyerRecord", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    convexServerCall.mockResolvedValue({});
  });

  it("upserts the Clerk user with the real clerkId and primary email", async () => {
    getClerkUser.mockResolvedValue({
      id: "user_buyer",
      primaryEmailAddressId: "email_primary",
      emailAddresses: [
        { id: "email_secondary", emailAddress: "secondary@example.com" },
        { id: "email_primary", emailAddress: "Buyer@Example.com" },
      ],
      firstName: "Dustin",
      lastName: "Elle",
    });

    const { ensureBuyerRecord } = await import(
      "../../../apps/platform/inngest/functions/payments-helpers"
    );
    const buyer = await ensureBuyerRecord("user_buyer");

    expect(getClerkUser).toHaveBeenCalledWith("user_buyer");
    expect(buyer).toEqual({
      userId: "user_buyer",
      email: "buyer@example.com",
      firstName: "Dustin",
      lastName: "Elle",
    });
    expect(convexServerCall).toHaveBeenCalledWith("/users/create", {
      userId: "user_buyer",
      clerkId: "user_buyer",
      email: "buyer@example.com",
      firstName: "Dustin",
      lastName: "Elle",
      role: "student",
    });
  });

  it("keeps an email placeholder owner as-is", async () => {
    const { ensureBuyerRecord } = await import(
      "../../../apps/platform/inngest/functions/payments-helpers"
    );
    const buyer = await ensureBuyerRecord("email:guest@example.com");

    expect(buyer).toEqual({
      userId: "email:guest@example.com",
      email: "guest@example.com",
      firstName: null,
      lastName: null,
    });
    expect(convexServerCall).toHaveBeenCalledWith("/users/create", {
      userId: "email:guest@example.com",
      email: "guest@example.com",
      role: "student",
    });
  });

  it("ignores a guest order", async () => {
    const { ensureBuyerRecord } = await import(
      "../../../apps/platform/inngest/functions/payments-helpers"
    );
    expect(await ensureBuyerRecord("guest")).toBeNull();
    expect(convexServerCall).not.toHaveBeenCalled();
  });

  it("does not throw when Clerk is unavailable", async () => {
    getClerkUser.mockRejectedValue(new Error("clerk down"));

    const { ensureBuyerRecord } = await import(
      "../../../apps/platform/inngest/functions/payments-helpers"
    );
    expect(await ensureBuyerRecord("user_buyer")).toBeNull();
    expect(convexServerCall).not.toHaveBeenCalled();
  });
});
