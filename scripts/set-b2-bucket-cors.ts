/**
 * Apply CORS rules to the workspace-storage B2 bucket.
 *
 * PR workspace-storage-3c cut over uploads to B2, but the bucket
 * never had CORS rules applied — so presigned GET URLs returned
 * by `resolveWorkspaceB2FileUploadsForKeys` cannot be loaded
 * from the browser (the browser's preflight OPTIONS request is
 * rejected with "No 'Access-Control-Allow-Origin' header"), and
 * the browser PUT in `uploadFileToB2` is rejected for the same
 * reason.
 *
 * This script applies the canonical CORS ruleset via the B2
 * S3-compatible `PutBucketCors` API. Idempotent — re-running
 * replaces the existing ruleset atomically (B2 stores one
 * `CORSConfiguration` per bucket).
 *
 * Origins allowed:
 *
 * Custom domains (production + apex wildcard):
 *   - https://mentorships.huckleberry.art (apps/web production)
 *   - https://dev.mentorships.huckleberry.art (apps/platform
 *     preview; Vercel project `mentorships-infra-platform` uses
 *     this as its production URL via the custom-domain attach)
 *   - https://*.huckleberry.art (apex wildcard — covers
 *     `drive.huckleberry.art` for huckleberry-drive and any
 *     future subdomain without a script re-run)
 *
 * Vercel branch deploys (preview URLs of the form
 * `<project>-<hash>.vercel.app` for any project in the team):
 *   - https://*.vercel.app
 *
 * Local dev (B2 does not support port wildcards in
 * AllowedOrigins — see B2 docs; each port is enumerated):
 *   - http://localhost
 *   - http://localhost:3000, :3001, :8080
 *   - http://127.0.0.1
 *   - http://127.0.0.1:3000, :3001, :8080
 *
 * Methods: GET + HEAD + PUT.
 *   - GET/HEAD: the read path — `resolveWorkspaceB2FileUploadsForKeys`
 *     mints presigned GET URLs that the browser loads to render
 *     gallery images, chat attachments, note comment images, and
 *     note editor images.
 *   - PUT: the write path — `apps/platform/lib/b2-workspace-upload.ts`
 *     `uploadFileToB2` PUTs the raw bytes directly from the browser
 *     using the presigned PUT URL minted by
 *     `generateWorkspaceUploadUrl`. Authorization is the presigned
 *     URL itself (the x-amz-signature is scoped to the key + TTL),
 *     so CORS PUT against this bucket is part of the design, not a
 *     risk: only callers who successfully ran the Convex action
 *     (which checks workspace membership, slot count, file size,
 *     etc.) can mint a PUT URL.
 *
 *   POST and DELETE are NOT allowed. The server-side actions
 *   (`deleteFromB2WorkspaceAction`, etc.) talk to B2 from Node.js,
 *   which is not CORS-restricted, so the browser never needs them.
 *
 * B2 AllowedOrigin syntax (verified against live CORS preflights):
 *   - Subdomain wildcards: `https://*.example.com` ✓
 *   - Bare scheme token: `https` matches any HTTPS origin ✓
 *   - Port wildcards (`localhost:*`): NOT supported — B2 rejects
 *     with "allowedOrigin value has '*' after the hostname." Each
 *     localhost port is enumerated.
 *   - Bare `http` token: NOT supported (only `https` has this).
 *
 * Usage:
 *   WORKSPACE_STORAGE_B2_KEY_ID=<key> \
 *     WORKSPACE_STORAGE_B2_APPLICATION_KEY=<secret> \
 *     WORKSPACE_STORAGE_BUCKET_REGION=us-east-005 \
 *     npx tsx scripts/set-b2-bucket-cors.ts [--dry-run]
 *
 * Flags:
 *   --dry-run   print the CORSConfiguration that would be sent
 *               and exit without calling PutBucketCors. Useful
 *               for verifying the rule shape against the B2
 *               docs before applying.
 *
 * Env vars (all required unless --dry-run):
 *   WORKSPACE_STORAGE_B2_KEY_ID, WORKSPACE_STORAGE_B2_APPLICATION_KEY —
 *     workspace-scoped B2 key (Bitwarden
 *     `mentorships-convex-workspace-prod`) with `listBuckets` +
 *     `writeBucketEncryption` (or the broader `admin` capability,
 *     which covers bucket config). Transitional fallback: if neither
 *     var is set, B2_KEY_ID / B2_APPLICATION_KEY are used instead.
 *   WORKSPACE_STORAGE_BUCKET_NAME (defaults to
 *     `mentorship-workspace-storage`) — bucket that owns
 *     workspace uploads.
 *   WORKSPACE_STORAGE_BUCKET_REGION (defaults to
 *     `us-east-005`) — region of the workspace bucket. The
 *     endpoint is derived from the region unless an explicit
 *     `WORKSPACE_STORAGE_BUCKET_ENDPOINT` is set.
 *
 * Behavior on a fresh bucket (Greptile P1):
 *   `GetBucketCors` throws `NoSuchCORSConfiguration` when the
 *   bucket has never had a CORS configuration. We catch that
 *   specific error and continue with an empty current ruleset
 *   so the script can provision a fresh bucket on its first run.
 *   Any other error from `GetBucketCors` (auth, network,
 *   missing bucket) still surfaces and aborts the run.
 *
 * Verification:
 *   B2_KEY_ID=<key> B2_APPLICATION_KEY=<secret> \
 *     npx tsx scripts/set-b2-bucket-cors.ts
 *   # then probe with curl:
 *   curl -i -X OPTIONS \
 *     -H "Origin: https://dev.mentorships.huckleberry.art" \
 *     -H "Access-Control-Request-Method: PUT" \
 *     "https://s3.us-east-005.backblazeb2.com/mentorship-workspace-storage/test"
 */

import {
  GetBucketCorsCommand,
  PutBucketCorsCommand,
  S3Client,
  type CORSConfiguration,
  type CORSRule,
} from "@aws-sdk/client-s3";

/**
 * Bucket name + region + endpoint MUST be read from the same env
 * vars that the runtime uses, otherwise an operator who set up
 * the workspace storage with the canonical env vars will end
 * up running this script against the wrong bucket or region.
 * Defaults here match `packages/storage/src/client.ts`.
 */
const BUCKET_NAME =
  process.env.WORKSPACE_STORAGE_BUCKET_NAME ?? "mentorship-workspace-storage";
const BUCKET_REGION =
  process.env.WORKSPACE_STORAGE_BUCKET_REGION ?? "us-east-005";
const ENDPOINT =
  process.env.WORKSPACE_STORAGE_BUCKET_ENDPOINT ??
  `https://s3.${BUCKET_REGION}.backblazeb2.com`;

/**
 * Canonical CORS ruleset. Single consolidated rule with every
 * supported origin enumerated. B2's GetBucketCors deduplicates
 * methods but not origins, and B2's AllowedOrigin grammar does
 * NOT support port wildcards — see the file header comment for
 * the live-verified syntax.
 */
const CORS_RULES: CORSConfiguration = {
  CORSRules: [
    {
      ID: "huckleberry-art-bucket",
      AllowedMethods: ["GET", "HEAD", "PUT"],
      AllowedOrigins: [
        "https://mentorships.huckleberry.art",
        "https://dev.mentorships.huckleberry.art",
        "https://*.huckleberry.art",
        "https://*.vercel.app",
        "http://localhost",
        "http://localhost:3000",
        "http://localhost:3001",
        "http://localhost:8080",
        "http://127.0.0.1",
        "http://127.0.0.1:3000",
        "http://127.0.0.1:3001",
        "http://127.0.0.1:8080",
      ],
      AllowedHeaders: ["*"],
      ExposeHeaders: ["ETag", "Content-Length", "Content-Type"],
      MaxAgeSeconds: 3600,
    },
  ],
};

function resolveWorkspaceCredentials(): {
  accessKeyId: string;
  secretAccessKey: string;
} {
  const scopedKeyId = process.env.WORKSPACE_STORAGE_B2_KEY_ID?.trim();
  const scopedAppKey = process.env.WORKSPACE_STORAGE_B2_APPLICATION_KEY?.trim();
  if (scopedKeyId || scopedAppKey) {
    if (!scopedKeyId || !scopedAppKey) {
      throw new Error(
        "Incomplete B2 scoped credentials for workspace storage: set both WORKSPACE_STORAGE_B2_KEY_ID and WORKSPACE_STORAGE_B2_APPLICATION_KEY, or unset both to fall back to B2_KEY_ID / B2_APPLICATION_KEY.",
      );
    }
    return { accessKeyId: scopedKeyId, secretAccessKey: scopedAppKey };
  }
  const accessKeyId = process.env.B2_KEY_ID;
  const secretAccessKey = process.env.B2_APPLICATION_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "Missing B2 credentials: set WORKSPACE_STORAGE_B2_KEY_ID / WORKSPACE_STORAGE_B2_APPLICATION_KEY (preferred) or B2_KEY_ID / B2_APPLICATION_KEY (fallback) (use --dry-run to skip auth).",
    );
  }
  return { accessKeyId, secretAccessKey };
}

function buildClient(): S3Client {
  return new S3Client({
    region: BUCKET_REGION,
    endpoint: ENDPOINT,
    credentials: resolveWorkspaceCredentials(),
    forcePathStyle: true,
  });
}

function isNoSuchCORSConfiguration(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; Code?: string; code?: string };
  return (
    e.name === "NoSuchCORSConfiguration" ||
    e.Code === "NoSuchCORSConfiguration" ||
    e.code === "NoSuchCORSConfiguration"
  );
}

async function readCurrentRules(client: S3Client): Promise<CORSRule[]> {
  try {
    const out = await client.send(
      new GetBucketCorsCommand({ Bucket: BUCKET_NAME }),
    );
    return (out.CORSConfiguration?.CORSRules ?? []) as CORSRule[];
  } catch (err) {
    if (isNoSuchCORSConfiguration(err)) {
      console.log("No existing CORS configuration — treating as fresh bucket.");
      return [];
    }
    throw err;
  }
}

async function dryRun(): Promise<void> {
  console.log(
    JSON.stringify(
      {
        Bucket: BUCKET_NAME,
        Endpoint: ENDPOINT,
        CORSConfiguration: CORS_RULES,
      },
      null,
      2,
    ),
  );
}

async function apply(client: S3Client): Promise<void> {
  const current = await readCurrentRules(client);
  console.log("Current rules:");
  console.log(JSON.stringify(current, null, 2));

  console.log("\nApplying new rules:");
  console.log(JSON.stringify(CORS_RULES.CORSRules, null, 2));

  await client.send(
    new PutBucketCorsCommand({
      Bucket: BUCKET_NAME,
      CORSConfiguration: CORS_RULES,
    }),
  );

  // NOTE: We intentionally do NOT compare the post-apply
  // `GetBucketCors` response against `CORS_RULES`. B2's
  // `GetBucketCors` S3-compatible call is unreliable (it
  // frequently returns an empty `CORSConfiguration` even when
  // rules are present — empirically verified). Comparing it
  // against the intended rules would yield false negatives and
  // exit the script with a misleading error. Instead we print
  // what we sent and instruct the operator to verify with a
  // direct preflight request. (Greptile P2 fix.)

  console.log(
    `\nApplied. Verify with a curl preflight from each origin you care about:\n\n` +
      `  curl -i -X OPTIONS \\\n` +
      `    -H "Origin: https://dev.mentorships.huckleberry.art" \\\n` +
      `    -H "Access-Control-Request-Method: PUT" \\\n` +
      `    "${ENDPOINT}/${BUCKET_NAME}/test"\n\n` +
      `Expect HTTP 200 with \`access-control-allow-origin\` echoed back.`,
  );
}

async function main(): Promise<void> {
  const dryRunFlag = process.argv.includes("--dry-run");
  if (dryRunFlag) {
    await dryRun();
    return;
  }
  const client = buildClient();
  await apply(client);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
