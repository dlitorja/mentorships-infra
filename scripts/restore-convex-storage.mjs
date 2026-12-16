#!/usr/bin/env node
/**
 * Manual Convex Storage restore from the B2 `convex-storage-backup/`
 * objects. This is an operator tool: it needs a Convex deploy key and
 * B2 credentials, and it must never run inside an application runtime.
 *
 * What it does:
 *   1. Reads a manifest (`manifest.json`, a dated manifest, or an
 *      explicit key) and selects referenced blobs (default) or all.
 *   2. Verifies the content-addressed B2 copy exists and matches sha256.
 *   3. With `--apply`: downloads each blob, uploads it to Convex
 *      Storage, records the old→new storage id mapping, then asks the
 *      `storageRestore` Convex function to repoint every known
 *      document/field and embedded `/api/storage/<id>` URL.
 *   4. Optionally verifies each new storage URL resolves.
 *
 * Safety:
 *   - Dry-run by default. Nothing is uploaded or patched without --apply.
 *   - Writes the mapping file after every upload, so a crash does not
 *     lose the ids Convex already assigned. Re-run with --mapping to
 *     finish the remap without re-uploading.
 *   - Refuses a manifest/target deployment mismatch unless
 *     --allow-deployment-mismatch is passed (the staging drill uses a
 *     production manifest against staging).
 *   - Never logs the deploy key or B2 secret.
 *
 * Usage:
 *   node scripts/restore-convex-storage.mjs --manifest <key> --deployment staging --dry-run
 *   node scripts/restore-convex-storage.mjs --date 2026-12-11 --deployment fine-bulldog-260 --apply
 *   node scripts/restore-convex-storage.mjs --mapping /tmp/restore/mapping.json --deployment staging --apply
 */

import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
} from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";

const execFileAsync = promisify(execFile);
const requireFromScript = createRequire(import.meta.url);

for (const file of [".env.local", ".env"]) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(match[1] in process.env)) process.env[match[1]] = value;
  }
}

const args = process.argv.slice(2);
function flag(name) {
  return args.includes(`--${name}`);
}
function value(name) {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}

/** `--target-deployment` is the clearer spelling; keep `--deployment` as an alias. */
function targetDeploymentArg() {
  return value("target-deployment") || value("deployment");
}

const BUCKET =
  process.env.CONVEX_STORAGE_BACKUP_BUCKET ||
  process.env.WORKSPACE_STORAGE_BUCKET_NAME;
const REGION =
  process.env.WORKSPACE_STORAGE_BUCKET_REGION ||
  process.env.B2_REGION ||
  "us-east-005";
const ENDPOINT =
  process.env.WORKSPACE_STORAGE_BUCKET_ENDPOINT ||
  `https://s3.${REGION}.backblazeb2.com`;
const LATEST_MANIFEST_KEY = "convex-storage-backup/manifest.json";

function requireEnv(name, val) {
  if (!val || !String(val).trim()) {
    throw new Error(`${name} is not set. Load the target deployment env first.`);
  }
  return String(val).trim();
}

function getBucket() {
  return requireEnv("WORKSPACE_STORAGE_BUCKET_NAME", BUCKET);
}

function sharedCredentials() {
  return {
    accessKeyId: requireEnv("B2_KEY_ID", process.env.B2_KEY_ID),
    secretAccessKey: requireEnv(
      "B2_APPLICATION_KEY",
      process.env.B2_APPLICATION_KEY
    ),
  };
}

/** Returns the scoped pair if set (throwing on a half-set pair), else null. */
function scopedCredentials(keyVar, secretVar, consumer) {
  const scopedKeyId = process.env[keyVar]?.trim();
  const scopedAppKey = process.env[secretVar]?.trim();
  if (!scopedKeyId && !scopedAppKey) return null;
  if (!scopedKeyId || !scopedAppKey) {
    throw new Error(
      `Incomplete B2 scoped credentials for ${consumer}: set both ${keyVar} and ${secretVar}.`
    );
  }
  return { accessKeyId: scopedKeyId, secretAccessKey: scopedAppKey };
}

function requireScopedCredentials(keyVar, secretVar, consumer) {
  const scoped = scopedCredentials(keyVar, secretVar, consumer);
  if (!scoped) {
    throw new Error(
      `Missing B2 scoped credentials for ${consumer}: set both ${keyVar} and ${secretVar}.`
    );
  }
  return scoped;
}

function workspaceCredentials() {
  return requireScopedCredentials(
    "WORKSPACE_STORAGE_B2_KEY_ID",
    "WORKSPACE_STORAGE_B2_APPLICATION_KEY",
    "workspace storage"
  );
}

/**
 * Mirror `getB2CredentialsForBucket()` / the backup writer: the workspace
 * scoped pair only applies when the actual backup bucket IS
 * `WORKSPACE_STORAGE_BUCKET_NAME`. A separate
 * `CONVEX_STORAGE_BACKUP_BUCKET` override is written with `B2_*`, so the
 * restore must use the same pair rather than the workspace key.
 */
function credentialsForBucket(bucket) {
  const recordingsBucket = process.env.RECORDINGS_BUCKET_NAME?.trim();
  if (recordingsBucket && bucket === recordingsBucket) {
    return requireScopedCredentials(
      "RECORDINGS_B2_KEY_ID",
      "RECORDINGS_B2_APPLICATION_KEY",
      "recordings"
    );
  }
  const workspaceBucket = process.env.WORKSPACE_STORAGE_BUCKET_NAME?.trim();
  if (workspaceBucket && bucket === workspaceBucket) {
    return workspaceCredentials();
  }
  return sharedCredentials();
}

function getClient() {
  return new S3Client({
    region: REGION,
    endpoint: ENDPOINT,
    credentials: credentialsForBucket(getBucket()),
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

function convexCommand() {
  try {
    const entry = requireFromScript.resolve("convex");
    const cli = join(dirname(entry), "..", "..", "bin", "main.js");
    return { command: process.execPath, args: [cli] };
  } catch {
    return { command: "npx", args: ["--yes", "convex@1.50.0"] };
  }
}

async function runConvexFunction(functionName, functionArgs) {
  const cli = convexCommand();
  const argv = [
    ...cli.args,
    "run",
    functionName,
    JSON.stringify(functionArgs),
  ];
  // A deploy key already selects its deployment. Passing an explicit
  // --deployment alongside CONVEX_DEPLOY_KEY makes the Convex CLI reject
  // the key with UnexpectedAuthHeaderFormat.
  const deployment = targetDeploymentArg();
  if (deployment && !process.env.CONVEX_DEPLOY_KEY) {
    argv.push("--deployment", deployment);
  }
  try {
    const { stdout, stderr } = await execFileAsync(cli.command, argv, {
      env: process.env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 300_000,
    });
    if (stderr?.trim()) {
      console.error(stderr.trim());
    }
    const text = stdout.trim();
    if (!text) throw new Error(`Convex returned no output for ${functionName}`);
    return JSON.parse(text);
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr).trim() : "";
    throw new Error(
      `convex run ${functionName} failed: ${error.message}${
        stderr ? `\n${stderr}` : ""
      }`
    );
  }
}

async function sha256File(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function readJsonFromB2(client, bucket, key) {
  const response = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key })
  );
  if (!response.Body) throw new Error(`B2 returned no body for ${key}`);
  return JSON.parse(await response.Body.transformToString());
}

async function downloadToFile(client, bucket, key, path) {
  const response = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key })
  );
  if (!response.Body) throw new Error(`B2 returned no body for ${key}`);
  await pipeline(response.Body, createWriteStream(path));
}

async function objectExists(client, bucket, key) {
  try {
    const response = await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key })
    );
    return { exists: true, size: response.ContentLength };
  } catch (error) {
    const status = error?.$metadata?.httpStatusCode;
    if (status === 404) return { exists: false };
    throw error;
  }
}

async function findDatedManifest(client, bucket, deployment, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error("--date must be YYYY-MM-DD");
  }
  const [year, month, day] = date.split("-");
  const prefix = `convex-storage-backup/manifests/${deployment}/${year}/${month}/${day}/`;
  const response = await client.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix })
  );
  const keys = (response.Contents ?? [])
    .map((object) => object.Key)
    .filter((key) => typeof key === "string" && key.endsWith(".json"))
    .sort();
  if (keys.length === 0) {
    throw new Error(`No storage manifest found under ${prefix}`);
  }
  return keys[keys.length - 1];
}

function deploymentFromConvexUrl() {
  const raw =
    process.env.NEXT_PUBLIC_CONVEX_URL ||
    process.env.CONVEX_CLOUD_URL ||
    process.env.CONVEX_DEPLOYMENT_URL;
  if (!raw) return undefined;
  try {
    return new URL(raw).hostname.split(".")[0];
  } catch {
    return undefined;
  }
}

/**
 * The Dec 10 audit manifest uses `entries` (object keyed by Convex
 * storage id), while the scheduled backup writes a `blobs` array.
 * Read either shape in place; never rewrite the source manifest.
 *
 * Dec 10 classification: `cohort === null` is the referenced set
 * (119 entries). Cohorts A/B/C/E are the 240 orphan entries.
 */
function manifestBlobEntries(manifest) {
  if (Array.isArray(manifest.blobs)) return manifest.blobs;
  if (
    manifest.entries &&
    typeof manifest.entries === "object" &&
    !Array.isArray(manifest.entries)
  ) {
    return Object.entries(manifest.entries).map(([key, entry]) => {
      if (!entry || typeof entry !== "object") {
        throw new Error(`Manifest entry ${key} is not an object`);
      }
      return {
        storageId: entry.convexStorageId || key,
        sha256: String(entry.sha256Hex || "").trim().toLowerCase(),
        size: Number(entry.size ?? entry.b2Size ?? 0),
        contentType: entry.contentType,
        // Dec 10 classification, confirmed against the audit counts:
        // cohort null = referenced (119); A/B/C/E = orphan (240).
        status: entry.cohort === null ? "referenced" : "orphan",
        b2Key: entry.b2Key,
        b2Size: entry.b2Size,
        cohort: entry.cohort,
      };
    });
  }
  throw new Error(
    "Unsupported manifest schema: expected a blobs[] array or an entries{} object"
  );
}

function blobB2Key(blob) {
  return blob.b2Key || `convex-storage-backup/sha256/${blob.sha256}`;
}

function selectBlobs(manifest) {
  const scope = value("scope") || "referenced";
  if (scope !== "referenced" && scope !== "all") {
    throw new Error("--scope must be referenced or all");
  }
  const only = new Set();
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--storage-id" && args[i + 1]) only.add(args[i + 1]);
  }
  return manifestBlobEntries(manifest).filter((blob) => {
    if (only.size > 0 && !only.has(blob.storageId)) return false;
    if (scope === "all") return true;
    return blob.status === "referenced";
  });
}

async function loadManifest(client, bucket) {
  const explicit = value("manifest");
  const date = value("date");
  const manifestDeployment =
    value("manifest-deployment") ||
    targetDeploymentArg() ||
    deploymentFromConvexUrl();

  let key = explicit;
  if (!key && date) {
    if (!manifestDeployment) {
      throw new Error("--date needs --manifest-deployment or --deployment");
    }
    key = await findDatedManifest(client, bucket, manifestDeployment, date);
  }
  if (!key) {
    key = manifestDeployment
      ? `convex-storage-backup/manifests/${manifestDeployment}/latest.json`
      : LATEST_MANIFEST_KEY;
  }

  const manifest = await readJsonFromB2(client, bucket, key);
  return { key, manifest };
}

function mappingPath(outDir) {
  return join(outDir, "mapping.json");
}

async function writeMapping(outDir, mapping) {
  const target = mappingPath(outDir);
  const temp = `${target}.tmp`;
  await writeFile(temp, JSON.stringify(mapping, null, 2));
  await rename(temp, target);
}

async function main() {
  const apply = flag("apply");
  const uploadOnly = flag("upload-only");
  const outDir = value("out") || "/tmp/opencode/convex-storage-restore";
  await mkdir(outDir, { recursive: true });

  const client = getClient();
  const bucket = getBucket();

  let manifestKey;
  let manifest;
  let blobs;

  const mappingFile = value("mapping");
  if (mappingFile) {
    const mapping = JSON.parse(await readFile(mappingFile, "utf8"));
    manifestKey = mapping.manifestKey ?? "(mapping file)";
    manifest = mapping.manifest ?? {
      deployment: mapping.deployment,
      createdAt: mapping.createdAt,
    };
    blobs = (mapping.mappings ?? []).map((entry) => ({
      storageId: entry.oldStorageId,
      newStorageId: entry.newStorageId,
      sha256: entry.sha256,
      size: entry.size,
      status: entry.status,
    }));
  } else {
    const loaded = await loadManifest(client, bucket);
    manifestKey = loaded.key;
    manifest = loaded.manifest;
    if (manifest.entries && !manifest.blobs) {
      const all = manifestBlobEntries(manifest);
      const referenced = all.filter((entry) => entry.cohort === null).length;
      console.log(
        `Manifest entries: ${all.length}; cohort null (referenced): ${referenced}; A/B/C/E (orphan): ${all.length - referenced}`
      );
    }
    blobs = selectBlobs(manifest);
  }

  const targetDeployment = targetDeploymentArg() || deploymentFromConvexUrl();
  if (
    apply &&
    manifest.deployment &&
    targetDeployment &&
    manifest.deployment !== targetDeployment &&
    !flag("allow-deployment-mismatch")
  ) {
    throw new Error(
      `Manifest is for ${manifest.deployment} but target is ${targetDeployment}. ` +
        "Pass --allow-deployment-mismatch only for the staging drill."
    );
  }

  const totalBytes = blobs.reduce((sum, blob) => sum + (blob.size ?? 0), 0);
  console.log(`Manifest: ${manifestKey}`);
  console.log(`Manifest deployment: ${manifest.deployment ?? "(unknown)"}`);
  console.log(`Target deployment: ${targetDeployment ?? "(deploy key default)"}`);
  console.log(`Selected blobs: ${blobs.length} (${totalBytes} bytes)`);
  console.log(
    `Mode: ${apply ? "APPLY" : "dry-run"}${uploadOnly ? " (upload-only: no document remap)" : ""}`
  );

  if (!mappingFile) {
    let missing = 0;
    for (const blob of blobs) {
      blob.sha256 = String(blob.sha256).trim().toLowerCase();
      const key = blobB2Key(blob);
      const head = await objectExists(client, bucket, key);
      if (!head.exists || (blob.size && head.size !== blob.size)) {
        missing += 1;
        console.error(
          `MISSING B2 copy: ${blob.storageId} ${key}${
            head.exists ? ` (size ${head.size} != ${blob.size})` : ""
          }`
        );
      }
    }
    if (missing > 0) {
      throw new Error(
        `${missing} selected blob(s) are missing or size-mismatched in B2; fix coverage first`
      );
    }
    console.log("B2 coverage check: OK");
  }

  if (!apply) {
    console.log(
      "Dry-run complete. Re-run with --apply to upload and remap. Nothing was written."
    );
    if (blobs.length > 0) {
      console.log("\nFirst 10 selected blobs:");
      for (const blob of blobs.slice(0, 10)) {
        console.log(
          `  ${blob.storageId}  ${blob.status ?? ""}  ${blob.sha256}  ${blob.size}`
        );
      }
    }
    return;
  }

  requireEnv("CONVEX_DEPLOY_KEY", process.env.CONVEX_DEPLOY_KEY);

  const mapping = mappingFile
    ? JSON.parse(await readFile(mappingFile, "utf8"))
    : {
        version: 1,
        createdAt: new Date().toISOString(),
        deployment: targetDeployment,
        manifestDeployment: manifest.deployment,
        manifestKey,
        scope: value("scope") || "referenced",
        mappings: [],
      };

  if (!mappingFile) {
    const existing = new Set(
      mapping.mappings.map((entry) => entry.oldStorageId)
    );
    for (const blob of blobs) {
      if (existing.has(blob.storageId)) continue;
      blob.sha256 = String(blob.sha256).trim().toLowerCase();
      const key = blobB2Key(blob);
      const localPath = join(outDir, `${blob.sha256}.blob`);
      console.log(`Downloading ${blob.storageId} (${blob.size} bytes)`);
      await downloadToFile(client, bucket, key, localPath);
      const actual = await sha256File(localPath);
      if (actual !== blob.sha256) {
        throw new Error(
          `sha256 mismatch for ${key}: expected ${blob.sha256}, got ${actual}`
        );
      }
      const info = await stat(localPath);
      if (blob.size && info.size !== blob.size) {
        throw new Error(
          `size mismatch for ${key}: expected ${blob.size}, got ${info.size}`
        );
      }

      const uploadUrl = await runConvexFunction(
        "storageRestore:generateRestoreUploadUrl",
        {}
      );
      const response = await fetch(uploadUrl, {
        method: "POST",
        headers: {
          "Content-Type": blob.contentType || "application/octet-stream",
          "Content-Length": String(info.size),
        },
        body: createReadStream(localPath),
        duplex: "half",
      });
      if (!response.ok) {
        throw new Error(
          `Convex upload failed for ${blob.storageId}: HTTP ${response.status}`
        );
      }
      const payload = await response.json();
      if (!payload.storageId) {
        throw new Error(`Convex upload returned no storageId for ${blob.storageId}`);
      }
      mapping.mappings.push({
        oldStorageId: blob.storageId,
        newStorageId: payload.storageId,
        sha256: blob.sha256,
        size: blob.size,
        status: blob.status,
        contentType: blob.contentType,
        b2Key: blob.b2Key,
      });
      await writeMapping(outDir, mapping);
      console.log(
        `  uploaded → ${payload.storageId} (mapping ${mapping.mappings.length}/${blobs.length})`
      );
    }
  }

  if (uploadOnly) {
    console.log(
      `\nUpload-only drill: ${mapping.mappings.length} blob(s) uploaded; no documents were remapped.`
    );
    if (flag("verify-urls")) {
      console.log("\nVerifying new storage URLs");
      let failed = 0;
      for (const entry of mapping.mappings) {
        const url = await runConvexFunction(
          "storageRestore:getRestoreStorageUrl",
          { storageId: entry.newStorageId }
        );
        if (!url) {
          failed += 1;
          console.error(`NO URL for ${entry.newStorageId}`);
          continue;
        }
        const response = await fetch(url, { method: "GET" });
        if (!response.ok) {
          failed += 1;
          console.error(`HTTP ${response.status} for ${entry.newStorageId}`);
        } else {
          await response.arrayBuffer();
        }
      }
      if (failed > 0) {
        throw new Error(`${failed} restored blob URL(s) did not resolve`);
      }
      console.log(`Verified ${mapping.mappings.length} re-uploaded blob URL(s)`);
    }
    console.log(`Mapping file: ${mappingPath(outDir)}`);
    console.log(
      "Blob-only drill complete. No Convex documents were patched and no shared staging tables were replaced."
    );
    return;
  }

  console.log(`\nRemapping ${mapping.mappings.length} storage id(s)`);
  let totalPatched = 0;
  for (const entry of mapping.mappings) {
    const result = await runConvexFunction(
      "storageRestore:applyStorageIdRemap",
      {
        oldStorageId: entry.oldStorageId,
        newStorageId: entry.newStorageId,
        dryRun: false,
      }
    );
    totalPatched += result.total ?? 0;
    console.log(
      `  ${entry.oldStorageId} → ${entry.newStorageId}: ${result.total} reference(s) patched`
    );
  }

  if (flag("verify-urls")) {
    console.log("\nVerifying new storage URLs");
    let failed = 0;
    for (const entry of mapping.mappings) {
      const url = await runConvexFunction(
        "storageRestore:getRestoreStorageUrl",
        { storageId: entry.newStorageId }
      );
      if (!url) {
        failed += 1;
        console.error(`NO URL for ${entry.newStorageId}`);
        continue;
      }
      const response = await fetch(url, { method: "GET" });
      if (!response.ok) {
        failed += 1;
        console.error(`HTTP ${response.status} for ${entry.newStorageId}`);
      } else {
        await response.arrayBuffer();
      }
    }
    if (failed > 0) {
      throw new Error(`${failed} restored blob URL(s) did not resolve`);
    }
    console.log(`Verified ${mapping.mappings.length} restored blob URL(s)`);
  }

  console.log(
    `\nRestore complete: ${mapping.mappings.length} blob(s) uploaded, ${totalPatched} reference(s) patched.`
  );
  console.log(`Mapping file: ${mappingPath(outDir)}`);
  console.log(
    "Next: open the affected instructor/workspace pages and confirm images render before announcing recovery."
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
