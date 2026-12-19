/**
 * Staging-only synthetic fixture helper for the recording-health verification.
 *
 * Every action first verifies the runtime is pointed at the exact staging
 * recordings bucket and that every key/prefix stays under the exact approved
 * synthetic prefix. It returns only safe structured metadata (bucket name,
 * guard booleans, keys, sizes, hashes, numeric range/status data); it never
 * returns signed URLs, credentials, tokens, or other secrets.
 *
 * The helper is manual-only and unscheduled. It uses the staging Trigger
 * runtime's own secret-store credentials through the storage adapter; callers
 * cannot pass credentials.
 */

import { createHash } from "node:crypto";

export const STAGING_RECORDINGS_BUCKET =
  "mentorship-staging-workspace-storage";
export const STAGING_FIXTURE_PREFIX = "recordings/recording-health-b1-";
export const STAGING_FIXTURE_CONTENT_TYPE = "video/mp4";
export const STAGING_FIXTURE_MAX_BYTES = 8 * 1024 * 1024;
export const STAGING_FIXTURE_RANGE_BYTES = 1024;

export type StagingFixtureAction = "upload" | "verify" | "list" | "delete-prefix";

export type StagingFixtureUploadPayload = {
  action: "upload";
  key: string;
  contentBase64: string;
  expectedSha256: string;
  expectedSize: number;
  contentType?: string;
};

export type StagingFixtureVerifyPayload = {
  action: "verify";
  key: string;
  expectedSize?: number;
};

export type StagingFixtureListPayload = {
  action: "list";
  prefix?: string;
};

export type StagingFixtureDeletePrefixPayload = {
  action: "delete-prefix";
  prefix: string;
};

export type StagingFixturePayload =
  | StagingFixtureUploadPayload
  | StagingFixtureVerifyPayload
  | StagingFixtureListPayload
  | StagingFixtureDeletePrefixPayload;

export type StagingFixtureStoredObject = {
  key: string;
  size: number;
};

export type StagingFixtureStoredVersion = {
  key: string;
  versionId: string;
  kind: "upload" | "delete-marker";
};

export type StagingFixtureHeadResult = {
  exists: boolean;
  size: number | null;
  contentType: string | null;
};

export type StagingFixtureRangeResult = {
  status: number;
  contentRange: string | null;
  contentLength: number | null;
  contentType: string | null;
  bytesRead: number;
};

export type StagingFixtureStorage = {
  putObject: (params: {
    bucket: string;
    key: string;
    body: Buffer;
    contentType: string;
  }) => Promise<void>;
  headObject: (params: {
    bucket: string;
    key: string;
  }) => Promise<StagingFixtureHeadResult | null>;
  getRange: (params: {
    bucket: string;
    key: string;
    range: string;
  }) => Promise<StagingFixtureRangeResult>;
  listObjects: (params: {
    bucket: string;
    prefix: string;
  }) => Promise<StagingFixtureStoredObject[]>;
  listVersions: (params: {
    bucket: string;
    prefix: string;
  }) => Promise<StagingFixtureStoredVersion[]>;
  deleteVersions: (params: {
    bucket: string;
    kind: "upload" | "delete-marker";
    entries: Array<{ key: string; versionId: string }>;
  }) => Promise<{ deleted: number }>;
};

export type StagingFixtureBaseResult = {
  ok: boolean;
  action: StagingFixtureAction;
  bucket: string;
  bucketGuard: boolean;
  prefix: string;
};

export type StagingFixtureUploadResult = StagingFixtureBaseResult & {
  action: "upload";
  key: string;
  size: number;
  contentType: string;
  sha256: string;
};

export type StagingFixtureRangeCheck = {
  requestedRange: string | null;
  expectedStatus: 206;
  statusMatches: boolean;
  expectedBytes: number;
  bytesMatch: boolean;
  expectedContentRange: string | null;
  contentRangeMatches: boolean;
  contentTypeMatches: boolean;
};

export type StagingFixtureVerifyResult = StagingFixtureBaseResult & {
  action: "verify";
  key: string;
  exists: boolean;
  head: StagingFixtureHeadResult;
  range: StagingFixtureRangeResult | null;
  rangeCheck: StagingFixtureRangeCheck | null;
  sizeMatches: boolean | null;
};

export type StagingFixtureListResult = StagingFixtureBaseResult & {
  action: "list";
  objectCount: number;
  versionCount: number;
  totalSize: number;
  objects: StagingFixtureStoredObject[];
  versions: Array<{ key: string; versionCount: number }>;
};

export type StagingFixtureDeletePrefixResult = StagingFixtureBaseResult & {
  action: "delete-prefix";
  deletedVersions: number;
  deletedUploads: number;
  deletedDeleteMarkers: number;
  affectedKeys: string[];
};

export type StagingFixtureResult =
  | StagingFixtureUploadResult
  | StagingFixtureVerifyResult
  | StagingFixtureListResult
  | StagingFixtureDeletePrefixResult;

/**
 * Require the runtime's RECORDINGS_BUCKET_NAME to be the exact staging bucket.
 * Throws before any storage call when the guard fails.
 */
export function assertStagingFixtureBucket(
  env: Record<string, string | undefined>
): string {
  const bucket = env.RECORDINGS_BUCKET_NAME?.trim();
  if (bucket !== STAGING_RECORDINGS_BUCKET) {
    throw new Error(
      `Staging fixture bucket guard failed: RECORDINGS_BUCKET_NAME must equal "${STAGING_RECORDINGS_BUCKET}".`
    );
  }
  return bucket;
}

/**
 * Validate a key/prefix stays under the exact approved synthetic prefix.
 * Rejects path traversal/empty suffix/control characters and any key outside
 * `recordings/recording-health-b1-*`.
 */
export function assertStagingFixtureKeyOrPrefix(value: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Staging fixture key/prefix guard failed: value is empty.");
  }
  if (!value.startsWith(STAGING_FIXTURE_PREFIX)) {
    throw new Error(
      `Staging fixture key/prefix guard failed: must start with "${STAGING_FIXTURE_PREFIX}".`,
    );
  }
  if (value.length <= STAGING_FIXTURE_PREFIX.length) {
    throw new Error(
      "Staging fixture key/prefix guard failed: value must include a synthetic run segment after the approved prefix.",
    );
  }
  if (
    value.includes("..") ||
    value.includes("\\") ||
    value.includes("//") ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error(
      "Staging fixture key/prefix guard failed: unsafe path characters.",
    );
  }
  if (!/^recordings\/recording-health-b1-[A-Za-z0-9._/-]+$/.test(value)) {
    throw new Error(
      "Staging fixture key/prefix guard failed: value contains unsupported characters.",
    );
  }
  return value;
}

/** Validate a listing prefix: exact base prefix or a safe run-scoped prefix. */
export function assertStagingFixtureListPrefix(prefix: string): string {
  if (prefix === STAGING_FIXTURE_PREFIX) return prefix;
  return assertStagingFixtureKeyOrPrefix(prefix);
}

export function decodeAndVerifySyntheticFixture(params: {
  contentBase64: string;
  expectedSha256: string;
  expectedSize: number;
}): { body: Buffer; sha256: string; size: number } {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(params.contentBase64)) {
    throw new Error("Synthetic fixture payload is not valid base64.");
  }
  if (!/^[a-f0-9]{64}$/.test(params.expectedSha256)) {
    throw new Error("Synthetic fixture expectedSha256 must be 64 lowercase hex characters.");
  }
  if (
    !Number.isInteger(params.expectedSize) ||
    params.expectedSize <= 0 ||
    params.expectedSize > STAGING_FIXTURE_MAX_BYTES
  ) {
    throw new Error(
      `Synthetic fixture expectedSize must be a positive integer up to ${STAGING_FIXTURE_MAX_BYTES} bytes.`,
    );
  }
  const body = Buffer.from(params.contentBase64, "base64");
  if (body.byteLength !== params.expectedSize) {
    throw new Error(
      `Synthetic fixture size mismatch: decoded ${body.byteLength} bytes, expected ${params.expectedSize}.`,
    );
  }
  if (body.byteLength > STAGING_FIXTURE_MAX_BYTES) {
    throw new Error(
      `Synthetic fixture exceeds ${STAGING_FIXTURE_MAX_BYTES} bytes.`,
    );
  }
  const sha256 = createHash("sha256").update(body).digest("hex");
  if (sha256 !== params.expectedSha256) {
    throw new Error("Synthetic fixture sha256 mismatch.");
  }
  return { body, sha256, size: body.byteLength };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function metadataHttpStatus(error: unknown): number | null {
  if (!isRecord(error)) return null;
  const metadata = error.$metadata;
  if (!isRecord(metadata)) return null;
  return typeof metadata.httpStatusCode === "number"
    ? metadata.httpStatusCode
    : null;
}

export function summarizeStorageError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown storage error";
  const status = metadataHttpStatus(error);
  const name = error.name || "Error";
  return status === null ? name : `${name} (HTTP ${status})`;
}

function guardListedKeys(
  keys: string[],
  requestedPrefix: string,
): void {
  for (const key of keys) {
    if (
      !key.startsWith(requestedPrefix) ||
      !key.startsWith(STAGING_FIXTURE_PREFIX)
    ) {
      throw new Error(
        `Staging fixture list guard failed: returned key is outside approved prefix "${requestedPrefix}".`,
      );
    }
  }
}

async function handleUpload(
  payload: StagingFixtureUploadPayload,
  bucket: string,
  storage: StagingFixtureStorage,
): Promise<StagingFixtureUploadResult> {
  const key = assertStagingFixtureKeyOrPrefix(payload.key);
  // A key must not end with a slash (slash-terminated values are prefixes).
  if (key.endsWith("/")) {
    throw new Error("Staging fixture key guard failed: upload key must not end with '/'.");
  }
  const contentType = payload.contentType ?? STAGING_FIXTURE_CONTENT_TYPE;
  if (contentType !== STAGING_FIXTURE_CONTENT_TYPE) {
    throw new Error(
      `Staging fixture upload guard failed: contentType must equal "${STAGING_FIXTURE_CONTENT_TYPE}".`,
    );
  }
  const decoded = decodeAndVerifySyntheticFixture({
    contentBase64: payload.contentBase64,
    expectedSha256: payload.expectedSha256,
    expectedSize: payload.expectedSize,
  });
  await storage.putObject({
    bucket,
    key,
    body: decoded.body,
    contentType,
  });
  return {
    ok: true,
    action: "upload",
    bucket,
    bucketGuard: true,
    prefix: STAGING_FIXTURE_PREFIX,
    key,
    size: decoded.size,
    contentType,
    sha256: decoded.sha256,
  };
}

async function handleVerify(
  payload: StagingFixtureVerifyPayload,
  bucket: string,
  storage: StagingFixtureStorage,
): Promise<StagingFixtureVerifyResult> {
  const key = assertStagingFixtureKeyOrPrefix(payload.key);
  if (key.endsWith("/")) {
    throw new Error("Staging fixture key guard failed: verify key must not end with '/'.");
  }
  const headResult = await storage.headObject({ bucket, key });
  const head: StagingFixtureHeadResult = headResult ?? {
    exists: false,
    size: null,
    contentType: null,
  };
  const size = head.size;
  const sizeMatches =
    payload.expectedSize === undefined
      ? null
      : head.exists && size === payload.expectedSize;
  if (!head.exists || size === null || size <= 0) {
    return {
      ok: false,
      action: "verify",
      bucket,
      bucketGuard: true,
      prefix: STAGING_FIXTURE_PREFIX,
      key,
      exists: head.exists,
      head,
      range: null,
      rangeCheck: null,
      sizeMatches,
    };
  }
  const expectedBytes = Math.min(size, STAGING_FIXTURE_RANGE_BYTES);
  const requestedRange = `bytes=0-${expectedBytes - 1}`;
  const range = await storage.getRange({ bucket, key, range: requestedRange });
  const expectedContentRange = `bytes 0-${expectedBytes - 1}/${size}`;
  const rangeCheck: StagingFixtureRangeCheck = {
    requestedRange,
    expectedStatus: 206,
    statusMatches: range.status === 206,
    expectedBytes,
    bytesMatch: range.bytesRead === expectedBytes,
    expectedContentRange,
    contentRangeMatches: range.contentRange === expectedContentRange,
    contentTypeMatches: range.contentType === STAGING_FIXTURE_CONTENT_TYPE,
  };
  const ok =
    sizeMatches !== false &&
    rangeCheck.statusMatches &&
    rangeCheck.bytesMatch &&
    rangeCheck.contentRangeMatches &&
    rangeCheck.contentTypeMatches;
  return {
    ok,
    action: "verify",
    bucket,
    bucketGuard: true,
    prefix: STAGING_FIXTURE_PREFIX,
    key,
    exists: true,
    head,
    range,
    rangeCheck,
    sizeMatches,
  };
}

async function handleList(
  payload: StagingFixtureListPayload,
  bucket: string,
  storage: StagingFixtureStorage,
): Promise<StagingFixtureListResult> {
  const prefix = assertStagingFixtureListPrefix(
    payload.prefix ?? STAGING_FIXTURE_PREFIX,
  );
  const objects = await storage.listObjects({ bucket, prefix });
  const versions = await storage.listVersions({ bucket, prefix });
  guardListedKeys(
    objects.map((object): string => object.key),
    prefix,
  );
  guardListedKeys(
    versions.map((version): string => version.key),
    prefix,
  );
  const versionCounts = new Map<string, number>();
  for (const version of versions) {
    versionCounts.set(version.key, (versionCounts.get(version.key) ?? 0) + 1);
  }
  const sortedObjects = [...objects].sort((a, b): number => a.key.localeCompare(b.key));
  const sortedVersions = [...versionCounts.entries()]
    .map(([key, versionCount]): { key: string; versionCount: number } => ({ key, versionCount }))
    .sort((a, b): number => a.key.localeCompare(b.key));
  return {
    ok: true,
    action: "list",
    bucket,
    bucketGuard: true,
    prefix,
    objectCount: sortedObjects.length,
    versionCount: versions.length,
    totalSize: sortedObjects.reduce((sum, object): number => sum + object.size, 0),
    objects: sortedObjects,
    versions: sortedVersions,
  };
}

async function handleDeletePrefix(
  payload: StagingFixtureDeletePrefixPayload,
  bucket: string,
  storage: StagingFixtureStorage,
): Promise<StagingFixtureDeletePrefixResult> {
  const prefix = assertStagingFixtureListPrefix(payload.prefix);
  const versions = await storage.listVersions({ bucket, prefix });
  guardListedKeys(
    versions.map((version): string => version.key),
    prefix,
  );
  const toEntry = (version: StagingFixtureStoredVersion): {
    key: string;
    versionId: string;
  } => ({ key: version.key, versionId: version.versionId });
  const uploads = versions
    .filter((version): boolean => version.kind === "upload")
    .map(toEntry);
  const markers = versions
    .filter((version): boolean => version.kind === "delete-marker")
    .map(toEntry);
  // Delete upload payload versions first. If an upload delete fails, hide
  // markers are left in place so the object cannot reappear as visible.
  let deletedUploads = 0;
  if (uploads.length > 0) {
    const uploadResult = await storage.deleteVersions({
      bucket,
      kind: "upload",
      entries: uploads,
    });
    deletedUploads = uploadResult.deleted;
  }
  let deletedDeleteMarkers = 0;
  if (markers.length > 0) {
    const markerResult = await storage.deleteVersions({
      bucket,
      kind: "delete-marker",
      entries: markers,
    });
    deletedDeleteMarkers = markerResult.deleted;
  }
  return {
    ok: true,
    action: "delete-prefix",
    bucket,
    bucketGuard: true,
    prefix,
    deletedVersions: deletedUploads + deletedDeleteMarkers,
    deletedUploads,
    deletedDeleteMarkers,
    affectedKeys: [...new Set(versions.map((version): string => version.key))].sort(
      (a, b): number => a.localeCompare(b),
    ),
  };
}

export async function runRecordingHealthStagingFixture(
  payload: StagingFixturePayload,
  deps: {
    env: Record<string, string | undefined>;
    storage: StagingFixtureStorage;
  },
): Promise<StagingFixtureResult> {
  // Bucket guard MUST run before any storage method for every action.
  const bucket = assertStagingFixtureBucket(deps.env);
  switch (payload.action) {
    case "upload":
      return handleUpload(payload, bucket, deps.storage);
    case "verify":
      return handleVerify(payload, bucket, deps.storage);
    case "list":
      return handleList(payload, bucket, deps.storage);
    case "delete-prefix":
      return handleDeletePrefix(payload, bucket, deps.storage);
    default:
      throw new Error("Unsupported staging fixture action.");
  }
}
