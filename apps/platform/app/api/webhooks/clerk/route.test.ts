import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest } from "tests/unit/api-route-utils";

const mockVerifyWebhook = vi.fn();
const mockSend = vi.fn();
const mockFetchAction = vi.fn();

vi.mock("@clerk/nextjs/webhooks", () => ({
  verifyWebhook: mockVerifyWebhook,
}));

vi.mock("convex/nextjs", () => ({
  fetchAction: mockFetchAction,
}));

vi.mock("@/inngest/client", () => ({
  inngest: { send: mockSend },
}));

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall: vi.fn(),
}));

const { POST } = await import("./route");

describe("Clerk webhook profile updates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = "test-signing-secret";
    delete process.env.CONVEX_WEBHOOK_SECRET;
    mockSend.mockResolvedValue(undefined);
    mockFetchAction.mockResolvedValue({ success: true, reused: false });
  });

  it("forwards the primary email and nullable names", async () => {
    mockVerifyWebhook.mockResolvedValue({
      type: "user.updated",
      data: {
        id: "user_student",
        primary_email_address_id: "email_primary",
        email_addresses: [
          { id: "email_secondary", email_address: "secondary@example.com" },
          { id: "email_primary", email_address: "primary@example.com" },
        ],
        public_metadata: { role: "student" },
        first_name: null,
        last_name: "Student",
      },
    });

    const response = await POST(
      makeRequest({ method: "POST", url: "https://platform.test/api/webhooks/clerk" })
    );

    expect(response.status).toBe(200);
    expect(mockSend).toHaveBeenCalledWith({
      name: "clerk/user.updated",
      data: {
        userId: "user_student",
        email: "primary@example.com",
        role: "student",
        firstName: null,
        lastName: "Student",
        previousRole: undefined,
      },
    });
  });

  it("accepts a pending Drive invitation on user.created", async () => {
    process.env.CONVEX_WEBHOOK_SECRET = "test-convex-secret";
    mockVerifyWebhook.mockResolvedValue({
      type: "user.created",
      data: {
        id: "user_invited",
        primary_email_address_id: "email_primary",
        email_addresses: [
          { id: "email_primary", email_address: "Invited@Example.com" },
        ],
        public_metadata: { role: "video_editor" },
        first_name: "Viel",
        last_name: "Portes",
      },
    });

    const response = await POST(
      makeRequest({ method: "POST", url: "https://platform.test/api/webhooks/clerk" })
    );

    expect(response.status).toBe(200);
    expect(mockFetchAction).toHaveBeenCalledTimes(1);
    expect(mockFetchAction.mock.calls[0][1]).toMatchObject({
      email: "invited@example.com",
      clerkUserId: "user_invited",
      webhookSecret: "test-convex-secret",
      firstName: "Viel",
      lastName: "Portes",
    });
  });

  it("does not call the Drive handoff for a student signup", async () => {
    process.env.CONVEX_WEBHOOK_SECRET = "test-convex-secret";
    mockVerifyWebhook.mockResolvedValue({
      type: "user.created",
      data: {
        id: "user_student_new",
        primary_email_address_id: "email_primary",
        email_addresses: [
          { id: "email_primary", email_address: "student@example.com" },
        ],
        public_metadata: { role: "student" },
        first_name: "New",
        last_name: "Student",
      },
    });

    const response = await POST(
      makeRequest({ method: "POST", url: "https://platform.test/api/webhooks/clerk" })
    );

    expect(response.status).toBe(200);
    expect(mockFetchAction).not.toHaveBeenCalled();
  });

  it("is inert when CONVEX_WEBHOOK_SECRET is not configured", async () => {
    mockVerifyWebhook.mockResolvedValue({
      type: "user.created",
      data: {
        id: "user_invited_no_secret",
        primary_email_address_id: "email_primary",
        email_addresses: [
          { id: "email_primary", email_address: "invited@example.com" },
        ],
        public_metadata: { role: "instructor" },
        first_name: "No",
        last_name: "Secret",
      },
    });

    const response = await POST(
      makeRequest({ method: "POST", url: "https://platform.test/api/webhooks/clerk" })
    );

    expect(response.status).toBe(200);
    expect(mockFetchAction).not.toHaveBeenCalled();
  });

  it("still succeeds when the Drive handoff throws", async () => {
    process.env.CONVEX_WEBHOOK_SECRET = "test-convex-secret";
    mockFetchAction.mockRejectedValue(new Error("convex unavailable"));
    mockVerifyWebhook.mockResolvedValue({
      type: "user.created",
      data: {
        id: "user_invited_failure",
        primary_email_address_id: "email_primary",
        email_addresses: [
          { id: "email_primary", email_address: "invited@example.com" },
        ],
        public_metadata: { role: "instructor" },
        first_name: "Failure",
        last_name: "Case",
      },
    });

    const response = await POST(
      makeRequest({ method: "POST", url: "https://platform.test/api/webhooks/clerk" })
    );

    expect(response.status).toBe(200);
    expect(mockFetchAction).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ name: "clerk/user.created" })
    );
  });
});

describe("Clerk webhook user.deleted", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = "test-signing-secret";
    delete process.env.CONVEX_WEBHOOK_SECRET;
    mockSend.mockResolvedValue(undefined);
    mockFetchAction.mockResolvedValue({ success: true, reused: false });
  });

  it("forwards svix-id as idempotency key and never includes PII in the event", async () => {
    mockVerifyWebhook.mockResolvedValue({
      type: "user.deleted",
      data: { id: "user_deleted_synthetic", created_at: 1_700_000_123_000 },
    });

    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/webhooks/clerk",
        headers: { "svix-id": "msg_synthetic_deleted_001" },
      })
    );

    expect(response.status).toBe(200);
    expect(mockSend).toHaveBeenCalledWith({
      id: "msg_synthetic_deleted_001",
      name: "clerk/user.deleted",
      data: {
        userId: "user_deleted_synthetic",
        clerkUserId: "user_deleted_synthetic",
        eventId: "msg_synthetic_deleted_001",
        occurredAt: 1_700_000_123_000,
      },
    });
    const payload = JSON.stringify(mockSend.mock.calls[0][0]);
    expect(payload).not.toMatch(/@/);
  });

  it("falls back to a deterministic per-user event id when svix-id is absent", async () => {
    mockVerifyWebhook.mockResolvedValue({
      type: "user.deleted",
      data: { id: "user_deleted_no_header" },
    });

    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/webhooks/clerk",
      })
    );

    expect(response.status).toBe(200);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "clerk-user-deleted:user_deleted_no_header",
        name: "clerk/user.deleted",
        data: expect.objectContaining({
          clerkUserId: "user_deleted_no_header",
          eventId: "clerk-user-deleted:user_deleted_no_header",
        }),
      })
    );
  });
});
