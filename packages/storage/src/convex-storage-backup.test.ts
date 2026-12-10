import { describe, expect, it } from "vitest";
import {
  CONVEX_STORAGE_PLAN_LIMIT_BYTES,
  buildOrphanReportKeys,
  buildStorageManifestKeys,
  computeConvexStorageUsage,
  isOrphanCandidate,
  isSha256,
  replaceStorageIdInUrlText,
  selectNewUsageAlertLevel,
  storageBlobKey,
  storageBlobStatus,
  storageLatestManifestCsvKey,
  storageLatestManifestKey,
  toStorageManifestCsv,
  type ConvexStorageManifest,
} from "./convex-storage-backup";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function ref(table: string, field = "storageId") {
  return {
    table,
    documentId: "doc-1",
    field,
    kind: "id" as const,
  };
}

describe("storageBlobKey", () => {
  it("builds the content-addressed key under the existing prefix", () => {
    expect(storageBlobKey(SHA_A)).toBe(
      `convex-storage-backup/sha256/${SHA_A}`
    );
    expect(storageBlobKey(SHA_A.toUpperCase())).toBe(
      `convex-storage-backup/sha256/${SHA_A}`
    );
  });

  it("refuses a value that is not a sha256", () => {
    expect(isSha256(SHA_A)).toBe(true);
    expect(isSha256("not-a-hash")).toBe(false);
    expect(() => storageBlobKey("not-a-hash")).toThrow(/non-sha256/);
  });
});

describe("manifest keys", () => {
  it("lays out dated manifests per deployment and keeps latest mutable", () => {
    const timestamp = Date.UTC(2026, 11, 11, 3, 15, 0, 0);
    expect(buildStorageManifestKeys("fine-bulldog-260", timestamp)).toEqual({
      jsonKey:
        "convex-storage-backup/manifests/fine-bulldog-260/2026/12/11/20261211T031500000Z.json",
      csvKey:
        "convex-storage-backup/manifests/fine-bulldog-260/2026/12/11/20261211T031500000Z.csv",
    });
    expect(buildOrphanReportKeys("prod", timestamp).jsonKey).toContain(
      "convex-storage-backup/orphan-reports/prod/2026/12/11/"
    );
    expect(storageLatestManifestKey("prod")).toBe(
      "convex-storage-backup/manifests/prod/latest.json"
    );
    expect(storageLatestManifestCsvKey("prod")).toBe(
      "convex-storage-backup/manifests/prod/latest.csv"
    );
  });
});

describe("reference classification", () => {
  it("treats a live document reference as referenced", () => {
    expect(storageBlobStatus({ references: [ref("instructors")] })).toBe(
      "referenced"
    );
  });

  it("treats an upload-ledger-only reference as an orphan", () => {
    expect(storageBlobStatus({ references: [ref("fileUploads")] })).toBe(
      "orphan"
    );
    expect(
      storageBlobStatus({
        references: [ref("studentOnboardingUploadRecords")],
      })
    ).toBe("orphan");
  });
});

describe("computeConvexStorageUsage", () => {
  it("adds totals and ignores ledger-only blobs for the referenced count", () => {
    const usage = computeConvexStorageUsage(
      [
        { size: 100, references: [ref("instructors")] },
        { size: 200, references: [] },
        { size: 300, references: [ref("fileUploads")] },
      ],
      CONVEX_STORAGE_PLAN_LIMIT_BYTES
    );

    expect(usage).toMatchObject({
      totalBlobs: 3,
      totalBytes: 600,
      referencedBlobs: 1,
      referencedBytes: 100,
      orphanBlobs: 2,
      orphanBytes: 500,
      alertLevel: 0,
    });
  });

  it("reports the highest threshold reached", () => {
    const usage = computeConvexStorageUsage(
      [{ size: 85, references: [] }],
      100
    );
    expect(usage.percentOfLimit).toBe(85);
    expect(usage.alertLevel).toBe(80);
  });
});

describe("selectNewUsageAlertLevel", () => {
  it("alerts only when a threshold is newly crossed", () => {
    expect(selectNewUsageAlertLevel(0, 0)).toBeNull();
    expect(selectNewUsageAlertLevel(0, 50)).toBe(50);
    expect(selectNewUsageAlertLevel(50, 50)).toBeNull();
    expect(selectNewUsageAlertLevel(50, 80)).toBe(80);
    expect(selectNewUsageAlertLevel(0, 80)).toBe(80);
    expect(selectNewUsageAlertLevel(80, 50)).toBeNull();
  });
});

describe("isOrphanCandidate", () => {
  const now = Date.UTC(2026, 11, 11);
  const day = 24 * 60 * 60 * 1000;

  it("requires no live ref and the configured age", () => {
    expect(
      isOrphanCandidate(
        { references: [], createdAt: now - 31 * day },
        now,
        30
      )
    ).toBe(true);
    expect(
      isOrphanCandidate(
        { references: [], createdAt: now - 29 * day },
        now,
        30
      )
    ).toBe(false);
    expect(
      isOrphanCandidate(
        { references: [ref("instructors")], createdAt: now - 90 * day },
        now,
        30
      )
    ).toBe(false);
  });
});

describe("toStorageManifestCsv", () => {
  it("escapes commas/quotes and includes the reference mapping", () => {
    const manifest: ConvexStorageManifest = {
      version: 1,
      deployment: "prod",
      createdAt: "2026-12-11T03:15:00.000Z",
      scheduledAt: "2026-12-11T03:15:00.000Z",
      scope: "all",
      usage: computeConvexStorageUsage([]),
      failedBlobs: [],
      blobs: [
        {
          storageId: "storage-1",
          sha256: SHA_A,
          size: 10,
          contentType: "image/jpeg",
          createdAt: Date.UTC(2026, 11, 1),
          references: [
            {
              table: "instructors",
              documentId: "doc,1",
              field: "profileImageStorageId",
              kind: "id",
            },
          ],
          status: "referenced",
          b2Key: storageBlobKey(SHA_A),
          alreadyBackedUp: false,
          backedUpAt: "2026-12-11T03:15:00.000Z",
        },
      ],
    };

    const csv = toStorageManifestCsv(manifest);
    expect(csv).toContain("storageId,sha256,sizeBytes");
    expect(csv).toContain(
      '"instructors:doc,1:profileImageStorageId(id)"'
    );
  });
});

describe("replaceStorageIdInUrlText", () => {
  it("rewrites only the storage path segment", () => {
    const oldUrl = `https://prod.convex.cloud/api/storage/${SHA_A}`;
    const result = replaceStorageIdInUrlText(oldUrl, SHA_A, SHA_B);
    expect(result).toBe(`https://prod.convex.cloud/api/storage/${SHA_B}`);
    expect(replaceStorageIdInUrlText("no url here", SHA_A, SHA_B)).toBe(
      "no url here"
    );
  });
});
