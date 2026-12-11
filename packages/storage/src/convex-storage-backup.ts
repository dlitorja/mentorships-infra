/**
 * Convex Storage → B2 backup layout, manifest, usage, and orphan
 * selection helpers.
 *
 * File bytes are content-addressed under
 * `convex-storage-backup/sha256/<sha256>` so two Convex storage ids
 * with identical bytes share one B2 object. The manifest is the
 * mapping from the live Convex storage id to that object, plus the
 * documents/fields that referenced the blob when the snapshot ran.
 *
 * The manifest is rewritten atomically each run:
 *   convex-storage-backup/manifest.json          (latest, mutable)
 *   convex-storage-backup/manifest.csv           (latest, mutable)
 *   convex-storage-backup/manifests/<deployment>/<YYYY>/<MM>/<DD>/<timestamp>.json
 *   convex-storage-backup/manifests/<deployment>/<YYYY>/<MM>/<DD>/<timestamp>.csv
 *
 * The dated copy is immutable so a bad run cannot erase the previous
 * day's reference map. The one-off 2026-12-10 audit already wrote the
 * bytes under the same `sha256/` prefix; this module deliberately keeps
 * that prefix so the scheduled job reuses those objects.
 */

export const CONVEX_STORAGE_BACKUP_PREFIX = "convex-storage-backup";
export const CONVEX_STORAGE_BLOB_PREFIX = `${CONVEX_STORAGE_BACKUP_PREFIX}/sha256`;
export const CONVEX_STORAGE_MANIFEST_PREFIX = `${CONVEX_STORAGE_BACKUP_PREFIX}/manifests`;
export const CONVEX_STORAGE_LATEST_MANIFEST_KEY = `${CONVEX_STORAGE_BACKUP_PREFIX}/manifest.json`;
export const CONVEX_STORAGE_LATEST_MANIFEST_CSV_KEY = `${CONVEX_STORAGE_BACKUP_PREFIX}/manifest.csv`;
export const CONVEX_STORAGE_ORPHAN_REPORT_PREFIX = `${CONVEX_STORAGE_BACKUP_PREFIX}/orphan-reports`;

/** Convex Pro plan file-storage cap. Keep in one place so alerts and docs agree. */
export const CONVEX_STORAGE_PLAN_LIMIT_BYTES = 100 * 1024 * 1024 * 1024;
export const CONVEX_STORAGE_ALERT_THRESHOLDS = [50, 80] as const;

/**
 * Default age before an unreferenced blob becomes an orphan-report
 * candidate. The sweep only reports; deletion is a separate, approved
 * action. Dee's answer to the open question overrides this.
 */
export const DEFAULT_ORPHAN_MIN_AGE_DAYS = 30;

const SHA256_RE = /^[0-9a-f]{64}$/;

export function isSha256(value: string): boolean {
  return SHA256_RE.test(value);
}

export function storageBlobKey(sha256: string): string {
  const normalized = sha256.trim().toLowerCase();
  if (!isSha256(normalized)) {
    throw new Error(`Refusing to build a Convex storage backup key from a non-sha256 value`);
  }
  return `${CONVEX_STORAGE_BLOB_PREFIX}/${normalized}`;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** `20261211T031500000Z` — sortable and safe in an object key. */
export function formatStorageBackupTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}` +
    `${pad(date.getUTCMilliseconds(), 3)}Z`
  );
}

export interface StorageManifestKeys {
  jsonKey: string;
  csvKey: string;
}

/**
 * Latest manifest for one deployment. The root `manifest.json` is kept
 * as a human convenience, but the job's alert/`backedUpAt` state reads
 * this per-deployment key so a staging run cannot overwrite production's
 * state in a shared bucket.
 */
export function storageLatestManifestKey(deployment: string): string {
  return `${CONVEX_STORAGE_MANIFEST_PREFIX}/${deployment}/latest.json`;
}

export function storageLatestManifestCsvKey(deployment: string): string {
  return `${CONVEX_STORAGE_MANIFEST_PREFIX}/${deployment}/latest.csv`;
}

export function buildStorageManifestKeys(
  deployment: string,
  timestamp: number
): StorageManifestKeys {
  const date = new Date(timestamp);
  const base =
    `${CONVEX_STORAGE_MANIFEST_PREFIX}/${deployment}` +
    `/${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/` +
    `${pad(date.getUTCDate())}/${formatStorageBackupTimestamp(timestamp)}`;
  return {
    jsonKey: `${base}.json`,
    csvKey: `${base}.csv`,
  };
}

export function buildOrphanReportKeys(
  deployment: string,
  timestamp: number
): StorageManifestKeys {
  const date = new Date(timestamp);
  const base =
    `${CONVEX_STORAGE_ORPHAN_REPORT_PREFIX}/${deployment}` +
    `/${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/` +
    `${pad(date.getUTCDate())}/${formatStorageBackupTimestamp(timestamp)}`;
  return {
    jsonKey: `${base}.json`,
    csvKey: `${base}.csv`,
  };
}

/**
 * Where a blob was referenced when the snapshot ran. `arrayIndex` is
 * present when the storage id lives inside an array field, so the
 * restore remap can patch the right slot instead of rewriting the
 * whole array blindly.
 */
export interface ConvexStorageReference {
  table: string;
  documentId: string;
  field: string;
  /** How the id appears: a direct id field, an array slot, or a stored URL. */
  kind: "id" | "array" | "url";
  arrayIndex?: number;
}

export interface ConvexStorageBlob {
  storageId: string;
  sha256: string;
  size: number;
  contentType?: string;
  /** Convex `_storage._creationTime`, epoch milliseconds. */
  createdAt: number;
  references: ConvexStorageReference[];
}

export interface ConvexStorageManifestBlob extends ConvexStorageBlob {
  status: "referenced" | "orphan";
  b2Key: string;
  /** True when the object already existed and the run reused it. */
  alreadyBackedUp: boolean;
  backedUpAt: string;
}

export interface ConvexStorageUsage {
  totalBlobs: number;
  totalBytes: number;
  referencedBlobs: number;
  referencedBytes: number;
  orphanBlobs: number;
  orphanBytes: number;
  limitBytes: number;
  percentOfLimit: number;
  /** Highest threshold reached: 0, 50, or 80. */
  alertLevel: 0 | 50 | 80;
}

export interface ConvexStorageManifest {
  version: 1;
  deployment: string;
  convexUrl?: string;
  createdAt: string;
  scheduledAt: string;
  /** The scheduled job always covers every blob until deletion is approved. */
  scope: "all";
  usage: ConvexStorageUsage;
  blobs: ConvexStorageManifestBlob[];
  failedBlobs: Array<{ storageId: string; error: string }>;
}

/**
 * Tables that point at a storage id as bookkeeping, not as live content.
 * A blob used only by the upload ledger is still an orphan for the
 * purpose of the deletion-candidate report; the ledger is retained so
 * the retention crons can find the blob, not because a page renders it.
 */
export const STORAGE_LEDGER_TABLES = new Set([
  "fileUploads",
  "studentOnboardingUploadRecords",
]);

export function hasLiveStorageReference(
  references: ReadonlyArray<Pick<ConvexStorageReference, "table">>
): boolean {
  return references.some((reference) => !STORAGE_LEDGER_TABLES.has(reference.table));
}

export function storageBlobStatus(
  blob: Pick<ConvexStorageBlob, "references">
): "referenced" | "orphan" {
  return hasLiveStorageReference(blob.references) ? "referenced" : "orphan";
}

export function computeConvexStorageUsage(
  blobs: ReadonlyArray<Pick<ConvexStorageBlob, "size" | "references">>,
  limitBytes = CONVEX_STORAGE_PLAN_LIMIT_BYTES
): ConvexStorageUsage {
  let totalBytes = 0;
  let referencedBytes = 0;
  let orphanBytes = 0;
  let referencedBlobs = 0;
  let orphanBlobs = 0;

  for (const blob of blobs) {
    totalBytes += blob.size;
    if (hasLiveStorageReference(blob.references)) {
      referencedBlobs += 1;
      referencedBytes += blob.size;
    } else {
      orphanBlobs += 1;
      orphanBytes += blob.size;
    }
  }

  const percentOfLimit =
    limitBytes > 0 ? (totalBytes / limitBytes) * 100 : 0;
  const alertLevel: 0 | 50 | 80 =
    percentOfLimit >= CONVEX_STORAGE_ALERT_THRESHOLDS[1]
      ? 80
      : percentOfLimit >= CONVEX_STORAGE_ALERT_THRESHOLDS[0]
        ? 50
        : 0;

  return {
    totalBlobs: blobs.length,
    totalBytes,
    referencedBlobs,
    referencedBytes,
    orphanBlobs,
    orphanBytes,
    limitBytes,
    percentOfLimit,
    alertLevel,
  };
}

/**
 * Returns the threshold to alert on when usage has crossed it since the
 * previous run. A drop below a threshold never alerts; the caller still
 * stores the current level so the next crossing can alert again.
 */
export function selectNewUsageAlertLevel(
  previousLevel: 0 | 50 | 80 | undefined,
  currentLevel: 0 | 50 | 80
): 50 | 80 | null {
  const previous = previousLevel ?? 0;
  if (currentLevel >= 80 && previous < 80) return 80;
  if (currentLevel >= 50 && previous < 50) return 50;
  return null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

function csvCell(value: string | number | undefined): string {
  if (value === undefined) return "";
  const text = String(value);
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function referenceLabel(reference: ConvexStorageReference): string {
  const slot =
    reference.arrayIndex === undefined ? "" : `[${reference.arrayIndex}]`;
  return `${reference.table}:${reference.documentId}:${reference.field}${slot}(${reference.kind})`;
}

export function toStorageManifestCsv(
  manifest: ConvexStorageManifest
): string {
  const header = [
    "storageId",
    "sha256",
    "sizeBytes",
    "status",
    "contentType",
    "createdAt",
    "b2Key",
    "alreadyBackedUp",
    "backedUpAt",
    "referenceCount",
    "references",
  ];
  const lines = [header.join(",")];
  for (const blob of manifest.blobs) {
    lines.push(
      [
        csvCell(blob.storageId),
        csvCell(blob.sha256),
        csvCell(blob.size),
        csvCell(blob.status),
        csvCell(blob.contentType),
        csvCell(new Date(blob.createdAt).toISOString()),
        csvCell(blob.b2Key),
        csvCell(blob.alreadyBackedUp ? "true" : "false"),
        csvCell(blob.backedUpAt),
        csvCell(blob.references.length),
        csvCell(blob.references.map(referenceLabel).join("; ")),
      ].join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

export function isOrphanCandidate(
  blob: Pick<ConvexStorageBlob, "references" | "createdAt">,
  now: number,
  minAgeDays = DEFAULT_ORPHAN_MIN_AGE_DAYS
): boolean {
  if (hasLiveStorageReference(blob.references)) return false;
  const ageMs = now - blob.createdAt;
  return ageMs >= minAgeDays * 24 * 60 * 60 * 1000;
}

export function selectOrphanCandidates<T extends Pick<ConvexStorageBlob, "references" | "createdAt">>(
  blobs: readonly T[],
  now: number,
  minAgeDays = DEFAULT_ORPHAN_MIN_AGE_DAYS
): T[] {
  return blobs.filter((blob) => isOrphanCandidate(blob, now, minAgeDays));
}

/**
 * Replaces a Convex storage id inside a stored `/api/storage/<id>`
 * URL. Chat messages and note bodies embed the URL directly, so a
 * restore that only patched `storageId` fields would leave those
 * images pointing at the deleted blob.
 */
export function replaceStorageIdInUrlText(
  text: string,
  oldStorageId: string,
  newStorageId: string
): string {
  if (!text || !oldStorageId || !newStorageId) return text;
  return text
    .split(`/api/storage/${oldStorageId}`)
    .join(`/api/storage/${newStorageId}`);
}
