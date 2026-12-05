import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const originalFetch = global.fetch;
const envKeys = [
  "INNGEST_API_KEY",
  "INNGEST_APP_ID",
  "INNGEST_SERVE_ORIGIN",
  "NEXT_PUBLIC_URL",
] as const;
const original = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

function setEnv(values: Partial<Record<(typeof envKeys)[number], string>>) {
  for (const key of envKeys) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
}

describe("GET /api/health/inngest", () => {
  beforeEach(() => {
    setEnv({
      INNGEST_API_KEY: "sk-inn-api-test",
      INNGEST_APP_ID: "mentorships-platform",
      INNGEST_SERVE_ORIGIN: "https://dev.mentorships.huckleberry.art",
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    setEnv(original);
  });

  it("reports healthy when the app URL matches the production host", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          latestSync: {
            url: "https://dev.mentorships.huckleberry.art/api/inngest",
            status: "success",
          },
        },
      }),
    }) as unknown as typeof fetch;

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      status: "healthy",
      configured: true,
      actualHost: "dev.mentorships.huckleberry.art",
      syncStatus: "success",
    });
  });

  it("fails when a Preview deployment overwrote the Production app URL", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          latestSync: {
            url: "https://mentorships-infra-platform-abc123.vercel.app/api/inngest",
            status: "success",
          },
        },
      }),
    }) as unknown as typeof fetch;

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.data).toMatchObject({
      status: "unhealthy",
      error: "host_mismatch",
      actualHost: "mentorships-infra-platform-abc123.vercel.app",
    });
  });

  it("reports a sync failure separately from a host mismatch", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          latestSync: {
            url: "https://dev.mentorships.huckleberry.art/api/inngest",
            status: "error",
          },
        },
      }),
    }) as unknown as typeof fetch;

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.data.error).toBe("sync_error");
  });

  it("fails when the app has no sync URL", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { latestSync: { status: "error" } } }),
    }) as unknown as typeof fetch;

    const res = await GET();
    expect(res.status).toBe(503);
    expect((await res.json()).data.error).toBe("app_url_missing");
  });

  it("is optional when the API key is absent", async () => {
    setEnv({ INNGEST_SERVE_ORIGIN: "https://dev.mentorships.huckleberry.art" });
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).data.configured).toBe(false);
  });
});
