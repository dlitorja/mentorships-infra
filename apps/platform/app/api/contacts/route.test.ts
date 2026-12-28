import { describe, it, expect, vi, beforeEach } from "vitest";
import { POST } from "./route";
import { makeRequest } from "tests/unit/api-route-utils";
import { getConvexClient } from "@/lib/convex";

vi.mock("@/lib/convex", () => ({
  getConvexClient: vi.fn(),
}));

const mockGetConvexClient = vi.mocked(getConvexClient);
const mutation = vi.fn();

describe("POST /api/contacts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConvexClient.mockReturnValue({ mutation } as never);
  });

  it("returns 429 with Retry-After when contact add is rate limited", async () => {
    mutation.mockRejectedValueOnce(
      Object.assign(new Error("rate limited"), {
        data: { code: "RATE_LIMITED", retryAfter: 5 },
      }),
    );

    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/contacts",
        body: {
          email: "lead-synthetic@example.test",
          artGoals: "Synthetic goal",
        },
      }),
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await response.json()).toEqual({
      error: "Too Many Requests",
      code: "RATE_LIMITED",
      retryAfter: 5,
    });
  });

  it("preserves the existing success response shape", async () => {
    mutation.mockResolvedValueOnce({
      success: true,
      created: true,
      contact: { email: "lead-synthetic@example.test" },
    });
    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/contacts",
        body: { email: "lead-synthetic@example.test" },
      }),
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      success: true,
      contact: { email: "lead-synthetic@example.test" },
    });
  });
});
