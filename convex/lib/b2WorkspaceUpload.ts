/**
 * PR workspace-storage-3d follow-up: SDK-based presigned-PUT URL signing
 * for the workspace B2 bucket.
 *
 * PR fix/chat-b2-get-sdk follow-up: SDK-based presigned-GET URL signing
 * for the workspace B2 bucket.
 *
 * The hand-rolled SigV4 in `convex/workspaceStorage.ts:mintB2PresignedPutUrl`
 * produced URLs that B2 rejected with `AccessDenied` ("Unauthenticated
 * requests are not allowed for this api"). Verified live: SDK-generated
 * URL PUTs 200; hand-rolled URL PUTs 403 even with checksum params or
 * without Content-Type. The same hand-rolled SigV4 was reused for
 * `mintB2PresignedGetUrl` (chat read path), where it produces URLs B2
 * also rejects with 403 ("bucket is not authorized"). Verified live:
 * SDK GET-signed URL → 200; hand-rolled GET-signed URL → 403.
 *
 * Both helpers delegate to the AWS SDK's `getSignedUrl`, which produces
 * the canonical request B2 expects. Inlined here (rather than imported
 * from `@mentorships/storage`) because the Convex bundler resolves
 * `node_modules` packages but does not resolve workspace packages —
 * pulling across the package boundary would break `convex codegen`.
 *
 * Two pre-existing actions (cleanup DELETE, finalize DELETE) still use the
 * hand-rolled SigV4 because they sign the Authorization HEADER on a server-
 * side fetch — those work, only the presigned URL signing was broken.
 */
import {
  S3Client,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  NotFound,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getWorkspaceStorageB2Credentials } from "./b2WorkspaceCredentials";
import { env } from "../_generated/server";

const WORKSPACE_REGION = process.env.WORKSPACE_STORAGE_BUCKET_REGION || "us-east-005";
const WORKSPACE_ENDPOINT =
  process.env.WORKSPACE_STORAGE_BUCKET_ENDPOINT ||
  `https://s3.${WORKSPACE_REGION}.backblazeb2.com`;
const WORKSPACE_BUCKET = env.WORKSPACE_STORAGE_BUCKET_NAME || "mentorship-workspace-storage";

const URL_EXPIRY_SECONDS = 3600;

const workspaceClients = new Map<string, S3Client>();

function getWorkspaceClient(): S3Client {
  const credentials = getWorkspaceStorageB2Credentials();
  const existing = workspaceClients.get(credentials.accessKeyId);
  if (existing) return existing;
  const client = new S3Client({
    region: WORKSPACE_REGION,
    endpoint: WORKSPACE_ENDPOINT,
    credentials,
    forcePathStyle: true,
  });
  workspaceClients.set(credentials.accessKeyId, client);
  return client;
}

export async function signedWorkspaceUploadUrl(
  key: string,
  params: { contentType: string; size: number }
): Promise<string> {
  return getSignedUrl(
    getWorkspaceClient(),
    new PutObjectCommand({
      Bucket: WORKSPACE_BUCKET,
      Key: key,
      ContentLength: params.size,
      ContentType: params.contentType,
    }),
    { expiresIn: URL_EXPIRY_SECONDS }
  );
}

/**
 * PR fix/chat-b2-get-sdk: SDK-based presigned-GET URL signing for the
 * workspace B2 bucket. Replaces the hand-rolled SigV4 in
 * `mintB2PresignedGetUrl`, which produced URLs B2 rejected with 403
 * "bucket is not authorized" (chat image 401). Verified live:
 * SDK `getSignedUrl(GetObjectCommand)` → 200; hand-rolled URL → 403.
 *
 * `expiresInSeconds` is passed through verbatim from the caller. The
 * caller (`mintB2PresignedGetUrl` and its `clampWorkspaceDownloadExpiresInSeconds`
 * wrapper) is responsible for clamping to the 60s..24h band and the
 * workspace retention deadline before this helper runs — see the
 * `WORKSPACE_B2_URL_TTL_SECONDS` constant + clamp function for the
 * policy.
 */
export async function signedWorkspaceDownloadUrl(
  key: string,
  expiresInSeconds: number,
  options?: { fileName?: string }
): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: WORKSPACE_BUCKET,
    Key: key,
    // Force an attachment download with the original filename when
    // the caller asks for one. The `download` attribute on an <a>
    // is ignored for cross-origin URLs (B2 is a different host), so
    // the disposition has to be baked into the signed request.
    ...(options?.fileName
      ? {
          ResponseContentDisposition: `attachment; filename="${sanitizeDispositionFileName(options.fileName)}"`,
        }
      : {}),
  });
  return getSignedUrl(getWorkspaceClient(), command, {
    expiresIn: expiresInSeconds,
  });
}

/**
 * Header-safe filename for `Content-Disposition`. Strips quotes,
 * backslashes, path separators, and control characters so a crafted
 * upload filename cannot break out of the quoted parameter, and
 * collapses everything else to `_`. Falls back to `download` when the
 * sanitized value is empty.
 */
function sanitizeDispositionFileName(fileName: string): string {
  const cleaned = fileName
    .replace(/[^a-zA-Z0-9._ -]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : "download";
}

/**
 * PR 12 PR 4b Greptile P1 follow-up: verify an object actually
 * exists in B2 before treating an upload as complete. Without
 * this, a student could call `recordWorkExampleUpload` without
 * completing the PUT and the row would flip to `active`,
 * allowing `submitQuestionnaire` to count a missing file
 * toward the artwork requirement.
 *
 * Uses the SDK's `HeadObjectCommand` (B2 is S3-compatible and
 * returns the standard NotFound error code on missing keys).
 * Returns true if the object exists, false on NotFound OR on
 * any other failure — the caller treats `false` as "upload not
 * yet complete" rather than raising an exception (so a flaky
 * HEAD doesn't block the user from retrying the PUT).
 */
export async function workspaceObjectExists(key: string): Promise<boolean> {
  try {
    await getWorkspaceClient().send(
      new HeadObjectCommand({ Bucket: WORKSPACE_BUCKET, Key: key })
    );
    return true;
  } catch (err) {
    if (err instanceof NotFound) return false;
    // Treat any other SDK error (network, auth, transient) as
    // "we couldn't confirm" rather than failing the mutation —
    // the student can retry. Log via the same observability
    // surface used elsewhere.
    return false;
  }
}
