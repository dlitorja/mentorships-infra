import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sendMock, getB2ClientMock } = vi.hoisted(() => ({
  sendMock: vi.fn(),
  getB2ClientMock: vi.fn(),
}));

// Keep the real `getRecordingsBucketName` (so the missing-env test
// exercises production code, not a copy of it) and stub only the SDK
// client. `getB2ClientMock` records the bucket argument so tests can
// prove deletion resolves the scoped recordings credentials.
vi.mock("./client", async () => {
  const actual = await vi.importActual<typeof import("./client")>("./client");
  getB2ClientMock.mockImplementation(() => ({ send: sendMock }));
  return {
    ...actual,
    getB2Client: getB2ClientMock,
  };
});

const signMock = vi.hoisted(() => vi.fn().mockResolvedValue("https://signed.example/x"));
vi.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: signMock }));

import {
  deleteRecordingFromB2,
  getRecordingDownloadUrl,
  getRecordingStreamUrl,
  headRecordingFile,
  uploadRecordingFromUrl,
} from "./recordings";

const REC_BUCKET = "mentorship-call-storage";
const KEY = "recordings/kd7abc/rec-1.mp4";

beforeEach(() => {
  process.env.RECORDINGS_BUCKET_NAME = REC_BUCKET;
  sendMock.mockReset();
  getB2ClientMock.mockClear();
  signMock.mockClear();
});

afterEach(() => {
  delete process.env.RECORDINGS_BUCKET_NAME;
});

describe("recording bucket resolution", () => {
  it("throws instead of falling back when RECORDINGS_BUCKET_NAME is unset", async () => {
    // The whole point of the split: a runtime without the env var must
    // fail loudly, not silently write to B2_BUCKET_NAME.
    delete process.env.RECORDINGS_BUCKET_NAME;
    await expect(getRecordingStreamUrl(KEY, "video/mp4")).rejects.toThrow(
      /RECORDINGS_BUCKET_NAME is not set/
    );
    // Prove the real resolver ran, not a mock: the production message
    // mentions the forbidden fallback.
    await expect(deleteRecordingFromB2(KEY)).rejects.toThrow(
      /must not fall back to B2_BUCKET_NAME/
    );
  });
});

describe("recording key guard", () => {
  it("rejects keys outside the recordings/ namespace", async () => {
    await expect(
      getRecordingStreamUrl("2026-10-27/workspaces/ws/image.png", "image/png")
    ).rejects.toThrow(/must start with "recordings\/"/);
    await expect(deleteRecordingFromB2("bulk-downloads/x.zip")).rejects.toThrow(
      /must start with "recordings\/"/
    );
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe("recording object operations target the recordings bucket", () => {
  it("signs stream and download URLs against RECORDINGS_BUCKET_NAME", async () => {
    await getRecordingStreamUrl(KEY, "video/mp4");
    const streamCmd = signMock.mock.calls[0][1];
    expect(streamCmd.input.Bucket).toBe(REC_BUCKET);
    expect(streamCmd.input.Key).toBe(KEY);

    await getRecordingDownloadUrl(KEY, "Session.mp4");
    const downloadCmd = signMock.mock.calls[1][1];
    expect(downloadCmd.input.Bucket).toBe(REC_BUCKET);
    expect(downloadCmd.input.ResponseContentDisposition).toContain("Session.mp4");
  });

  it("deletes every version and hide marker for the recording", async () => {
    sendMock
      .mockResolvedValueOnce({
        Versions: [{ Key: KEY, VersionId: "v1" }],
        DeleteMarkers: [{ Key: KEY, VersionId: "hide-1" }],
        IsTruncated: false,
      })
      .mockResolvedValueOnce({ Errors: [] });

    await deleteRecordingFromB2(KEY);

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(sendMock.mock.calls[0][0].input).toMatchObject({
      Bucket: REC_BUCKET,
      Prefix: KEY,
    });
    expect(sendMock.mock.calls[1][0].input).toMatchObject({
      Bucket: REC_BUCKET,
      Delete: {
        Objects: [
          { Key: KEY, VersionId: "v1" },
          { Key: KEY, VersionId: "hide-1" },
        ],
      },
    });
    // Greptile P1: deletion must resolve credentials by bucket so a
    // runtime with only RECORDINGS_B2_* can purge recordings.
    expect(getB2ClientMock).toHaveBeenCalledWith(REC_BUCKET);
  });

  it("paginates versions and deletes uploads before hide markers", async () => {
    sendMock
      .mockResolvedValueOnce({
        Versions: [{ Key: KEY, VersionId: "v1", Size: 10 }],
        IsTruncated: true,
        NextKeyMarker: "next-key",
        NextVersionIdMarker: "next-version",
      })
      .mockResolvedValueOnce({
        Versions: [{ Key: KEY, VersionId: "v2", Size: 10 }],
        DeleteMarkers: [{ Key: KEY, VersionId: "hide-1" }],
        IsTruncated: false,
      })
      .mockResolvedValueOnce({ Errors: [] })
      .mockResolvedValueOnce({ Errors: [] });

    await deleteRecordingFromB2(KEY);

    expect(sendMock.mock.calls[1][0].input).toMatchObject({
      KeyMarker: "next-key",
      VersionIdMarker: "next-version",
    });
    expect(sendMock.mock.calls[2][0].input.Delete.Objects).toEqual([
      { Key: KEY, VersionId: "v1" },
      { Key: KEY, VersionId: "v2" },
    ]);
    expect(sendMock.mock.calls[3][0].input.Delete.Objects).toEqual([
      { Key: KEY, VersionId: "hide-1" },
    ]);
  });

  it("ignores neighboring keys returned by the prefix scan", async () => {
    sendMock
      .mockResolvedValueOnce({
        Versions: [
          { Key: `${KEY}-neighbor`, VersionId: "neighbor-v1", Size: 10 },
          { Key: KEY, VersionId: "v1", Size: 10 },
        ],
        DeleteMarkers: [{ Key: KEY, VersionId: "hide-1" }],
        IsTruncated: false,
      })
      .mockResolvedValueOnce({ Errors: [] })
      .mockResolvedValueOnce({ Errors: [] });

    await deleteRecordingFromB2(KEY);

    expect(sendMock.mock.calls[1][0].input.Delete.Objects).toEqual([
      { Key: KEY, VersionId: "v1" },
    ]);
    expect(sendMock.mock.calls[2][0].input.Delete.Objects).toEqual([
      { Key: KEY, VersionId: "hide-1" },
    ]);
  });

  it("leaves the hide marker when upload deletion fails", async () => {
    sendMock
      .mockResolvedValueOnce({
        Versions: [{ Key: KEY, VersionId: "v1", Size: 10 }],
        DeleteMarkers: [{ Key: KEY, VersionId: "hide-1" }],
        IsTruncated: false,
      })
      .mockResolvedValueOnce({
        Errors: [{ Code: "InternalError", Key: KEY, VersionId: "v1" }],
      });

    await expect(deleteRecordingFromB2(KEY)).rejects.toThrow(/Failed to delete/);
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it("HEADs the recording in the recordings bucket", async () => {
    sendMock.mockResolvedValue({
      ContentLength: 123,
      ContentType: "video/mp4",
      LastModified: new Date(),
      ETag: '"abc"',
    });
    const meta = await headRecordingFile(KEY);
    expect(meta?.size).toBe(123);
    expect(sendMock.mock.calls[0][0].input).toMatchObject({
      Bucket: REC_BUCKET,
      Key: KEY,
    });
  });
});

describe("uploadRecordingFromUrl", () => {
  it("puts the object into the recordings bucket", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("video-bytes"));
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { "content-length": "11" },
        })
      )
    );
    sendMock.mockResolvedValue({ ETag: '"etag"', VersionId: "v1" });

    await uploadRecordingFromUrl({
      sourceUrl: "https://daily.example/rec.mp4",
      key: KEY,
      contentType: "video/mp4",
    });

    expect(sendMock.mock.calls[0][0].input).toMatchObject({
      Bucket: REC_BUCKET,
      Key: KEY,
    });
    vi.unstubAllGlobals();
  });
});
