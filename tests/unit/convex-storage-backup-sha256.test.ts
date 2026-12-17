import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  backUpBlob,
  createFailureAlertContext,
  shouldSendFailureAlert,
} from "../../src/trigger/convex-storage-backup";
import { normalizeSha256 } from "../../src/trigger/lib/sha256";
import { storageBlobKey } from "../../packages/storage/src/convex-storage-backup";

const { resendSendMock } = vi.hoisted(() => ({ resendSendMock: vi.fn() }));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: resendSendMock };
  },
}));

const ORIGINAL_ENV = {
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  CONVEX_STORAGE_BACKUP_ALERT_EMAIL:
    process.env.CONVEX_STORAGE_BACKUP_ALERT_EMAIL,
  EMAIL_FROM: process.env.EMAIL_FROM,
};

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

beforeEach(() => {
  resendSendMock.mockReset();
  resendSendMock.mockResolvedValue({ data: { id: "email_test" }, error: null });
  process.env.RESEND_API_KEY = "test-key";
  process.env.CONVEX_STORAGE_BACKUP_ALERT_EMAIL = "alerts@example.test";
  process.env.EMAIL_FROM = "alerts@example.test";
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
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

describe("failure alert flow", () => {
  const failedBlobs = [
    { storageId: "kg_test_1", error: "B2 HEAD failed <403>" },
  ];

  it("sends exactly one detailed alert on a final attempt with blob failures", async () => {
    const alerts = createFailureAlertContext({
      runId: "run_test_detailed",
      attemptNumber: 2,
      maxAttempts: 2,
    });

    expect(
      await alerts.sendDetailed({
        deployment: "hardy-alligator-227",
        failedBlobs,
        runId: "run_test_detailed",
      }),
    ).toBe(true);
    // The outer catch runs after the inner throw; it must not send a second email.
    expect(
      await alerts.sendGeneric({
        message: "1 Convex Storage blob(s) failed",
        runId: "run_test_detailed",
      }),
    ).toBe(false);

    expect(resendSendMock).toHaveBeenCalledTimes(1);
    const [message, options] = resendSendMock.mock.calls[0];
    expect(message.subject).toBe(
      "Convex Storage backup completed with failures",
    );
    expect(options).toEqual({
      idempotencyKey: "convex-storage-backup-failure-run_test_detailed",
    });
  });

  it("sends nothing when an earlier attempt fails and a retry succeeds", async () => {
    const firstAttempt = createFailureAlertContext({
      runId: "run_test_retry",
      attemptNumber: 1,
      maxAttempts: 2,
    });
    expect(firstAttempt.isFinalAttempt).toBe(false);
    expect(
      await firstAttempt.sendDetailed({
        deployment: "hardy-alligator-227",
        failedBlobs,
        runId: "run_test_retry",
      }),
    ).toBe(false);
    expect(
      await firstAttempt.sendGeneric({
        message: "1 Convex Storage blob(s) failed",
        runId: "run_test_retry",
      }),
    ).toBe(false);
    // A successful retry returns without calling an alert path.
    expect(resendSendMock).not.toHaveBeenCalled();
  });

  it("sends one generic alert with the run idempotency key on final failure", async () => {
    const alerts = createFailureAlertContext({
      runId: "run_test_generic",
      attemptNumber: 2,
      maxAttempts: 2,
    });

    expect(
      await alerts.sendGeneric({
        message: "NoSuchBucket",
        runId: "run_test_generic",
      }),
    ).toBe(true);
    expect(
      await alerts.sendGeneric({
        message: "duplicate outer catch",
        runId: "run_test_generic",
      }),
    ).toBe(false);

    expect(resendSendMock).toHaveBeenCalledTimes(1);
    const [message, options] = resendSendMock.mock.calls[0];
    expect(message.subject).toBe("Convex Storage backup FAILED");
    expect(options).toEqual({
      idempotencyKey: "convex-storage-backup-failure-run_test_generic",
    });
  });

  it("falls back to the generic alert when Resend rejects the detailed send", async () => {
    resendSendMock
      .mockResolvedValueOnce({
        data: null,
        error: { message: "provider rejected" },
      })
      .mockResolvedValueOnce({ data: { id: "email_fallback" }, error: null });
    const alerts = createFailureAlertContext({
      runId: "run_test_rejected",
      attemptNumber: 2,
      maxAttempts: 2,
    });

    expect(
      await alerts.sendDetailed({
        deployment: "hardy-alligator-227",
        failedBlobs,
        runId: "run_test_rejected",
      }),
    ).toBe(false);
    expect(
      await alerts.sendGeneric({
        message: "1 Convex Storage blob(s) failed",
        runId: "run_test_rejected",
      }),
    ).toBe(true);
    expect(
      await alerts.sendGeneric({
        message: "duplicate outer catch",
        runId: "run_test_rejected",
      }),
    ).toBe(false);

    expect(resendSendMock).toHaveBeenCalledTimes(2);
    expect(resendSendMock.mock.calls[0][0].subject).toBe(
      "Convex Storage backup completed with failures",
    );
    expect(resendSendMock.mock.calls[1][0].subject).toBe(
      "Convex Storage backup FAILED",
    );
    for (const [, options] of resendSendMock.mock.calls) {
      expect(options).toEqual({
        idempotencyKey: "convex-storage-backup-failure-run_test_rejected",
      });
    }
  });

  it("falls back to the generic alert when the detailed send throws", async () => {
    resendSendMock
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce({ data: { id: "email_fallback" }, error: null });
    const alerts = createFailureAlertContext({
      runId: "run_test_thrown",
      attemptNumber: 2,
      maxAttempts: 2,
    });

    expect(
      await alerts.sendDetailed({
        deployment: "hardy-alligator-227",
        failedBlobs,
        runId: "run_test_thrown",
      }),
    ).toBe(false);
    expect(
      await alerts.sendGeneric({
        message: "1 Convex Storage blob(s) failed",
        runId: "run_test_thrown",
      }),
    ).toBe(true);
    expect(
      await alerts.sendGeneric({
        message: "duplicate outer catch",
        runId: "run_test_thrown",
      }),
    ).toBe(false);

    expect(resendSendMock).toHaveBeenCalledTimes(2);
    for (const [, options] of resendSendMock.mock.calls) {
      expect(options).toEqual({
        idempotencyKey: "convex-storage-backup-failure-run_test_thrown",
      });
    }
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
