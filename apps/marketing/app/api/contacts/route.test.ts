import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeRequest } from "../../../../../tests/unit/api-route-utils";
import { POST } from "./route";

describe("POST /api/contacts (marketing proxy)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("propagates 429 and Retry-After from the web contacts API", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: "Too Many Requests",
          code: "RATE_LIMITED",
          retryAfter: 9,
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "9",
          },
        },
      ),
    );

    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://marketing.test/api/contacts",
        body: { email: "lead-synthetic@example.test", artGoals: "Synthetic" },
      }),
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("9");
    expect(await response.json()).toEqual({
      error: "Too Many Requests",
      code: "RATE_LIMITED",
      retryAfter: 9,
    });
  });
});
