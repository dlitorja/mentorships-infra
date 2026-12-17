import { logger, schedules } from "@trigger.dev/sdk";
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Resend } from "resend";
import {
  CONVEX_STORAGE_LATEST_MANIFEST_KEY,
  CONVEX_STORAGE_PLAN_LIMIT_BYTES,
  buildStorageManifestKeys,
  storageLatestManifestCsvKey,
  storageLatestManifestKey,
  computeConvexStorageUsage,
  formatBytes,
  selectNewUsageAlertLevel,
  storageBlobKey,
  storageBlobStatus,
  getB2CredentialsForBucket,
  toStorageManifestCsv,
  type ConvexStorageManifest,
  type ConvexStorageManifestBlob,
  type ConvexStorageUsage,
} from "@mentorships/storage";
import { resolveFrom } from "../../packages/emails/src/envelope";
import {
  deploymentNameFromConvexUrl,
  fetchConvexStorageInventory,
  getConvexCloudUrl,
  type ConvexStorageInventoryBlob,
} from "./lib/convexStorageInventory";
import { normalizeSha256 } from "./lib/sha256";

/**
 * Daily Convex Storage → B2 sync.
 *
 * Scope is every blob in `_storage` for now. The orphan question is
 * separate: this task never deletes anything. Bytes are
 * content-addressed under `convex-storage-backup/sha256/<sha256>` (the
 * prefix the 2026-12-10 one-off audit already populated), so a blob
 * that has not changed is skipped with one HEAD request.
 *
 * The manifest records, per blob: sha256, original Convex storage id,
 * size, referenced-or-orphan status, and every referencing
 * document/field (the same mapping the audit produced). It is written
 * as `manifest.json` + `manifest.csv` for humans and as an immutable
 * dated copy under `manifests/<deployment>/<YYYY>/<MM>/<DD>/`.
 *
 * Restore is manual: see `scripts/restore-convex-storage.mjs` and
 * `docs/runbooks/convex-storage-backups.md`.
 */

const B2_REGION =
  process.env.WORKSPACE_STORAGE_BUCKET_REGION ||
  process.env.B2_REGION ||
  "us-east-005";
const B2_ENDPOINT =
  process.env.WORKSPACE_STORAGE_BUCKET_ENDPOINT ||
  `https://s3.${B2_REGION}.backblazeb2.com`;

function requireEnv(name: string, value: string | undefined): string {
  if (!value || value.trim().length === 0) {
    throw new Error(`${name} is not set; cannot run the Convex Storage backup`);
  }
  return value.trim();
}

function getBucket(): string {
  return requireEnv(
    "WORKSPACE_STORAGE_BUCKET_NAME",
    process.env.CONVEX_STORAGE_BACKUP_BUCKET ||
      process.env.WORKSPACE_STORAGE_BUCKET_NAME
  );
}

function getB2Client(): S3Client {
  return new S3Client({
    region: B2_REGION,
    endpoint: B2_ENDPOINT,
    credentials: getB2CredentialsForBucket(getBucket()),
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function downloadToFile(url: string, path: string): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok || !response.body) {
    throw new Error(`Blob download failed: HTTP ${response.status}`);
  }
  await pipeline(
    Readable.fromWeb(
      response.body as unknown as import("node:stream/web").ReadableStream
    ),
    createWriteStream(path)
  );
}

async function headObject(
  client: S3Client,
  bucket: string,
  key: string
): Promise<{ exists: boolean; size?: number }> {
  try {
    const response = await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key })
    );
    return { exists: true, size: response.ContentLength };
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } })
      .$metadata?.httpStatusCode;
    if (status === 404) return { exists: false };
    // Backblaze B2's S3 endpoint returns 403 (with no XML body, so the
    // SDK surfaces it as UnknownError) for HEAD on a missing key even
    // when the key has listFiles. Confirm absence with a narrow list
    // before treating the 403 as "not backed up yet"; a 403 on an
    // object that does exist is still a real error.
    if (status === 403) {
      try {
        const listed = await client.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 1 })
        );
        if (!(listed.Contents ?? []).some((object) => object.Key === key)) {
          return { exists: false };
        }
      } catch {
        // Fall through and surface the original HEAD error.
      }
    }
    throw error;
  }
}

async function readLatestManifest(
  client: S3Client,
  bucket: string,
  key: string
): Promise<Partial<ConvexStorageManifest> | null> {
  try {
    const response = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
      })
    );
    if (!response.Body) return null;
    const text = await response.Body.transformToString();
    return JSON.parse(text) as Partial<ConvexStorageManifest>;
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } })
      .$metadata?.httpStatusCode;
    if (status === 404) return null;
    logger.warn("Could not read the previous Convex Storage manifest", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Retryable task attempts should not each email a failure alert. Only the
 * final attempt is terminal for the run; a successful retry should produce
 * no failure email at all.
 */
export function shouldSendFailureAlert(
  attemptNumber: number,
  maxAttempts: number | undefined
): boolean {
  return attemptNumber >= (maxAttempts ?? 1);
}

async function sendAlert(
  subject: string,
  html: string,
  idempotencyKey?: string
): Promise<boolean> {
  const to =
    process.env.CONVEX_STORAGE_BACKUP_ALERT_EMAIL?.trim() ||
    process.env.CONVEX_BACKUP_ALERT_EMAIL?.trim();
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!to || !apiKey) return false;

  try {
    const resend = new Resend(apiKey);
    const result = await resend.emails.send(
      {
        from: resolveFrom("transactional") || "noreply@mentorships.example.com",
        to,
        subject,
        headers: { "X-Email-Kind": "transactional" },
        html,
      },
      idempotencyKey ? { idempotencyKey } : undefined
    );
    if (result.error) {
      logger.error("Convex Storage alert email was rejected", {
        error: result.error.message ?? String(result.error),
      });
      return false;
    }
    return true;
  } catch (error) {
    logger.error("Convex Storage alert email failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export interface FailureAlertContext {
  isFinalAttempt: boolean;
  sendDetailed: (input: {
    deployment: string;
    failedBlobs: ReadonlyArray<{ storageId: string; error: string }>;
    runId: string;
  }) => Promise<boolean>;
  sendGeneric: (input: {
    message: string;
    runId: string;
  }) => Promise<boolean>;
}

/**
 * Task-level failure alert state machine. Retry attempts are silent except
 * the final attempt; within the final attempt the detailed blob-failure
 * email and the generic outer-catch email share one idempotency key and at
 * most one successful send is made.
 */
export function createFailureAlertContext(args: {
  runId: string;
  attemptNumber: number;
  maxAttempts: number | undefined;
}): FailureAlertContext {
  const isFinalAttempt = shouldSendFailureAlert(
    args.attemptNumber,
    args.maxAttempts
  );
  const failureAlertKey = `convex-storage-backup-failure-${args.runId}`;
  let failureAlertSent = false;

  const sendOnce = async (subject: string, html: string): Promise<boolean> => {
    if (!isFinalAttempt || failureAlertSent) return false;
    failureAlertSent = await sendAlert(subject, html, failureAlertKey);
    return failureAlertSent;
  };

  return {
    isFinalAttempt,
    sendDetailed: ({ deployment, failedBlobs, runId }) =>
      sendOnce(
        "Convex Storage backup completed with failures",
        `<h2>${failedBlobs.length} blob(s) failed</h2>
         <p>Deployment: <code>${deployment}</code></p>
         <p>${failedBlobs
           .slice(0, 20)
           .map(
             (failure) =>
               `<code>${failure.storageId}</code>: ${failure.error.replace(
                 /[<>&]/g,
                 ""
               )}`
           )
           .join("<br/>")}</p>
         <p>Run: <code>${runId}</code></p>`
      ),
    sendGeneric: ({ message, runId }) =>
      sendOnce(
        "Convex Storage backup FAILED",
        `<h2>Convex Storage backup failed</h2>
         <p>Run: <code>${runId}</code></p>
         <p>${message.replace(/[<>&]/g, "")}</p>
         <p>Previous B2 copies are unchanged.</p>`
      ),
  };
}

function usageHtml(
  heading: string,
  usage: ConvexStorageUsage,
  deployment: string
): string {
  return `
    <h2>${heading}</h2>
    <p>Deployment: <code>${deployment}</code></p>
    <p>Total Convex Storage: <strong>${formatBytes(
      usage.totalBytes
    )}</strong> of ${formatBytes(usage.limitBytes)} (${usage.percentOfLimit.toFixed(
      1
    )}%)</p>
    <p>Referenced: ${formatBytes(
      usage.referencedBytes
    )} across ${usage.referencedBlobs} blobs<br/>
    Orphan (unreferenced): ${formatBytes(usage.orphanBytes)} across ${
      usage.orphanBlobs
    } blobs</p>
    <p>This alert is reported only when a threshold is crossed; it is not sent every day.</p>
  `;
}

export const convexStorageBackup = schedules.task({
  id: "convex-storage-backup",
  // Convex's own daily backup runs at 02:00 UTC. Give it time to finish,
  // then sync the file bytes that the database export does not cover.
  cron: "15 3 * * *",
  maxDuration: 3600,
  machine: "small-2x",
  retry: { maxAttempts: 2 },
  run: async (payload, { ctx }) => {
    const scheduledAt = new Date(payload.timestamp).toISOString();
    logger.info("Starting Convex Storage → B2 sync", { scheduledAt });

    // One logical failure notification per run: detailed inner alert for
    // blob failures, generic outer handler only if no alert was sent yet.
    const failureAlerts = createFailureAlertContext({
      runId: ctx.run.id,
      attemptNumber: ctx.attempt.number,
      maxAttempts: ctx.run.maxAttempts,
    });

    let workDir: string | undefined;
    try {
      const bucket = getBucket();
      const bucketRegion = B2_REGION;
      const client = getB2Client();
      const deployment = deploymentNameFromConvexUrl(getConvexCloudUrl());
      const inventory = await fetchConvexStorageInventory();

      logger.info("Read Convex Storage inventory", {
        deployment,
        blobs: inventory.blobs.length,
        generatedAt: new Date(inventory.generatedAt).toISOString(),
      });

      const previous = await readLatestManifest(
        client,
        bucket,
        storageLatestManifestKey(deployment)
      );
      const previousByStorageId = new Map(
        (previous?.blobs ?? []).map((blob) => [blob.storageId, blob])
      );
      const previousAlertLevel =
        previous?.usage?.alertLevel === 50 ||
        previous?.usage?.alertLevel === 80
          ? previous.usage.alertLevel
          : 0;

      workDir = await mkdtemp(join(tmpdir(), "convex-storage-backup-"));
      const manifestBlobs: ConvexStorageManifestBlob[] = [];
      const failedBlobs: Array<{ storageId: string; error: string }> = [];
      let uploaded = 0;
      let skipped = 0;

      for (const blob of inventory.blobs) {
        try {
          const entry = await backUpBlob({
            blob,
            client,
            bucket,
            workDir,
            deployment,
            previous: previousByStorageId.get(blob.storageId),
          });
          manifestBlobs.push(entry);
          if (entry.alreadyBackedUp) skipped += 1;
          else uploaded += 1;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          failedBlobs.push({ storageId: blob.storageId, error: message });
          logger.error("Convex Storage blob backup failed", {
            storageId: blob.storageId,
            sha256: blob.sha256,
            error: message,
          });
        }
      }

      const usage = computeConvexStorageUsage(
        inventory.blobs,
        CONVEX_STORAGE_PLAN_LIMIT_BYTES
      );
      const now = Date.now();
      const keys = buildStorageManifestKeys(deployment, now);
      const manifest: ConvexStorageManifest = {
        version: 1,
        deployment,
        convexUrl: getConvexCloudUrl(),
        createdAt: new Date(now).toISOString(),
        scheduledAt,
        scope: "all",
        usage,
        blobs: manifestBlobs,
        failedBlobs,
      };
      const json = JSON.stringify(manifest, null, 2);
      const csv = toStorageManifestCsv(manifest);

      await Promise.all([
        putJson(client, bucket, keys.jsonKey, json),
        putJson(client, bucket, keys.csvKey, csv, "text/csv"),
        putJson(
          client,
          bucket,
          storageLatestManifestKey(deployment),
          json
        ),
        putJson(
          client,
          bucket,
          storageLatestManifestCsvKey(deployment),
          csv,
          "text/csv"
        ),
        // Root copy for humans who open the bucket without knowing the
        // deployment name. State is read from the per-deployment key.
        putJson(client, bucket, CONVEX_STORAGE_LATEST_MANIFEST_KEY, json),
      ]);

      const alertLevel = selectNewUsageAlertLevel(
        previousAlertLevel,
        usage.alertLevel
      );
      if (alertLevel !== null) {
        await sendAlert(
          `Convex Storage crossed ${alertLevel}% of the plan cap`,
          usageHtml(
            `Convex Storage is at ${alertLevel}% of the 100 GB cap`,
            usage,
            deployment
          )
        );
      }

      logger.info("Convex Storage → B2 sync complete", {
        deployment,
        bucket,
        bucketRegion,
        blobs: manifestBlobs.length,
        uploaded,
        skipped,
        failed: failedBlobs.length,
        totalBytes: usage.totalBytes,
        percentOfLimit: usage.percentOfLimit,
        alertLevel: usage.alertLevel,
        manifestKey: keys.jsonKey,
      });

      if (failedBlobs.length > 0) {
        await failureAlerts.sendDetailed({
          deployment,
          failedBlobs,
          runId: ctx.run.id,
        });
        throw new Error(
          `${failedBlobs.length} Convex Storage blob(s) failed; manifest written to ${keys.jsonKey}`
        );
      }

      return {
        deployment,
        bucket,
        manifestKey: keys.jsonKey,
        manifestCsvKey: keys.csvKey,
        blobs: manifestBlobs.length,
        uploaded,
        skipped,
        failed: failedBlobs.length,
        totalBytes: usage.totalBytes,
        percentOfLimit: usage.percentOfLimit,
        alertLevel: usage.alertLevel,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Convex Storage backup failed", { error: message });
      await failureAlerts.sendGeneric({
        message,
        runId: ctx.run.id,
      });
      throw error;
    } finally {
      if (workDir) {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  },
});

export async function backUpBlob(args: {
  blob: ConvexStorageInventoryBlob;
  client: S3Client;
  bucket: string;
  workDir: string;
  deployment: string;
  previous: ConvexStorageManifestBlob | undefined;
}): Promise<ConvexStorageManifestBlob> {
  const { blob, client, bucket, workDir, deployment, previous } = args;
  const metadataSha256 = normalizeSha256(blob.sha256);
  const status = storageBlobStatus(blob);
  const nowIso = new Date().toISOString();

  // When Convex gives us a hash, reuse its content-addressed object without
  // downloading the blob again.
  let head = metadataSha256
    ? await headObject(client, bucket, storageBlobKey(metadataSha256))
    : null;

  if (metadataSha256 && head?.exists && head.size === blob.size) {
    return {
      ...blob,
      sha256: metadataSha256,
      status,
      b2Key: storageBlobKey(metadataSha256),
      alreadyBackedUp: true,
      backedUpAt: previous?.backedUpAt ?? nowIso,
    };
  }

  if (!blob.url) {
    throw new Error("Convex returned no download URL for this blob");
  }

  // Legacy `_storage` rows have no sha256, so it has to come from the bytes.
  // Use the stable storage id for the temp filename; the key is only known
  // after the download in this path.
  const path = join(workDir, `${blob.storageId}.blob`);
  try {
    await downloadToFile(blob.url, path);
    const actual = await sha256File(path);
    if (metadataSha256 && actual !== metadataSha256) {
      throw new Error(
        `sha256 mismatch: Convex metadata ${metadataSha256}, downloaded bytes ${actual}`
      );
    }

    const sha256 = metadataSha256 ?? actual;
    const key = storageBlobKey(sha256);
    const info = await stat(path);
    if (info.size !== blob.size) {
      throw new Error(
        `size mismatch: Convex metadata ${blob.size}, downloaded ${info.size}`
      );
    }

    if (!head) {
      head = await headObject(client, bucket, key);
    }
    if (head.exists && head.size === info.size) {
      return {
        ...blob,
        sha256,
        status,
        b2Key: key,
        alreadyBackedUp: true,
        backedUpAt: previous?.backedUpAt ?? nowIso,
      };
    }

    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: createReadStream(path),
        ContentLength: info.size,
        ContentType: blob.contentType || "application/octet-stream",
        Metadata: {
          sha256,
          storageId: blob.storageId,
          deployment,
        },
      })
    );

    return {
      ...blob,
      sha256,
      status,
      b2Key: key,
      alreadyBackedUp: false,
      backedUpAt: nowIso,
    };
  } finally {
    // Bound disk usage: legacy blobs are downloaded one at a time.
    await rm(path, { force: true }).catch(() => {});
  }

}

async function putJson(
  client: S3Client,
  bucket: string,
  key: string,
  body: string,
  contentType = "application/json"
): Promise<void> {
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    })
  );
}
