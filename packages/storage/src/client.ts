import { S3Client } from "@aws-sdk/client-s3";

const B2_REGION = process.env.B2_REGION || "us-west-002";
const B2_ENDPOINT = process.env.B2_ENDPOINT || `https://s3.${B2_REGION}.backblazeb2.com`;

const b2Clients = new Map<string, S3Client>();

export type B2Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
};

/**
 * Pick credentials for a bucket. Scoped keys are preferred; the broad
 * `B2_KEY_ID` pair remains the fallback during the migration.
 *
 * Trigger.dev writes to two buckets (workspace + recordings) with one
 * runtime, so a single bucket-scoped key cannot cover both.
 */
export function getB2CredentialsForBucket(bucket?: string): B2Credentials {
  const recordingsBucket = process.env.RECORDINGS_BUCKET_NAME?.trim();
  if (bucket && recordingsBucket && bucket === recordingsBucket) {
    const accessKeyId =
      process.env.RECORDINGS_B2_KEY_ID || process.env.B2_KEY_ID;
    const secretAccessKey =
      process.env.RECORDINGS_B2_APPLICATION_KEY || process.env.B2_APPLICATION_KEY;
    if (accessKeyId && secretAccessKey) {
      return { accessKeyId, secretAccessKey };
    }
  }

  const workspaceBucket = process.env.WORKSPACE_STORAGE_BUCKET_NAME?.trim();
  if (bucket && workspaceBucket && bucket === workspaceBucket) {
    const accessKeyId =
      process.env.WORKSPACE_B2_KEY_ID || process.env.B2_KEY_ID;
    const secretAccessKey =
      process.env.WORKSPACE_B2_APPLICATION_KEY || process.env.B2_APPLICATION_KEY;
    if (accessKeyId && secretAccessKey) {
      return { accessKeyId, secretAccessKey };
    }
  }

  const accessKeyId = process.env.B2_KEY_ID;
  const secretAccessKey = process.env.B2_APPLICATION_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "Missing B2 credentials: B2_KEY_ID and B2_APPLICATION_KEY must be set"
    );
  }
  return { accessKeyId, secretAccessKey };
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
        "back to B2_BUCKET_NAME. Set RECORDINGS_BUCKET_NAME to the " +
        "recordings bucket (mentorship-call-storage) in this runtime."
    );
  }
  return bucket;
}

/** Constant used by the recording helpers to guard key shape. */
export const RECORDINGS_KEY_PREFIX = "recordings/";
