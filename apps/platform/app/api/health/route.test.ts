import { afterEach, describe, expect, it } from "vitest";
import { GET } from "./route";

const keys = [
  "AXIOM_TOKEN",
  "AXIOM_DATASET",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "ALERT_WEBHOOK_URL",
  "VERCEL_GIT_COMMIT_SHA",
  "VERCEL_TARGET_ENV",
  "VERCEL_ENV",
  "CONVEX_URL",
  "NEXT_PUBLIC_CONVEX_URL",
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

  describe("deployment identity", () => {
    it("reports the staging environment and staging Convex deployment", async () => {
      setEnv({
        // Real shape on a custom environment: VERCEL_ENV stays "preview",
        // VERCEL_TARGET_ENV carries the custom environment name.
        VERCEL_ENV: "preview",
        VERCEL_TARGET_ENV: "staging",
        NEXT_PUBLIC_CONVEX_URL: "https://hardy-alligator-227.convex.cloud",
      });

      const res = await GET();
      const body = await res.json();

      // NODE_ENV is "production" on every Vercel deployment; VERCEL_TARGET_ENV
      // is what makes staging distinguishable.
      expect(body.data.environment).toBe("staging");
      expect(body.data.convexDeployment).toBe("hardy-alligator-227");
      expect(body.data.convexClientDeployment).toBe("hardy-alligator-227");
      expect(body.data.convexDeploymentMismatch).toBe(false);
    });

    it("reports the production environment and production Convex deployment", async () => {
      setEnv({
        VERCEL_ENV: "production",
        VERCEL_TARGET_ENV: "production",
        NEXT_PUBLIC_CONVEX_URL: "https://fine-bulldog-260.convex.cloud",
      });

      const res = await GET();
      const body = await res.json();

      expect(body.data.environment).toBe("production");
      expect(body.data.convexDeployment).toBe("fine-bulldog-260");
      expect(body.data.convexClientDeployment).toBe("fine-bulldog-260");
      expect(body.data.convexDeploymentMismatch).toBe(false);
    });

    it("falls back to VERCEL_ENV when VERCEL_TARGET_ENV is unset", async () => {
      setEnv({ VERCEL_ENV: "preview" });

      const res = await GET();
      const body = await res.json();

      expect(body.data.environment).toBe("preview");
    });

    it("falls back to NODE_ENV when no Vercel variables are set", async () => {
      setEnv({});

      const res = await GET();
      const body = await res.json();

      expect(body.data.environment).toBe(process.env.NODE_ENV);
    });

    it("prefers CONVEX_URL for the server slug and flags a client mismatch", async () => {
      setEnv({
        // lib/convex-server-call.ts prefers CONVEX_URL; lib/convex.ts (the
        // client path) reads only NEXT_PUBLIC_CONVEX_URL.
        CONVEX_URL: "https://fine-bulldog-260.convex.cloud",
        NEXT_PUBLIC_CONVEX_URL: "https://hardy-alligator-227.convex.cloud",
      });

      const res = await GET();
      const body = await res.json();

      expect(body.data.convexDeployment).toBe("fine-bulldog-260");
      expect(body.data.convexClientDeployment).toBe("hardy-alligator-227");
      expect(body.data.convexDeploymentMismatch).toBe(true);
    });

    it("falls back to NEXT_PUBLIC_CONVEX_URL when CONVEX_URL is unset", async () => {
      setEnv({
        NEXT_PUBLIC_CONVEX_URL: "https://hardy-alligator-227.convex.cloud",
      });

      const res = await GET();
      const body = await res.json();

      expect(body.data.convexDeployment).toBe("hardy-alligator-227");
      expect(body.data.convexClientDeployment).toBe("hardy-alligator-227");
      expect(body.data.convexDeploymentMismatch).toBe(false);
    });

    it("reports null for both slugs when neither variable is set", async () => {
      setEnv({});

      const res = await GET();
      const body = await res.json();

      expect(body.data.convexDeployment).toBeNull();
      expect(body.data.convexClientDeployment).toBeNull();
      expect(body.data.convexDeploymentMismatch).toBe(false);
    });

    it("returns null for a missing or malformed Convex URL", async () => {
      setEnv({ NEXT_PUBLIC_CONVEX_URL: "not a url" });

      const res = await GET();
      const body = await res.json();

      expect(body.data.convexDeployment).toBeNull();
      expect(body.data.convexClientDeployment).toBeNull();
      expect(body.data.convexDeploymentMismatch).toBe(false);
    });
  });
});
