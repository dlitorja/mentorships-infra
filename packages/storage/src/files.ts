import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
} from "@aws-sdk/client-s3";
import { z } from "zod";
import { getB2Client, B2_BUCKET_NAME } from "./client";

const fileMetadataSchema = z.object({
  key: z.string(),
  size: z.number().optional(),
  contentType: z.string().optional(),
  lastModified: z.date().optional(),
  etag: z.string().optional(),
});

export type FileMetadata = z.infer<typeof fileMetadataSchema>;

export async function deleteFile(
  key: string,
  bucket: string = B2_BUCKET_NAME
): Promise<void> {
  const client = getB2Client(bucket);

  await client.send(
    new DeleteObjectCommand({
      Bucket: bucket,
      Key: key,
    })
  );
}

/**
 * Deletes every version of an exact key, including hide markers.
 *
 * B2 buckets are versioned; `DeleteObject` without a `VersionId` only adds
 * a hide marker and keeps the bytes billable. Callers that mean "permanently
 * delete" (retention purges, recording deletion) must use this instead.
 */
export async function deleteFileVersions(
  key: string,
  bucket: string = B2_BUCKET_NAME
): Promise<{ deletedVersions: number }> {
  // Select credentials from the bucket. Callers that purge recordings
  // pass RECORDINGS_BUCKET_NAME, so this must resolve RECORDINGS_B2_*
  // rather than the broad pair (Greptile P1 on #1253/#1254): without
  // the bucket, deletion kept requiring the broad key while uploads
  // and playback already worked with the scoped key.
  const client = getB2Client(bucket);
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  const versions: Array<{ Key: string; VersionId: string; isUpload: boolean }> = [];

  do {
    const page = await client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: key,
        KeyMarker: keyMarker,
        VersionIdMarker: versionIdMarker,
      })
    );

    for (const version of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) {
      if (version.Key === key && version.VersionId) {
        versions.push({
          Key: version.Key as string,
          VersionId: version.VersionId,
          isUpload: "Size" in version,
        });
      }
    }

    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
  } while (keyMarker || versionIdMarker);

  const uploads = versions.filter((version) => version.isUpload);
  const markers = versions.filter((version) => !version.isUpload);

  let deletedVersions = 0;
  const deleteBatch = async (batch: Array<{ Key: string; VersionId: string }>) => {
    const result = await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: {
          Objects: batch.map(({ Key, VersionId }) => ({ Key, VersionId })),
          Quiet: true,
        },
      })
    );
    if (result.Errors && result.Errors.length > 0) {
      throw new Error(
        `Failed to delete ${result.Errors.length} version(s) of ${key}: ${result.Errors[0]?.Code ?? "unknown"}`
      );
    }
    deletedVersions += batch.length;
  };

  // Uploads first. If that fails, the hide marker remains, so the object
  // stays hidden instead of being resurrected.
  for (let i = 0; i < uploads.length; i += 1000) {
    await deleteBatch(uploads.slice(i, i + 1000));
  }
  for (let i = 0; i < markers.length; i += 1000) {
    await deleteBatch(markers.slice(i, i + 1000));
  }

  return { deletedVersions };
}

export async function headFile(
  key: string,
  bucket: string = B2_BUCKET_NAME
): Promise<FileMetadata | null> {
  const client = getB2Client(bucket);

  try {
    const response = await client.send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: key,
      })
    );

    const rawMetadata = {
      key,
      size: response.ContentLength,
      contentType: response.ContentType,
      lastModified: response.LastModified,
      etag: response.ETag,
    };

    return fileMetadataSchema.parse(rawMetadata);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return null;
    }
    const err = error as { name?: string };
    if (err.name === "NotFound" || err.name === "NoSuchKey") {
      return null;
    }
    throw error;
  }
}

export async function fileExists(key: string): Promise<boolean> {
  const metadata = await headFile(key);
  return metadata !== null;
}

export function extractFilenameFromKey(key: string): string {
  const parts = key.split("/");
  return parts[parts.length - 1] ?? "";
}

export function extractDateFromKey(key: string): string | null {
  const parts = key.split("/");
  if (parts[0] === "archive" && parts.length > 1) {
    return parts[1] ?? null;
  }
  return parts[0] ?? null;
}