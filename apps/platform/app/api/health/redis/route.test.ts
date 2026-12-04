import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const originalFetch = global.fetch;
const originalUrl = process.env.UPSTASH_REDIS_REST_URL;
const originalToken = process.env.UPSTASH_REDIS_REST_TOKEN;

function setEnv(url: string | undefined, token: string | undefined) {
  if (url === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = url;
  if (token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = token;
}

describe("GET /api/health/redis", () => {
  beforeEach(() => {
    setEnv("https://example.upstash.io", "test-token");
  });

  afterEach(() => {
    global.fetch = originalFetch;
    setEnv(originalUrl, originalToken);
  });

  it("reports configured-but-unreachable as 503", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => "unauthorized",
    }) as unknown as typeof fetch;

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.success).toBe(false);
    expect(body.data).toMatchObject({
      configured: true,
      reachable: false,
      error: "http_401",
    });
    // Never echo the configured URL or token.
    expect(JSON.stringify(body)).not.toContain("example.upstash.io");
    expect(JSON.stringify(body)).not.toContain("test-token");
  });

  it("reports a reachable Redis with its latency", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => "PONG",
    }) as unknown as typeof fetch;

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      configured: true,
      reachable: true,
    });
    expect(body.data.latencyMs).toBeTypeOf("number");
  });

  it("treats a 200 without PONG as unhealthy", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => "OK",
    }) as unknown as typeof fetch;

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.data.error).toBe("unexpected_response");
  });

  it("returns 200 and configured:false when Redis is optional/absent", async () => {
    setEnv(undefined, undefined);

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({
      status: "not_configured",
      configured: false,
      reachable: false,
    });
  });
});
