import { afterEach, describe, expect, it, vi } from "vitest";

import { reportError } from "./observability";

/**
 * Greptile P1 on the screenshare PR: browser-side `reportError` cannot
 * read the server-only AXIOM_TOKEN, so it must forward to the client
 * ingest route instead of silently returning.
 */
describe("reportError on the client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs the event to the client ingest route", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await reportError({
      source: "useVideoCall.screen-share.start",
      error: new DOMException("Permission denied", "NotAllowedError"),
      level: "warn",
      message: "Call failure: Daily startScreenShare rejected",
      context: {
        event: "call.failure",
        failureKind: "permission-blocked",
        browser: "Chrome",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/observability/client");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body)) as {
      source: string;
      level: string;
      context: Record<string, unknown>;
    };
    expect(body.source).toBe("useVideoCall.screen-share.start");
    expect(body.level).toBe("warn");
    expect(body.context).toMatchObject({
      event: "call.failure",
      failureKind: "permission-blocked",
    });
  });

  it("never throws when the ingest route is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    await expect(
      reportError({
        source: "video-call.audio-play-failed",
        error: new Error("blocked"),
      })
    ).resolves.toBeUndefined();
  });
});
