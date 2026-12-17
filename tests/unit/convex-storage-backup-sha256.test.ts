import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backUpBlob,
  shouldSendFailureAlert,
} from "../../src/trigger/convex-storage-backup";
import { normalizeSha256 } from "../../src/trigger/lib/sha256";
import { storageBlobKey } from "../../packages/storage/src/convex-storage-backup";

const CONTENT = Buffer.from("legacy convex storage bytes");
const SHA = createHash("sha256").update(CONTENT).digest("hex");
const workDirs: string[] = [];

function legacyBlob(overrides: Record<string, unknown> = {}) {
  return {
    storageId: "kg_legacy_1",
    sha256: null as unknown as string,
    size: CONTENT.length,
    contentType: "application/octet-stream",
    createdAt: 0,
    url: "https://example.test/blob",
    references: [],
    ...overrides,
  };
}

function fakeClient(
  options: {
    existingSize?: number;
    headStatus?: number;
    listedKeys?: string[];
    onPut?: (command: {
      input: { Key: string; Metadata: Record<string, string> };
    }) => void;
  } = {},
) {
  return {
    send: vi.fn(
      async (command: { constructor: { name: string }; input: any }) => {
        if (command.constructor.name === "HeadObjectCommand") {
          if (options.headStatus !== undefined) {
            const error = new Error("UnknownError") as Error & {
              $metadata?: { httpStatusCode?: number };
            };
            error.$metadata = { httpStatusCode: options.headStatus };
            throw error;
          }
          if (options.existingSize === undefined) {
            const error = new Error("NotFound") as Error & {
              $metadata?: { httpStatusCode?: number };
            };
            error.$metadata = { httpStatusCode: 404 };
            throw error;
          }
          return { ContentLength: options.existingSize };
        }
        if (command.constructor.name === "ListObjectsV2Command") {
          return {
            Contents: (options.listedKeys ?? []).map((Key) => ({ Key })),
          };
        }
        if (command.constructor.name === "PutObjectCommand") {
          options.onPut?.(command);
          return {};
        }
        throw new Error(`unexpected command ${command.constructor.name}`);
      },
    ),
  };
}

async function makeWorkDir() {
  const dir = await mkdtemp(join(tmpdir(), "convex-storage-backup-test-"));
  workDirs.push(dir);
  return dir;
}

function stubDownload() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(CONTENT, { status: 200 })),
  );
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    workDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("shouldSendFailureAlert", () => {
  it("skips failure alerts on non-final retry attempts", () => {
    expect(shouldSendFailureAlert(1, 2)).toBe(false);
  });

  it("sends one failure alert on the final retry attempt", () => {
    expect(shouldSendFailureAlert(2, 2)).toBe(true);
  });

  it("treats an unconfigured or single-attempt run as final", () => {
    expect(shouldSendFailureAlert(1, undefined)).toBe(true);
    expect(shouldSendFailureAlert(1, 1)).toBe(true);
  });
});

describe("normalizeSha256", () => {
  it("accepts and normalizes a real sha256", () => {
    expect(normalizeSha256(SHA)).toBe(SHA);
    expect(normalizeSha256(`  ${SHA.toUpperCase()}  `)).toBe(SHA);
  });

  it("returns null for legacy inventory values", () => {
    expect(normalizeSha256(undefined)).toBeNull();
    expect(normalizeSha256(null)).toBeNull();
    expect(normalizeSha256("")).toBeNull();
    expect(normalizeSha256("not-a-hash")).toBeNull();
    expect(normalizeSha256("a".repeat(63))).toBeNull();
    expect(normalizeSha256("g".repeat(64))).toBeNull();
  });

  it("produces a valid content-addressed key from a computed hash", () => {
    expect(storageBlobKey(normalizeSha256(SHA) as string)).toBe(
      `convex-storage-backup/sha256/${SHA}`,
    );
  });
});

describe("backUpBlob legacy hash fallback", () => {
  it("downloads, hashes, uploads, and removes the temp file", async () => {
    const workDir = await makeWorkDir();
    const puts: Array<{ Key: string; Metadata: Record<string, string> }> = [];
    stubDownload();

    const result = await backUpBlob({
      blob: legacyBlob(),
      client: fakeClient({
        onPut: (command) => puts.push(command.input),
      }) as never,
      bucket: "bucket",
      workDir,
      deployment: "fine-bulldog-260",
      previous: undefined,
    });

    expect(result.sha256).toBe(SHA);
    expect(result.b2Key).toBe(`convex-storage-backup/sha256/${SHA}`);
    expect(result.alreadyBackedUp).toBe(false);
    expect(puts).toHaveLength(1);
    expect(puts[0].Key).toBe(`convex-storage-backup/sha256/${SHA}`);
    expect(puts[0].Metadata.sha256).toBe(SHA);
    expect(await readdir(workDir)).toEqual([]);
  });

  it("treats B2 403 HEAD as missing when a narrow list confirms absence", async () => {
    const workDir = await makeWorkDir();
    stubDownload();
    const client = fakeClient({ headStatus: 403, listedKeys: [] });

    const result = await backUpBlob({
      blob: legacyBlob({ sha256: "b".repeat(64) }),
      client: client as never,
      bucket: "bucket",
      workDir,
      deployment: "fine-bulldog-260",
      previous: undefined,
    }).catch((error) => error);

    // The mismatched metadata hash rejects before upload, proving HEAD 403
    // was interpreted as "missing" and the download path was reached.
    expect(result).toBeInstanceOf(Error);
    expect(result.message).toMatch(/sha256 mismatch/);
    expect(
      client.send.mock.calls.some(
        ([command]) => command.constructor.name === "ListObjectsV2Command",
      ),
    ).toBe(true);
    expect(await readdir(workDir)).toEqual([]);
  });

  it("still surfaces a B2 403 when the narrow list finds the object", async () => {
    const workDir = await makeWorkDir();
    stubDownload();
    const client = fakeClient({
      headStatus: 403,
      listedKeys: [`convex-storage-backup/sha256/${SHA}`],
    });

    await expect(
      backUpBlob({
        blob: legacyBlob({ sha256: SHA }),
        client: client as never,
        bucket: "bucket",
        workDir,
        deployment: "fine-bulldog-260",
        previous: undefined,
      }),
    ).rejects.toThrow(/UnknownError/);
    expect(await readdir(workDir)).toEqual([]);
  });

  it("reuses an existing B2 object after computing the hash", async () => {
    const workDir = await makeWorkDir();
    const client = fakeClient({ existingSize: CONTENT.length });
    stubDownload();

    const result = await backUpBlob({
      blob: legacyBlob(),
      client: client as never,
      bucket: "bucket",
      workDir,
      deployment: "fine-bulldog-260",
      previous: undefined,
    });

    expect(result.sha256).toBe(SHA);
    expect(result.alreadyBackedUp).toBe(true);
    expect(client.send).toHaveBeenCalledTimes(1); // one HEAD after hashing, no PUT
    expect(await readdir(workDir)).toEqual([]);
  });

  it("rejects a mismatched inventory hash without uploading", async () => {
    const workDir = await makeWorkDir();
    const client = fakeClient();
    stubDownload();

    await expect(
      backUpBlob({
        blob: legacyBlob({ sha256: "b".repeat(64) }),
        client: client as never,
        bucket: "bucket",
        workDir,
        deployment: "fine-bulldog-260",
        previous: undefined,
      }),
    ).rejects.toThrow(/sha256 mismatch/);
    expect(
      client.send.mock.calls.some(
        ([command]) => command.constructor.name === "PutObjectCommand",
      ),
    ).toBe(false);
    expect(await readdir(workDir)).toEqual([]);
  });

  it("rejects a size mismatch without uploading", async () => {
    const workDir = await makeWorkDir();
    const client = fakeClient();
    stubDownload();

    await expect(
      backUpBlob({
        blob: legacyBlob({ size: CONTENT.length + 1 }),
        client: client as never,
        bucket: "bucket",
        workDir,
        deployment: "fine-bulldog-260",
        previous: undefined,
      }),
    ).rejects.toThrow(/size mismatch/);
    expect(await readdir(workDir)).toEqual([]);
  });
});
