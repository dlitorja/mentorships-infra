import { logger, schedules } from "@trigger.dev/sdk";
import {
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Resend } from "resend";
import {
  DEFAULT_ORPHAN_MIN_AGE_DAYS,
  getB2CredentialsForBucket,
  buildOrphanReportKeys,
  formatBytes,
  selectOrphanCandidates,
  storageBlobKey,
  type ConvexStorageBlob,
} from "@mentorships/storage";
import { resolveFrom } from "../../packages/emails/src/envelope";
import {
  deploymentNameFromConvexUrl,
  fetchConvexStorageInventory,
  getConvexCloudUrl,
} from "./lib/convexStorageInventory";

/**
 * Weekly orphan report. **Report only — this task deletes nothing.**
 *
 * It lists blobs with no live document reference that are older than
 * the configured grace window, verifies the content-addressed B2 copy
 * exists, and writes a reviewable JSON + CSV report under
 * `convex-storage-backup/orphan-reports/`. Dee reviews the report and
 * approves deletion batch by batch; the approved batch is a separate
 * manual operation.
 *
 * The grace window defaults to 30 days. Override with
 * `CONVEX_STORAGE_ORPHAN_MIN_AGE_DAYS` (Dee's open question).
 */

const B2_REGION =
  process.env.WORKSPACE_STORAGE_BUCKET_REGION ||
  process.env.B2_REGION ||
  "us-east-005";
const B2_ENDPOINT =
  process.env.WORKSPACE_STORAGE_BUCKET_ENDPOINT ||
  `https://s3.${B2_REGION}.backblazeb2.com`;

interface OrphanCandidate {
  storageId: string;
  sha256: string;
  size: number;
  contentType?: string;
  createdAt: number;
  ageDays: number;
  b2Key: string;
  backedUp: boolean;
}

interface OrphanReport {
  version: 1;
  deployment: string;
  createdAt: string;
  minAgeDays: number;
  totalBlobs: number;
  totalCandidates: number;
  candidateBytes: number;
  backedUpCandidates: number;
  missingBackup: number;
  candidates: OrphanCandidate[];
}

function requireEnv(name: string, value: string | undefined): string {
  if (!value || value.trim().length === 0) {
    throw new Error(`${name} is not set; cannot run the orphan report`);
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

function minAgeDays(): number {
  const raw = Number(process.env.CONVEX_STORAGE_ORPHAN_MIN_AGE_DAYS);
  return Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : DEFAULT_ORPHAN_MIN_AGE_DAYS;
}

async function objectExists(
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
    // Backblaze B2's S3 endpoint returns 403 for HEAD on a missing key
    // even when the key has listFiles; verify absence with a narrow list
    // before treating it as not backed up.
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

function csvCell(value: string | number | boolean | undefined): string {
  if (value === undefined) return "";
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(report: OrphanReport): string {
  const header = [
    "storageId",
    "sha256",
    "sizeBytes",
    "contentType",
    "createdAt",
    "ageDays",
    "b2Key",
    "backedUp",
  ];
  const lines = [header.join(",")];
  for (const candidate of report.candidates) {
    lines.push(
      [
        csvCell(candidate.storageId),
        csvCell(candidate.sha256),
        csvCell(candidate.size),
        csvCell(candidate.contentType),
        csvCell(new Date(candidate.createdAt).toISOString()),
        csvCell(candidate.ageDays),
        csvCell(candidate.b2Key),
        csvCell(candidate.backedUp),
      ].join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

async function sendReportEmail(report: OrphanReport): Promise<void> {
  const to =
    process.env.CONVEX_STORAGE_BACKUP_ALERT_EMAIL?.trim() ||
    process.env.CONVEX_BACKUP_ALERT_EMAIL?.trim();
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!to || !apiKey) return;

  try {
    const resend = new Resend(apiKey);
    const result = await resend.emails.send({
      from: resolveFrom("transactional") || "noreply@mentorships.example.com",
      to,
      subject: `Convex Storage orphan report: ${report.totalCandidates} candidate(s)`,
      headers: { "X-Email-Kind": "transactional" },
      html: `
        <h2>Weekly Convex Storage orphan report</h2>
        <p>Deployment: <code>${report.deployment}</code></p>
        <p>Unreferenced blobs older than ${report.minAgeDays} days:
          <strong>${report.totalCandidates}</strong>
          (${formatBytes(report.candidateBytes)})</p>
        <p>Backed up to B2: ${report.backedUpCandidates} / ${
          report.totalCandidates
        }${report.missingBackup > 0 ? ` — <strong>${report.missingBackup} missing</strong>` : ""}</p>
        <p>This is a report only. No blobs were deleted. Deletion needs Dee's approval per batch.</p>
      `,
    });
    if (result.error) {
      logger.error("Orphan report email was rejected", {
        error: result.error.message ?? String(result.error),
      });
    }
  } catch (error) {
    logger.error("Orphan report email failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export const convexStorageOrphanReport = schedules.task({
  id: "convex-storage-orphan-report",
  // Weekly, Monday 05:00 UTC. The daily sync at 03:15 has already
  // refreshed the B2 copies by the time this runs.
  cron: "0 5 * * 1",
  maxDuration: 1800,
  machine: "small-2x",
  retry: { maxAttempts: 2 },
  run: async (payload) => {
    const now = Date.now();
    const ageDays = minAgeDays();
    const deployment = deploymentNameFromConvexUrl(getConvexCloudUrl());
    const bucket = getBucket();
    const client = getB2Client();

    const inventory = await fetchConvexStorageInventory();
    const candidates = selectOrphanCandidates(
      inventory.blobs as Array<
        ConvexStorageBlob & { size: number; contentType?: string }
      >,
      now,
      ageDays
    );

    const reportCandidates: OrphanCandidate[] = [];
    for (const blob of candidates) {
      let key: string;
      try {
        key = storageBlobKey(blob.sha256);
      } catch (error) {
        logger.error("Orphan candidate has an invalid sha256", {
          storageId: blob.storageId,
          sha256: blob.sha256,
        });
        continue;
      }
      const head = await objectExists(client, bucket, key);
      const backedUp = head.exists && head.size === blob.size;
      reportCandidates.push({
        storageId: blob.storageId,
        sha256: blob.sha256,
        size: blob.size,
        contentType: blob.contentType,
        createdAt: blob.createdAt,
        ageDays: Math.floor((now - blob.createdAt) / (24 * 60 * 60 * 1000)),
        b2Key: key,
        backedUp,
      });
    }

    const report: OrphanReport = {
      version: 1,
      deployment,
      createdAt: new Date(now).toISOString(),
      minAgeDays: ageDays,
      totalBlobs: inventory.blobs.length,
      totalCandidates: reportCandidates.length,
      candidateBytes: reportCandidates.reduce(
        (sum, candidate) => sum + candidate.size,
        0
      ),
      backedUpCandidates: reportCandidates.filter((c) => c.backedUp).length,
      missingBackup: reportCandidates.filter((c) => !c.backedUp).length,
      candidates: reportCandidates,
    };

    const keys = buildOrphanReportKeys(deployment, now);
    const json = JSON.stringify(report, null, 2);
    const csv = toCsv(report);
    await Promise.all([
      client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: keys.jsonKey,
          Body: json,
          ContentType: "application/json",
        })
      ),
      client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: keys.csvKey,
          Body: csv,
          ContentType: "text/csv",
        })
      ),
      client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `convex-storage-backup/orphan-reports/${deployment}/latest.json`,
          Body: json,
          ContentType: "application/json",
        })
      ),
    ]);

    await sendReportEmail(report);

    logger.info("Convex Storage orphan report written", {
      deployment,
      scheduledAt: new Date(payload.timestamp).toISOString(),
      reportKey: keys.jsonKey,
      totalBlobs: report.totalBlobs,
      candidates: report.totalCandidates,
      candidateBytes: report.candidateBytes,
      missingBackup: report.missingBackup,
      generatedAt: new Date(now).toISOString(),
    });

    return {
      deployment,
      reportKey: keys.jsonKey,
      reportCsvKey: keys.csvKey,
      minAgeDays: ageDays,
      totalBlobs: report.totalBlobs,
      candidates: report.totalCandidates,
      candidateBytes: report.candidateBytes,
      backedUpCandidates: report.backedUpCandidates,
      missingBackup: report.missingBackup,
      deleted: 0,
    };
  },
});
