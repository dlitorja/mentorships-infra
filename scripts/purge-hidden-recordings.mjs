#!/usr/bin/env node
/**
 * Permanently delete hidden (deleted) recording versions from B2.
 *
 * Dry-run by default: lists every recording name whose latest version is a
 * hide marker and prints the number of versions and bytes that would be
 * deleted. Pass --apply to delete each exact version (uploads + hide markers).
 *
 * Credentials: RECORDINGS_B2_KEY_ID / RECORDINGS_B2_APPLICATION_KEY preferred
 * (recordings-scoped key); falls back to B2_KEY_ID / B2_APPLICATION_KEY when
 * neither scoped var is set.
 * Required env: RECORDINGS_BUCKET_NAME.
 * Optional: B2_REGION, B2_ENDPOINT, --before <ISO date> to scope by latest
 * hide timestamp.
 */
import {
  DeleteObjectsCommand,
  ListObjectVersionsCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const bucket = process.env.RECORDINGS_BUCKET_NAME;
const apply = process.argv.includes("--apply");
const beforeIndex = process.argv.indexOf("--before");
const before =
  beforeIndex >= 0 ? new Date(process.argv[beforeIndex + 1]) : null;

if (!bucket) {
  console.error("RECORDINGS_BUCKET_NAME is required");
  process.exit(1);
}
if (before && Number.isNaN(before.getTime())) {
  console.error("--before must be an ISO timestamp");
  process.exit(1);
}

const region =
  process.env.WORKSPACE_STORAGE_BUCKET_REGION ||
  process.env.B2_REGION ||
  "us-east-005";
const endpoint =
  process.env.WORKSPACE_STORAGE_BUCKET_ENDPOINT ||
  process.env.B2_ENDPOINT ||
  `https://s3.${region}.backblazeb2.com`;

const scopedKeyId = process.env.RECORDINGS_B2_KEY_ID?.trim();
const scopedAppKey = process.env.RECORDINGS_B2_APPLICATION_KEY?.trim();
if ((scopedKeyId || scopedAppKey) && !(scopedKeyId && scopedAppKey)) {
  console.error(
    "Incomplete B2 scoped credentials for recordings: set both RECORDINGS_B2_KEY_ID and RECORDINGS_B2_APPLICATION_KEY, or unset both to fall back to B2_KEY_ID / B2_APPLICATION_KEY"
  );
  process.exit(1);
}
const accessKeyId = scopedKeyId || process.env.B2_KEY_ID;
const secretAccessKey = scopedAppKey || process.env.B2_APPLICATION_KEY;
if (!accessKeyId || !secretAccessKey) {
  console.error(
    "Missing B2 credentials: set RECORDINGS_B2_KEY_ID / RECORDINGS_B2_APPLICATION_KEY (preferred) or B2_KEY_ID / B2_APPLICATION_KEY"
  );
  process.exit(1);
}

const client = new S3Client({
  region,
  endpoint,
  credentials: { accessKeyId, secretAccessKey },
  forcePathStyle: true,
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});

async function listAllVersions() {
  const versions = [];
  let keyMarker;
  let versionIdMarker;
  do {
    const page = await client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: "recordings/",
        KeyMarker: keyMarker,
        VersionIdMarker: versionIdMarker,
      }),
    );
    versions.push(...(page.Versions ?? []), ...(page.DeleteMarkers ?? []));
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
  } while (keyMarker || versionIdMarker);
  return versions;
}

function groupByName(versions) {
  const groups = new Map();
  for (const version of versions) {
    if (!version.Key) continue;
    if (!groups.has(version.Key)) groups.set(version.Key, []);
    groups.get(version.Key).push(version);
  }
  return groups;
}

function hiddenNames(groups) {
  const hidden = [];
  for (const [key, versions] of groups) {
    const sorted = [...versions].sort(
      (a, b) =>
        (a.LastModified?.getTime() ?? 0) - (b.LastModified?.getTime() ?? 0),
    );
    // Prefer B2's explicit current-version flag. If timestamps tie, the
    // sorted order must never let a marker beat an upload: a false positive
    // here would make a visible recording look hidden.
    const latest = versions.find((v) => v.IsLatest) ?? sorted[sorted.length - 1];
    // Delete markers have no Size; upload versions do.
    if (latest?.Size !== undefined) continue;
    if (before && (latest.LastModified ?? new Date(0)) >= before) continue;
    const uploads = versions.filter((v) => v.Size !== undefined && v.Size > 0);
    hidden.push({
      key,
      versions,
      bytes: uploads.reduce((sum, v) => sum + (v.Size ?? 0), 0),
      latestHideAt: latest.LastModified,
    });
  }
  return hidden;
}

try {
  const groups = groupByName(await listAllVersions());
  const hidden = hiddenNames(groups);
  const totalVersions = hidden.reduce((sum, h) => sum + h.versions.length, 0);
  const totalBytes = hidden.reduce((sum, h) => sum + h.bytes, 0);

  console.log(
    `${apply ? "APPLY" : "DRY RUN"}: ${hidden.length} hidden recording names, ${totalVersions} versions, ${totalBytes} bytes`,
  );
  if (!apply) {
    console.log("No versions deleted. Re-run with --apply to purge them.");
    process.exit(0);
  }

  async function deleteVersions(key, versions) {
    let count = 0;
    for (let i = 0; i < versions.length; i += 1000) {
      const result = await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: {
            Objects: versions.slice(i, i + 1000).map((v) => ({
              Key: key,
              VersionId: v.VersionId,
            })),
            Quiet: true,
          },
        }),
      );
      if (result.Errors?.length) {
        throw new Error(
          `delete failed for ${key}: ${result.Errors[0]?.Code ?? "unknown"}`,
        );
      }
      count += Math.min(1000, versions.length - i);
    }
    return count;
  }

  let deleted = 0;
  for (const entry of hidden) {
    const uploads = entry.versions.filter(
      (v) => v.VersionId && v.Size !== undefined,
    );
    const markers = entry.versions.filter(
      (v) => v.VersionId && v.Size === undefined,
    );

    // Uploads first. If that fails, the marker stays, so the recording
    // remains hidden instead of being accidentally restored.
    deleted += await deleteVersions(entry.key, uploads);
    deleted += await deleteVersions(entry.key, markers);
  }
  console.log(
    `Deleted ${deleted} versions across ${hidden.length} hidden names.`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
