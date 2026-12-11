import { describe, expect, it } from "vitest";
import { normalizeSha256 } from "../../src/trigger/lib/sha256";
import { storageBlobKey } from "../../packages/storage/src/convex-storage-backup";

const SHA = "a".repeat(64);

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
