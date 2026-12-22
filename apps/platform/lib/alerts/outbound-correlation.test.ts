import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const posthogCaptureException = vi.fn();
const posthogShutdown = vi.fn().mockResolvedValue(undefined);
const posthogConstructor = vi.fn();

vi.mock("posthog-node", () => ({
  PostHog: class MockPostHog {
    captureException = posthogCaptureException;
    shutdown = posthogShutdown;
    constructor(...args: unknown[]) {
      posthogConstructor(...args);
    }
  },
}));

import { captureServerException } from "../posthog-server";
import { reportError, reportInfo } from "../observability";

const ENV_KEYS = [
  "NEXT_PUBLIC_POSTHOG_KEY",
  "NEXT_PUBLIC_POSTHOG_HOST",
  "AXIOM_TOKEN",
  "AXIOM_DATASET",
  "AXIOM_INGEST_URL",
  "AXIOM_URL",
  "VERCEL_GIT_COMMIT_SHA",
  "NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA",
  "NEXT_PUBLIC_RELEASE_SHA",
  "NEXT_PUBLIC_APP_VERSION",
  "APP_VERSION",
  "npm_package_version",
  "NODE_ENV",
] as const;

const saved: Record<string, string | undefined> = {};
const originalFetch = global.fetch;

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  posthogCaptureException.mockClear();
  posthogShutdown.mockClear();
  posthogConstructor.mockClear();
  process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test_public_key";
  process.env.NEXT_PUBLIC_POSTHOG_HOST = "https://us.i.posthog.com";
  process.env.AXIOM_TOKEN = "xaat-test-token";
  process.env.AXIOM_DATASET = "mentorships-staging";
  process.env.AXIOM_INGEST_URL = "https://api.axiom.co";
  process.env.VERCEL_GIT_COMMIT_SHA = "abc123def456";
  process.env.NEXT_PUBLIC_APP_VERSION = "1.2.3";
  delete process.env.AXIOM_URL;
});

afterEach(() => {
  global.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("outbound correlation fields", () => {
  it("attaches requestId/releaseSha/$app_version to PostHog server exceptions", async () => {
    await captureServerException(new Error("boom"), {
      path: "/api/test",
      requestId: "req-server-1",
    });

    expect(posthogConstructor).toHaveBeenCalledTimes(1);
    expect(posthogCaptureException).toHaveBeenCalledTimes(1);
    const [, payload] = posthogCaptureException.mock.calls[0];
    expect(payload).toMatchObject({
      distinctId: "server",
      properties: {
        path: "/api/test",
        requestId: "req-server-1",
        releaseSha: "abc123def456",
        $app_version: "1.2.3",
      },
    });
  });

  it("attaches directly-read public release values to browser Axiom events", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    delete process.env.VERCEL_GIT_COMMIT_SHA;
    delete process.env.APP_VERSION;
    delete process.env.npm_package_version;
    delete process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA;
    process.env.NEXT_PUBLIC_RELEASE_SHA = "public-release-sha";
    process.env.NEXT_PUBLIC_APP_VERSION = "9.9.9";

    try {
      await reportError({
        source: "useVideoCall.test",
        error: new Error("client failed"),
        message: "client failed",
        requestId: "req-browser-public",
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("/api/observability/client");
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      expect(body).toMatchObject({
        requestId: "req-browser-public",
        releaseSha: "public-release-sha",
        $app_version: "9.9.9",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("attaches the same correlation fields to Axiom log events", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", undefined);

    try {
      await reportError({
        source: "test.source",
        error: new Error("failed"),
        message: "failed",
        requestId: "req-axiom-1",
      });
      await reportInfo({
        source: "test.source",
        message: "info",
        requestId: "req-axiom-2",
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const bodies = fetchMock.mock.calls.map((call) => {
        const init = call[1] as RequestInit;
        const parsed = JSON.parse(String(init.body)) as Array<Record<string, unknown>>;
        return parsed[0];
      });
      expect(bodies[0]).toMatchObject({
        requestId: "req-axiom-1",
        releaseSha: "abc123def456",
        $app_version: "1.2.3",
      });
      expect(bodies[1]).toMatchObject({
        requestId: "req-axiom-2",
        releaseSha: "abc123def456",
        $app_version: "1.2.3",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
