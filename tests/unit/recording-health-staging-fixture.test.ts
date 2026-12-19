import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assertStagingFixtureBucket,
  assertStagingFixtureKeyOrPrefix,
  assertStagingFixtureListPrefix,
  runRecordingHealthStagingFixture,
  STAGING_FIXTURE_PREFIX,
  STAGING_RECORDINGS_BUCKET,
  summarizeStorageError,
  type StagingFixtureHeadResult,
  type StagingFixtureRangeResult,
  type StagingFixtureStorage,
  type StagingFixtureStoredObject,
  type StagingFixtureStoredVersion,
} from "../../src/trigger/lib/recording-health-staging-fixture";

type Calls = {
  put: Array<{ bucket: string; key: string; body: Buffer; contentType: string }>;
  head: Array<{ bucket: string; key: string }>;
  range: Array<{ bucket: string; key: string; range: string }>;
  listObjects: Array<{ bucket: string; prefix: string }>;
  listVersions: Array<{ bucket: string; prefix: string }>;
  deleteVersions: Array<{ bucket: string; entries: Array<{ key: string; versionId: string }> }>;
};

function createFakeStorage(overrides: Partial<StagingFixtureStorage> = {}): {
  storage: StagingFixtureStorage;
  calls: Calls;
} {
  const calls: Calls = {
    put: [],
    head: [],
    range: [],
    listObjects: [],
    listVersions: [],
    deleteVersions: [],
  };
  const storage: StagingFixtureStorage = {
    putObject: async (params): Promise<void> => {
      calls.put.push(params);
      if (overrides.putObject) await overrides.putObject(params);
    },
    headObject: async (params): Promise<StagingFixtureHeadResult | null> => {
      calls.head.push(params);
      if (overrides.headObject) return overrides.headObject(params);
      return { exists: true, size: 1075616, contentType: "video/mp4" };
    },
    getRange: async (params): Promise<StagingFixtureRangeResult> => {
      calls.range.push(params);
      if (overrides.getRange) return overrides.getRange(params);
      return {
        status: 206,
        contentRange: "bytes 0-1023/1075616",
        contentLength: 1024,
        contentType: "video/mp4",
        bytesRead: 1024,
      };
    },
    listObjects: async (params): Promise<StagingFixtureStoredObject[]> => {
      calls.listObjects.push(params);
      if (overrides.listObjects) return overrides.listObjects(params);
      return [];
    },
    listVersions: async (params): Promise<StagingFixtureStoredVersion[]> => {
      calls.listVersions.push(params);
      if (overrides.listVersions) return overrides.listVersions(params);
      return [];
    },
    deleteVersions: async (params): Promise<{ deleted: number }> => {
      calls.deleteVersions.push(params);
      if (overrides.deleteVersions) return overrides.deleteVersions(params);
      return { deleted: params.entries.length };
    },
  };
  return { storage, calls };
}

const stagingEnv: Record<string, string | undefined> = {
  RECORDINGS_BUCKET_NAME: STAGING_RECORDINGS_BUCKET,
};
const sampleBody = Buffer.from("synthetic-fixture-bytes");
const sampleSha = createHash("sha256").update(sampleBody).digest("hex");
const sampleKey = `${STAGING_FIXTURE_PREFIX}20261219T1531Z/sample.mp4`;

function noStorageCalls(calls: Calls): boolean {
  return (
    calls.put.length === 0 &&
    calls.head.length === 0 &&
    calls.range.length === 0 &&
    calls.listObjects.length === 0 &&
    calls.listVersions.length === 0 &&
    calls.deleteVersions.length === 0
  );
}

describe("recording-health staging fixture guards", (): void => {
  it("requires the exact staging recordings bucket", (): void => {
    expect(assertStagingFixtureBucket(stagingEnv)).toBe(
      STAGING_RECORDINGS_BUCKET
    );
    expect(assertStagingFixtureBucket({
      RECORDINGS_BUCKET_NAME: ` ${STAGING_RECORDINGS_BUCKET} `,
    })).toBe(STAGING_RECORDINGS_BUCKET);
    for (const value of [
      undefined,
      "",
      "mentorship-call-storage",
      "mentorship-workspace-storage",
      "huckleberry-drive-files",
    ]) {
      expect((): void =>
        assertStagingFixtureBucket({ RECORDINGS_BUCKET_NAME: value })
      ).toThrow(/bucket guard failed/);
    }
  });

  it("only allows keys/prefixes under the exact approved synthetic prefix", (): void => {
    expect(assertStagingFixtureKeyOrPrefix(sampleKey)).toBe(sampleKey);
    expect(assertStagingFixtureListPrefix(STAGING_FIXTURE_PREFIX)).toBe(
      STAGING_FIXTURE_PREFIX
    );
    for (const bad of [
      "",
      STAGING_FIXTURE_PREFIX,
      "recordings/recording-health-b10/x.mp4",
      "recordings/recording-health-b1-../escape.mp4",
      "recordings/recording-health-b1-run/../escape.mp4",
      "recordings/other/x.mp4",
      "recordings\\recording-health-b1-run\\x.mp4",
      "recordings/recording-health-b1-run//x.mp4",
      "recordings/recording-health-b1-run/bad name.mp4",
      "recordings/recording-health-b1-run/\u0000x.mp4",
    ]) {
      expect((): void => assertStagingFixtureKeyOrPrefix(bad)).toThrow(
        /guard failed/
      );
    }
  });

  it("aborts before any storage call on wrong bucket for every action", async (): Promise<void> => {
    const wrongEnv = { RECORDINGS_BUCKET_NAME: "mentorship-call-storage" };
    const payloads = [
      {
        action: "upload" as const,
        key: sampleKey,
        contentBase64: sampleBody.toString("base64"),
        expectedSha256: sampleSha,
        expectedSize: sampleBody.byteLength,
      },
      { action: "verify" as const, key: sampleKey },
      { action: "list" as const, prefix: STAGING_FIXTURE_PREFIX },
      {
        action: "delete-prefix" as const,
        prefix: `${STAGING_FIXTURE_PREFIX}20261219T1531Z/`,
      },
    ];
    for (const payload of payloads) {
      const { storage, calls } = createFakeStorage();
      await expect(
        runRecordingHealthStagingFixture(payload, { env: wrongEnv, storage })
      ).rejects.toThrow(/bucket guard failed/);
      expect(noStorageCalls(calls)).toBe(true);
    }
  });

  it("aborts before any storage call on wrong prefix for upload/list/delete/verify", async (): Promise<void> => {
    const cases = [
      {
        action: "upload" as const,
        key: "recordings/other/sample.mp4",
        contentBase64: sampleBody.toString("base64"),
        expectedSha256: sampleSha,
        expectedSize: sampleBody.byteLength,
      },
      { action: "verify" as const, key: "recordings/other/sample.mp4" },
      { action: "list" as const, prefix: "recordings/" },
      { action: "delete-prefix" as const, prefix: "recordings/" },
    ];
    for (const payload of cases) {
      const { storage, calls } = createFakeStorage();
      await expect(
        runRecordingHealthStagingFixture(payload, { env: stagingEnv, storage })
      ).rejects.toThrow(/guard failed/);
      expect(noStorageCalls(calls)).toBe(true);
    }
  });
});

describe("recording-health staging fixture actions", (): void => {
  it("uploads verified synthetic bytes and returns safe structured metadata", async (): Promise<void> => {
    const { storage, calls } = createFakeStorage();
    const result = await runRecordingHealthStagingFixture(
      {
        action: "upload",
        key: sampleKey,
        contentBase64: sampleBody.toString("base64"),
        expectedSha256: sampleSha,
        expectedSize: sampleBody.byteLength,
      },
      { env: stagingEnv, storage }
    );
    expect(result).toMatchObject({
      ok: true,
      action: "upload",
      bucket: STAGING_RECORDINGS_BUCKET,
      bucketGuard: true,
      prefix: STAGING_FIXTURE_PREFIX,
      key: sampleKey,
      size: sampleBody.byteLength,
      contentType: "video/mp4",
      sha256: sampleSha,
    });
    expect(calls.put).toHaveLength(1);
    expect(calls.put[0]?.bucket).toBe(STAGING_RECORDINGS_BUCKET);
    expect(calls.put[0]?.key).toBe(sampleKey);
    expect(calls.put[0]?.body.equals(sampleBody)).toBe(true);
    expect(calls.put[0]?.contentType).toBe("video/mp4");
    expect(JSON.stringify(result)).not.toMatch(/https?:\/\/|X-Amz|Authorization/i);
  });

  it("rejects upload metadata mismatches before storage put", async (): Promise<void> => {
    const { storage, calls } = createFakeStorage();
    await expect(
      runRecordingHealthStagingFixture(
        {
          action: "upload",
          key: sampleKey,
          contentBase64: sampleBody.toString("base64"),
          expectedSha256: "0".repeat(64),
          expectedSize: sampleBody.byteLength,
        },
        { env: stagingEnv, storage }
      )
    ).rejects.toThrow(/sha256 mismatch/);
    await expect(
      runRecordingHealthStagingFixture(
        {
          action: "upload",
          key: sampleKey,
          contentBase64: sampleBody.toString("base64"),
          expectedSha256: sampleSha,
          expectedSize: sampleBody.byteLength + 1,
        },
        { env: stagingEnv, storage }
      )
    ).rejects.toThrow(/size mismatch/);
    await expect(
      runRecordingHealthStagingFixture(
        {
          action: "upload",
          key: sampleKey,
          contentBase64: sampleBody.toString("base64"),
          expectedSha256: sampleSha,
          expectedSize: sampleBody.byteLength,
          contentType: "application/octet-stream",
        },
        { env: stagingEnv, storage }
      )
    ).rejects.toThrow(/contentType must equal/);
    expect(calls.put).toHaveLength(0);
  });

  it("verifies HEAD and Range 206 exact content-range/bytes/content-type", async (): Promise<void> => {
    const { storage, calls } = createFakeStorage();
    const result = await runRecordingHealthStagingFixture(
      { action: "verify", key: sampleKey, expectedSize: 1075616 },
      { env: stagingEnv, storage }
    );
    expect(result).toMatchObject({
      ok: true,
      action: "verify",
      bucket: STAGING_RECORDINGS_BUCKET,
      bucketGuard: true,
      key: sampleKey,
      exists: true,
      sizeMatches: true,
      head: { exists: true, size: 1075616, contentType: "video/mp4" },
      rangeCheck: {
        requestedRange: "bytes=0-1023",
        expectedStatus: 206,
        statusMatches: true,
        expectedBytes: 1024,
        bytesMatch: true,
        expectedContentRange: "bytes 0-1023/1075616",
        contentRangeMatches: true,
        contentTypeMatches: true,
      },
    });
    expect(calls.range).toEqual([
      {
        bucket: STAGING_RECORDINGS_BUCKET,
        key: sampleKey,
        range: "bytes=0-1023",
      },
    ]);
  });

  it("fails verify on missing object, short range, or wrong range metadata", async (): Promise<void> => {
    const missing = await runRecordingHealthStagingFixture(
      { action: "verify", key: sampleKey },
      {
        env: stagingEnv,
        storage: createFakeStorage({
          headObject: async (): Promise<StagingFixtureHeadResult | null> => null,
        }).storage,
      }
    );
    expect(missing).toMatchObject({
      ok: false,
      exists: false,
      range: null,
      rangeCheck: null,
    });

    const badRange = await runRecordingHealthStagingFixture(
      { action: "verify", key: sampleKey, expectedSize: 1075616 },
      {
        env: stagingEnv,
        storage: createFakeStorage({
          getRange: async (): Promise<StagingFixtureRangeResult> => ({
            status: 200,
            contentRange: "bytes 0-1023/1075616",
            contentLength: 100,
            contentType: "video/mp4",
            bytesRead: 100,
          }),
        }).storage,
      }
    );
    expect(badRange).toMatchObject({
      ok: false,
      rangeCheck: {
        statusMatches: false,
        bytesMatch: false,
        contentRangeMatches: true,
        contentTypeMatches: true,
      },
    });
  });

  it("lists only approved prefix objects and groups versions", async (): Promise<void> => {
    const objects: StagingFixtureStoredObject[] = [
      { key: sampleKey, size: 10 },
      { key: `${STAGING_FIXTURE_PREFIX}run/b.mp4`, size: 20 },
    ];
    const versions: StagingFixtureStoredVersion[] = [
      { key: sampleKey, versionId: "v1", kind: "upload" },
      { key: sampleKey, versionId: "v2", kind: "delete-marker" },
      { key: `${STAGING_FIXTURE_PREFIX}run/b.mp4`, versionId: "v3", kind: "upload" },
    ];
    const { storage, calls } = createFakeStorage({
      listObjects: async (): Promise<StagingFixtureStoredObject[]> => objects,
      listVersions: async (): Promise<StagingFixtureStoredVersion[]> => versions,
    });
    const result = await runRecordingHealthStagingFixture(
      { action: "list", prefix: STAGING_FIXTURE_PREFIX },
      { env: stagingEnv, storage }
    );
    expect(result).toMatchObject({
      ok: true,
      action: "list",
      bucketGuard: true,
      prefix: STAGING_FIXTURE_PREFIX,
      objectCount: 2,
      versionCount: 3,
      totalSize: 30,
    });
    if (result.action === "list") {
      expect(result.objects.map((object): string => object.key)).toEqual(
        [sampleKey, `${STAGING_FIXTURE_PREFIX}run/b.mp4`].sort((a, b): number => a.localeCompare(b))
      );
      expect(result.versions).toEqual(
        [
          { key: sampleKey, versionCount: 2 },
          { key: `${STAGING_FIXTURE_PREFIX}run/b.mp4`, versionCount: 1 },
        ].sort((a, b): number => a.key.localeCompare(b.key))
      );
    }
    expect(calls.listObjects).toHaveLength(1);
    expect(calls.listVersions).toHaveLength(1);
  });

  it("aborts list if storage unexpectedly returns a key outside the prefix", async (): Promise<void> => {
    const { storage } = createFakeStorage({
      listObjects: async (): Promise<StagingFixtureStoredObject[]> => [{ key: "recordings/other/leak.mp4", size: 1 }],
    });
    await expect(
      runRecordingHealthStagingFixture(
        { action: "list", prefix: STAGING_FIXTURE_PREFIX },
        { env: stagingEnv, storage }
      )
    ).rejects.toThrow(/list guard failed/);
  });

  it("deletes every version only under the approved prefix", async (): Promise<void> => {
    const runPrefix = `${STAGING_FIXTURE_PREFIX}20261219T1531Z/`;
    const versions: StagingFixtureStoredVersion[] = [
      { key: `${runPrefix}a.mp4`, versionId: "v1", kind: "upload" },
      { key: `${runPrefix}a.mp4`, versionId: "v2", kind: "delete-marker" },
      { key: `${runPrefix}b.mp4`, versionId: "v3", kind: "upload" },
    ];
    const { storage, calls } = createFakeStorage({
      listVersions: async (): Promise<StagingFixtureStoredVersion[]> => versions,
    });
    const result = await runRecordingHealthStagingFixture(
      { action: "delete-prefix", prefix: runPrefix },
      { env: stagingEnv, storage }
    );
    expect(result).toMatchObject({
      ok: true,
      action: "delete-prefix",
      bucketGuard: true,
      prefix: runPrefix,
      deletedVersions: 3,
      deletedUploads: 2,
      deletedDeleteMarkers: 1,
      affectedKeys: [`${runPrefix}a.mp4`, `${runPrefix}b.mp4`],
    });
    expect(calls.listVersions).toEqual([
      { bucket: STAGING_RECORDINGS_BUCKET, prefix: runPrefix },
    ]);
    // Uploads must be deleted before delete markers so an older upload cannot
    // reappear if its marker is removed first or a delete fails.
    expect(calls.deleteVersions).toHaveLength(2);
    expect(calls.deleteVersions[0]?.bucket).toBe(STAGING_RECORDINGS_BUCKET);
    expect(calls.deleteVersions[0]?.entries).toEqual([
      { key: `${runPrefix}a.mp4`, versionId: "v1" },
      { key: `${runPrefix}b.mp4`, versionId: "v3" },
    ]);
    expect(calls.deleteVersions[1]?.bucket).toBe(STAGING_RECORDINGS_BUCKET);
    expect(calls.deleteVersions[1]?.entries).toEqual([
      { key: `${runPrefix}a.mp4`, versionId: "v2" },
    ]);
  });

  it("leaves delete markers untouched when upload version deletion fails", async (): Promise<void> => {
    const runPrefix = `${STAGING_FIXTURE_PREFIX}20261219T1531Z/`;
    const versions: StagingFixtureStoredVersion[] = [
      { key: `${runPrefix}a.mp4`, versionId: "upload-1", kind: "upload" },
      { key: `${runPrefix}a.mp4`, versionId: "marker-1", kind: "delete-marker" },
    ];
    let deleteCall = 0;
    const { storage, calls } = createFakeStorage({
      listVersions: async (): Promise<StagingFixtureStoredVersion[]> =>
        versions,
      deleteVersions: async (params): Promise<{ deleted: number }> => {
        deleteCall += 1;
        if (deleteCall === 1) throw new Error("delete upload failed");
        return { deleted: params.entries.length };
      },
    });
    await expect(
      runRecordingHealthStagingFixture(
        { action: "delete-prefix", prefix: runPrefix },
        { env: stagingEnv, storage }
      )
    ).rejects.toThrow(/delete upload failed/);
    expect(calls.deleteVersions).toHaveLength(1);
    expect(calls.deleteVersions[0]?.entries).toEqual([
      { key: `${runPrefix}a.mp4`, versionId: "upload-1" },
    ]);
  });

  it("does not call delete when prefix is already empty", async (): Promise<void> => {
    const { storage, calls } = createFakeStorage();
    const result = await runRecordingHealthStagingFixture(
      { action: "delete-prefix", prefix: STAGING_FIXTURE_PREFIX },
      { env: stagingEnv, storage }
    );
    expect(result).toMatchObject({
      ok: true,
      action: "delete-prefix",
      deletedVersions: 0,
      deletedUploads: 0,
      deletedDeleteMarkers: 0,
      affectedKeys: [],
    });
    expect(calls.deleteVersions).toHaveLength(0);
  });

  it("summarizes storage errors without exposing raw messages", (): void => {
    const error = new Error("secret-looking message https://signed.example/x");
    error.name = "AccessDenied";
    expect(summarizeStorageError(error)).toBe("AccessDenied");
    expect(summarizeStorageError("not an error")).toBe("unknown storage error");
  });
});
