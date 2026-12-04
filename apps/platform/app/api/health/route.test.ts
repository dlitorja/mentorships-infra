import { afterEach, describe, expect, it } from "vitest";
import { GET } from "./route";

const keys = [
  "AXIOM_TOKEN",
  "AXIOM_DATASET",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "ALERT_WEBHOOK_URL",
  "VERCEL_GIT_COMMIT_SHA",
] as const;
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

function setEnv(values: Partial<Record<(typeof keys)[number], string>>) {
  for (const key of keys) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
}

describe("GET /api/health", () => {
  afterEach(() => {
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key] as string;
    }
  });

  it("reports configuration presence without any values", async () => {
    setEnv({
      AXIOM_TOKEN: "axiom-secret-token",
      AXIOM_DATASET: "platform",
      UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "upstash-secret-token",
      ALERT_WEBHOOK_URL: "https://discord.example/webhook",
    });

    const res = await GET();
    const body = await res.json();
    const serialized = JSON.stringify(body);

    expect(res.status).toBe(200);
    expect(body.data.observability).toEqual({ axiomConfigured: true });
    expect(body.data.ratelimit).toEqual({ configured: true });
    expect(body.data.alerts).toEqual({ webhookConfigured: true });
    expect(serialized).not.toContain("axiom-secret-token");
    expect(serialized).not.toContain("upstash-secret-token");
    expect(serialized).not.toContain("discord.example");
  });

  it("reports the deployed commit without any secret material", async () => {
    setEnv({ VERCEL_GIT_COMMIT_SHA: "abc123def456" });

    const res = await GET();
    const body = await res.json();

    expect(body.data.commit).toBe("abc123def456");
  });

  it("reports missing integrations honestly", async () => {
    setEnv({});

    const res = await GET();
    const body = await res.json();

    expect(body.data.observability).toEqual({ axiomConfigured: false });
    expect(body.data.ratelimit).toEqual({ configured: false });
    expect(body.data.alerts).toEqual({ webhookConfigured: false });
  });
});
