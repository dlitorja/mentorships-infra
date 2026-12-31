import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest } from "tests/unit/api-route-utils";
import { GET } from "./route";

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

describe("GET /api/seminars/[slug]", () => {
  it("returns 404 when flag is off or slug is invalid", async () => {
    delete process.env.SEMINAR_MVP_ENABLED;
    let res = await GET(makeRequest({ url: "https://platform.test/api/seminars/neil" }), {
      params: Promise.resolve({ slug: "neil" }),
    });
    expect(res.status).toBe(404);
    process.env.SEMINAR_MVP_ENABLED = "true";
    res = await GET(makeRequest({ url: "https://platform.test/api/seminars/bad_slug" }), {
      params: Promise.resolve({ slug: "bad_slug" }),
    });
    expect(res.status).toBe(404);
    expect(mockGetConvex).not.toHaveBeenCalled();
  });

  it("returns only the public seminar projection", async () => {
    const query = vi.fn().mockResolvedValue({
      slug: "neil-gray-january",
      title: "Neil Gray January Seminar",
      description: null,
      hostName: "Neil Gray",
      startAt: 1893456000000,
      endAt: null,
      timezone: "UTC",
      capacity: 150,
      registeredCount: 2,
      remainingCapacity: 148,
    });
    mockGetConvex.mockReturnValue({ query } as never);
    const res = await GET(makeRequest({ url: "https://platform.test/api/seminars/neil-gray-january" }), {
      params: Promise.resolve({ slug: "neil-gray-january" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { seminar: { slug: string; capacity: number } };
    expect(body.seminar).toMatchObject({ slug: "neil-gray-january", capacity: 150 });
    expect(JSON.stringify(body)).not.toContain("@");
  });
});
