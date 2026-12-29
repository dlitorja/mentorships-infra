/**
 * S3/B2 adapter for the staging-only synthetic fixture helper.
 *
 * Uses the staging Trigger runtime's own `RECORDINGS_BUCKET_NAME` and
 * `RECORDINGS_B2_*` (or package-selected bucket credentials) through the
 * shared storage client. No credential values are read/returned here; the
 * adapter only receives the already-guarded staging bucket name from the
 * helper and never logs credentials or signed URLs.
 */

import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getB2Client } from "@mentorships/storage";
import type {
  StagingFixtureHeadResult,
  StagingFixtureRangeResult,
  StagingFixtureStorage,
  StagingFixtureStoredObject,
  StagingFixtureStoredVersion,
} from "./recording-health-staging-fixture";

const DELETE_BATCH_SIZE = 1000;

function bucketClient(bucket: string): S3Client {
  return getB2Client(bucket);
}

function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const name = error.name;
  return name === "NotFound" || name === "NoSuchKey" || name === "404";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTransformableBody(
  value: unknown
): value is { transformToByteArray: () => Promise<Uint8Array> } {
  return isRecord(value) && typeof value.transformToByteArray === "function";
}

function isAsyncByteIterable(
  value: unknown
): value is Record<PropertyKey, unknown> & AsyncIterable<unknown> {
  return isRecord(value) && Symbol.asyncIterator in value;
}

async function readBodyBytes(body: unknown): Promise<number> {
  if (!body) return 0;
  if (body instanceof Uint8Array) return body.byteLength;
  if (isTransformableBody(body)) {
    const bytes = await body.transformToByteArray();
    return bytes.byteLength;
  }
  if (isAsyncByteIterable(body)) {
    let total = 0;
    for await (const chunk of body) {
      total += chunk instanceof Uint8Array ? chunk.byteLength : 0;
    }
    return total;
  }
  return 0;
}

export function createStagingFixtureStorage(): StagingFixtureStorage {
  return {
    async putObject(params): Promise<void> {
      await bucketClient(params.bucket).send(
        new PutObjectCommand({
          Bucket: params.bucket,
          Key: params.key,
          Body: params.body,
          ContentType: params.contentType,
        }),
      );
    },

    async headObject(params): Promise<StagingFixtureHeadResult | null> {
      try {
        const response = await bucketClient(params.bucket).send(
          new HeadObjectCommand({
            Bucket: params.bucket,
            Key: params.key,
          }),
        );
        return {
          exists: true,
          size:
            typeof response.ContentLength === "number"
              ? response.ContentLength
              : null,
          contentType:
            typeof response.ContentType === "string"
              ? response.ContentType
              : null,
        };
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    },

    async getRange(params): Promise<StagingFixtureRangeResult> {
      const response = await bucketClient(params.bucket).send(
        new GetObjectCommand({
          Bucket: params.bucket,
          Key: params.key,
          Range: params.range,
        }),
      );
      const bytesRead = await readBodyBytes(response.Body);
      return {
        status:
          typeof response.$metadata.httpStatusCode === "number"
            ? response.$metadata.httpStatusCode
            : 0,
        contentRange:
          typeof response.ContentRange === "string"
            ? response.ContentRange
            : null,
        contentLength:
          typeof response.ContentLength === "number"
            ? response.ContentLength
            : null,
        contentType:
          typeof response.ContentType === "string"
            ? response.ContentType
            : null,
        bytesRead,
      };
    },

    async listObjects(params): Promise<StagingFixtureStoredObject[]> {
      const client = bucketClient(params.bucket);
      const objects: StagingFixtureStoredObject[] = [];
      let continuationToken: string | undefined;
      do {
        const response = await client.send(
          new ListObjectsV2Command({
            Bucket: params.bucket,
            Prefix: params.prefix,
            ContinuationToken: continuationToken,
          }),
        );
        for (const item of response.Contents ?? []) {
          if (typeof item.Key === "string" && typeof item.Size === "number") {
            objects.push({ key: item.Key, size: item.Size });
          }
        }
        continuationToken = response.IsTruncated
          ? response.NextContinuationToken
          : undefined;
      } while (continuationToken);
      return objects;
    },

    async listVersions(params): Promise<StagingFixtureStoredVersion[]> {
      const client = bucketClient(params.bucket);
      const versions: StagingFixtureStoredVersion[] = [];
      let keyMarker: string | undefined;
      let versionIdMarker: string | undefined;
      do {
        const response = await client.send(
          new ListObjectVersionsCommand({
            Bucket: params.bucket,
            Prefix: params.prefix,
            KeyMarker: keyMarker,
            VersionIdMarker: versionIdMarker,
          }),
        );
        for (const version of response.Versions ?? []) {
          if (
            typeof version.Key === "string" &&
            typeof version.VersionId === "string"
          ) {
            versions.push({
              key: version.Key,
              versionId: version.VersionId,
              kind: "upload",
            });
          }
        }
        for (const marker of response.DeleteMarkers ?? []) {
          if (
            typeof marker.Key === "string" &&
            typeof marker.VersionId === "string"
          ) {
            versions.push({
              key: marker.Key,
              versionId: marker.VersionId,
              kind: "delete-marker",
            });
          }
        }
        keyMarker = response.IsTruncated ? response.NextKeyMarker : undefined;
        versionIdMarker = response.IsTruncated
          ? response.NextVersionIdMarker
          : undefined;
      } while (keyMarker || versionIdMarker);
      return versions;
    },

    async deleteVersions(params): Promise<{ deleted: number }> {
      const client = bucketClient(params.bucket);
      let deleted = 0;
      for (let index = 0; index < params.entries.length; index += DELETE_BATCH_SIZE) {
        const batch = params.entries.slice(index, index + DELETE_BATCH_SIZE);
        const response = await client.send(
          new DeleteObjectsCommand({
            Bucket: params.bucket,
            Delete: {
              Objects: batch.map((entry): { Key: string; VersionId: string } => ({
                Key: entry.key,
                VersionId: entry.versionId,
              })),
              Quiet: true,
            },
          }),
        );
        if (response.Errors && response.Errors.length > 0) {
          throw new Error(
            `Failed to delete ${response.Errors.length} staging fixture ${params.kind} version(s).`,
          );
        }
        deleted += batch.length;
      }
      return { deleted };
    },
  };
}
