import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../lib/env";

const mocks = vi.hoisted(() => ({
  callConvexQuery: vi.fn(),
  callConvexMutation: vi.fn(),
  getDownloadUrlWithContentDisposition: vi.fn(),
  isShareRevokedCache: vi.fn(),
  getCachedShare: vi.fn(),
  setCachedShare: vi.fn(),
  deleteCachedShare: vi.fn(),
  deleteCachedShareForUser: vi.fn(),
  markShareRevokedCache: vi.fn(),
  verifyConvexToken: vi.fn(),
}));

vi.mock("../lib/convex", () => ({
  callConvexQuery: mocks.callConvexQuery,
  callConvexMutation: mocks.callConvexMutation,
}));
vi.mock("../lib/b2", () => ({
  getDownloadUrlWithContentDisposition:
    mocks.getDownloadUrlWithContentDisposition,
}));
vi.mock("../lib/kv", () => ({
  isShareRevokedCache: mocks.isShareRevokedCache,
  getCachedShare: mocks.getCachedShare,
  setCachedShare: mocks.setCachedShare,
  deleteCachedShare: mocks.deleteCachedShare,
  deleteCachedShareForUser: mocks.deleteCachedShareForUser,
  markShareRevokedCache: mocks.markShareRevokedCache,
}));
vi.mock("../lib/token", () => ({
  verifyConvexToken: mocks.verifyConvexToken,
}));
vi.mock("../lib/observability", () => ({
  logError: vi.fn(),
}));

import { handleSharedDownload } from "./shared";

const env = {} as Env;
const shareToken = "share-token-1234567890";

function request(body: Record<string, unknown>): Request {
  return new Request(`https://worker.example/shared/${shareToken}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("handleSharedDownload", () => {
  beforeEach(() => {
    mocks.callConvexQuery.mockReset();
    mocks.callConvexMutation.mockReset();
    mocks.getDownloadUrlWithContentDisposition.mockReset();
    mocks.isShareRevokedCache.mockReset().mockResolvedValue(false);
    mocks.getCachedShare.mockReset().mockResolvedValue(null);
    mocks.setCachedShare.mockReset().mockResolvedValue(undefined);
    mocks.deleteCachedShare.mockReset().mockResolvedValue(undefined);
    mocks.deleteCachedShareForUser.mockReset().mockResolvedValue(undefined);
    mocks.markShareRevokedCache.mockReset().mockResolvedValue(undefined);
    mocks.verifyConvexToken.mockReset();
  });

  it("rejects requests without an authenticated Convex token", async () => {
    const response = await handleSharedDownload(request({}), env, shareToken);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
    expect(mocks.callConvexQuery).not.toHaveBeenCalled();
  });

  it("returns a signed download URL for an authenticated authorized user", async () => {
    mocks.verifyConvexToken.mockResolvedValue({
      userId: "user_daniel",
      expirationSeconds: 1797466000,
    });
    mocks.callConvexQuery.mockResolvedValue({
      ok: true,
      value: {
        kind: "ok",
        share: {
          id: "share_1",
          createdByUserId: "user_admin",
          createdAt: 1797460000000,
          expiresAt: 1800053352672,
          label: "Joe Sardone - Daniel New Session 1",
        },
        upload: {
          id: "upload_1",
          filename: "drive/file.mp4",
          originalName: "session.mp4",
          contentType: "video/mp4",
          size: 1024,
        },
      },
    });
    mocks.callConvexMutation.mockResolvedValue({
      ok: true,
      value: { success: true },
    });
    mocks.getDownloadUrlWithContentDisposition.mockResolvedValue(
      "https://downloads.example/signed-file"
    );

    const response = await handleSharedDownload(
      request({ convexToken: "convex-jwt" }),
      env,
      shareToken
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      downloadUrl: "https://downloads.example/signed-file",
    });
    expect(mocks.callConvexQuery).toHaveBeenCalledWith(
      env,
      "hdShareLinks:resolveShareByToken",
      { token: shareToken },
      "convex-jwt"
    );
  });

  it("still rejects an authenticated user who is not in the share audience", async () => {
    mocks.verifyConvexToken.mockResolvedValue({
      userId: "user_other",
      expirationSeconds: 1797466000,
    });
    mocks.callConvexQuery.mockResolvedValue({
      ok: true,
      value: { kind: "forbidden" },
    });

    const response = await handleSharedDownload(
      request({ convexToken: "convex-jwt" }),
      env,
      shareToken
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Forbidden" });
    expect(
      mocks.getDownloadUrlWithContentDisposition
    ).not.toHaveBeenCalled();
  });
});
