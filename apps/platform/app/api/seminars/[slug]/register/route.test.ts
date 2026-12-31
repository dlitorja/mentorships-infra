import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest } from "tests/unit/api-route-utils";
import { POST } from "./route";

vi.mock("@/lib/convex", () => ({
  getConvexClient: vi.fn(),
}));
const { getConvexClient } = await import("@/lib/convex");
const mockGetConvex = vi.mocked(getConvexClient);
const originalFlag = process.env.SEMINAR_MVP_ENABLED;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.SEMINAR_MVP_ENABLED = "true";
});
afterEach(() => {
  if (originalFlag === undefined) delete process.env.SEMINAR_MVP_ENABLED;
  else process.env.SEMINAR_MVP_ENABLED = originalFlag;
});

function req(body: object): ReturnType<typeof makeRequest> {
  return makeRequest({
    method: "POST",
    url: "https://platform.test/api/seminars/neil-gray-january/register",
    body,
  });
}

describe("POST /api/seminars/[slug]/register", () => {
  it("returns 404 when flag is off", async () => {
    delete process.env.SEMINAR_MVP_ENABLED;
    const res = await POST(req({ name: "Ada", email: "ada@example.test" }), {
      params: Promise.resolve({ slug: "neil-gray-january" }),
    });
    expect(res.status).toBe(404);
    expect(mockGetConvex).not.toHaveBeenCalled();
  });

  it("registers, normalizes response, and maps full/duplicate/closed/not-found", async () => {
    const mutation = vi.fn().mockResolvedValueOnce({
      result: "registered",
      registrationId: "reg_1",
      capacityRemaining: 149,
    });
    mockGetConvex.mockReturnValue({ mutation } as never);
    let res = await POST(req({ name: "Ada Example", email: "ada@example.test" }), {
      params: Promise.resolve({ slug: "neil-gray-january" }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      ok: true,
      status: "registered",
      capacityRemaining: 149,
    });
    expect(mutation).toHaveBeenCalledWith(expect.anything(), {
      slug: "neil-gray-january",
      name: "Ada Example",
      email: "ada@example.test",
    });

    const cases: Array<[string, number]> = [
      ["full", 409],
      ["already_registered", 409],
      ["closed", 409],
      ["not_open", 409],
      ["not_found", 404],
      ["invalid", 400],
    ];
    for (const [result, status] of cases) {
      mutation.mockResolvedValueOnce({
        result,
        ...(result === "already_registered" ? { capacityRemaining: 0 } : {}),
      });
      res = await POST(req({ name: "Ada Example", email: "ada@example.test" }), {
        params: Promise.resolve({ slug: "neil-gray-january" }),
      });
      expect(res.status).toBe(status);
    }
  });

  it("rejects invalid input without calling Convex", async () => {
    const res = await POST(req({ name: "", email: "not-an-email" }), {
      params: Promise.resolve({ slug: "neil-gray-january" }),
    });
    expect(res.status).toBe(400);
    expect(mockGetConvex).not.toHaveBeenCalled();
  });
});
