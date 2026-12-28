import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeRequest } from "../../../../../tests/unit/api-route-utils";
import { POST } from "./route";
import { getConvexClient } from "@/lib/convex";

vi.mock("@/lib/convex", () => ({
  getConvexClient: vi.fn(),
}));

const mockGetConvexClient = vi.mocked(getConvexClient);
const mutation = vi.fn();

describe("POST /api/contacts (web)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConvexClient.mockReturnValue({ mutation } as never);
  });

  it("returns 429 with Retry-After when contact add is rate limited", async () => {
    mutation.mockRejectedValueOnce(
      Object.assign(new Error("rate limited"), {
        data: { code: "RATE_LIMITED", retryAfter: 6 },
      }),
    );
    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://web.test/api/contacts",
        body: { email: "lead-synthetic@example.test" },
      }),
    );
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("6");
    expect(await response.json()).toEqual({
      error: "Too Many Requests",
      code: "RATE_LIMITED",
      retryAfter: 6,
    });
  });
});
