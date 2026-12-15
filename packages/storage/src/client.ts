import { S3Client } from "@aws-sdk/client-s3";

const B2_REGION = process.env.B2_REGION || "us-west-002";
const B2_ENDPOINT = process.env.B2_ENDPOINT || `https://s3.${B2_REGION}.backblazeb2.com`;

const b2Clients = new Map<string, S3Client>();

export type B2Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
};

/**
 * Resolve a scoped credential pair from `<prefix>_KEY_ID` /
 * `<prefix>_APPLICATION_KEY`.
 *
 * - Both set: return the scoped pair.
 * - Exactly one set: throw. A half-configured scoped pair is a
 *   misconfiguration and must not silently fall back to the shared pair.
 * - Neither set: return null so the caller can apply its fallback.
 */
function getScopedB2Pair(
  keyVar: string,
  secretVar: string,
  consumer: string
): B2Credentials | null {
  const accessKeyId = process.env[keyVar]?.trim();
  const secretAccessKey = process.env[secretVar]?.trim();
  if (!accessKeyId && !secretAccessKey) return null;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      `Incomplete B2 scoped credentials for ${consumer}: set both ${keyVar} and ${secretVar}, ` +
        "or unset both to fall back to the shared B2_KEY_ID / B2_APPLICATION_KEY pair."
    );
  }
  return { accessKeyId, secretAccessKey };
}

/**
 * Shared B2 credential pair (`B2_KEY_ID` / `B2_APPLICATION_KEY`).
 *
 * Drive (bucket `huckleberry-drive-files`) owns this pair. During the
 * workspace-storage migration it is also the explicit fallback for the
 * scoped consumers.
 */
function getSharedB2Credentials(consumer: string): B2Credentials {
  const accessKeyId = process.env.B2_KEY_ID;
  const secretAccessKey = process.env.B2_APPLICATION_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      `Missing B2 credentials: B2_KEY_ID and B2_APPLICATION_KEY must be set ` +
        `(${consumer} is using the shared B2_KEY_ID / B2_APPLICATION_KEY pair)`
    );
  }
  return { accessKeyId, secretAccessKey };
}

/**
 * Credentials for the Workspace Storage bucket
 * (`WORKSPACE_STORAGE_BUCKET_NAME`, e.g. `mentorship-workspace-storage`).
 *
 * Preferred: `WORKSPACE_STORAGE_B2_KEY_ID` / `WORKSPACE_STORAGE_B2_APPLICATION_KEY`
 * (scoped to the workspace bucket; provisioned from Bitwarden item
 * `mentorships-convex-workspace-prod`).
 *
 * Transitional fallback: when neither scoped var is set, falls back to the
 * shared `B2_KEY_ID` / `B2_APPLICATION_KEY` pair so nothing breaks before the
 * scoped key is deployed everywhere.
 *
 * REMOVE/FLAG: once `WORKSPACE_STORAGE_B2_*` is set in every runtime
 * (Convex deployment, Trigger.dev, operator scripts), delete the fallback
 * and require the scoped pair. Tracked in docs/runbooks/b2-credentials.md.
 */
export function getWorkspaceStorageB2Credentials(): B2Credentials {
  const scoped = getScopedB2Pair(
    "WORKSPACE_STORAGE_B2_KEY_ID",
    "WORKSPACE_STORAGE_B2_APPLICATION_KEY",
    "workspace storage"
  );
  if (scoped) return scoped;
  return getSharedB2Credentials("workspace storage");
}

/**
 * Credentials for the call-recordings bucket
 * (`RECORDINGS_BUCKET_NAME`, e.g. `mentorship-call-storage`).
 *
 * Preferred: `RECORDINGS_B2_KEY_ID` / `RECORDINGS_B2_APPLICATION_KEY`.
 * Transitional fallback: shared `B2_KEY_ID` / `B2_APPLICATION_KEY`.
 */
export function getRecordingsB2Credentials(): B2Credentials {
  const scoped = getScopedB2Pair(
    "RECORDINGS_B2_KEY_ID",
    "RECORDINGS_B2_APPLICATION_KEY",
    "recordings"
  );
  if (scoped) return scoped;
  return getSharedB2Credentials("recordings");
}

/**
 * Pick credentials for a bucket.
 *
 * - Recordings bucket (`RECORDINGS_BUCKET_NAME`) -> `RECORDINGS_B2_*`
 *   (falls back to shared `B2_*`).
 * - Workspace Storage bucket (`WORKSPACE_STORAGE_BUCKET_NAME`) ->
 *   `WORKSPACE_STORAGE_B2_*` (falls back to shared `B2_*`).
 * - Everything else, including the Drive bucket (`B2_BUCKET_NAME` =
 *   `huckleberry-drive-files`), uses the shared `B2_KEY_ID` /
 *   `B2_APPLICATION_KEY` pair. Scoped workspace/recordings vars never apply
 *   to Drive.
 *
 * Trigger.dev writes to two buckets (workspace + recordings) with one
 * runtime, so a single bucket-scoped key cannot cover both.
 */
export function getB2CredentialsForBucket(bucket?: string): B2Credentials {
  const recordingsBucket = process.env.RECORDINGS_BUCKET_NAME?.trim();
  if (bucket && recordingsBucket && bucket === recordingsBucket) {
    return getRecordingsB2Credentials();
  }

  const workspaceBucket = process.env.WORKSPACE_STORAGE_BUCKET_NAME?.trim();
  if (bucket && workspaceBucket && bucket === workspaceBucket) {
    return getWorkspaceStorageB2Credentials();
  }

  return getSharedB2Credentials("unmatched bucket");
}

export function getB2Client(bucket?: string): S3Client {
  const credentials = getB2CredentialsForBucket(bucket);
  const cacheKey = credentials.accessKeyId;
  const existing = b2Clients.get(cacheKey);
  if (existing) return existing;

  const client = new S3Client({
    region: B2_REGION,
    endpoint: B2_ENDPOINT,
    credentials,
    forcePathStyle: true,
    // B2 does not require the SDK's default flexible checksums, and
    // computing them for a non-seekable web stream fails with
    // "Unable to calculate hash for flowing readable stream".
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  b2Clients.set(cacheKey, client);
  return client;
}

export const B2_BUCKET_NAME = process.env.B2_BUCKET_NAME || "instructor-uploads";
export const B2_BUCKET_REGION = B2_REGION;

/**
 * Bucket that holds call recordings, resolved from
 * `RECORDINGS_BUCKET_NAME`.
 *
 * There is deliberately **no fallback to `B2_BUCKET_NAME`**. Call
 * recordings previously shared the generic bucket, and because three
 * runtimes disagreed about `B2_BUCKET_NAME`, live transfers landed in
 * `instructor-uploads` while the signing path pointed at
 * `mentorship-call-storage` — unplayable recordings, and purges that
 * returned success against the wrong bucket (S3 `DeleteObject` is
 * idempotent, so nothing surfaced).
 *
 * Failing loudly beats silently writing to the wrong bucket. Every
 * runtime that touches recordings must set `RECORDINGS_BUCKET_NAME`
 * (Convex, Trigger.dev, the platform app).
 */
export function getRecordingsBucketName(): string {
  const bucket = process.env.RECORDINGS_BUCKET_NAME?.trim();
  if (!bucket) {
    throw new Error(
      "RECORDINGS_BUCKET_NAME is not set. Call recordings must not fall " +
        "back to B2_BUCKET_NAME. Set it to the recordings bucket " +
        "(mentorship-call-storage) in this runtime."
    );
  }
  return bucket;
}

/** Constant used by the recording helpers to guard key shape. */
export const RECORDINGS_KEY_PREFIX = "recordings/";
