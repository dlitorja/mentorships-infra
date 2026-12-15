# Convex Storage → B2 backup, restore, and orphan report

Status: **build complete, staging drill not yet run** (2026-12-11).
This runbook covers the scheduled B2 copy of Convex Storage and the
manual restore tool. The production restore procedure is intentionally
gated until the staging drill passes (see
[Production restore gate](#production-restore-gate)).

**Decisions (Dee, 2026-12-11):**

- Restore scope defaults to **referenced blobs only** (`--scope referenced`).
  `--scope all` remains available for a full rebuild but is not the default.
- An unreferenced blob becomes an orphan-report candidate after **30 days**
  (`CONVEX_STORAGE_ORPHAN_MIN_AGE_DAYS=30`). The report still deletes
  nothing; deletion needs Dee's per-batch approval after the Postgres
  cross-check.

Scope for this work:

- **Back up every blob.** Referenced and orphan blobs are copied until
  the orphan question is settled. Nothing is deleted by a standing rule.
- **B2 is the long-lived copy.** Convex's own daily backup now includes
  file storage, but it is retained for 7 daily copies (14 for weekly).
  B2 covers a loss older than that, and it is the only copy if the
  Convex backup itself is unavailable.
- **Native Convex restore comes first when it covers the loss.** It
  preserves storage ids and document ids, so it needs no remap.

## What runs

| | |
|---|---|
| Trigger task | `convex-storage-backup` (`src/trigger/convex-storage-backup.ts`) |
| Schedule | `15 3 * * *` UTC, daily — after the 02:00 Convex database backup |
| Output bytes | `convex-storage-backup/sha256/<sha256>` (content-addressed; reuses the 2026-12-10 audit objects) |
| Latest manifest | `convex-storage-backup/manifests/<deployment>/latest.json` + `.csv` (root `manifest.json` is a human convenience copy) |
| Dated manifest | `convex-storage-backup/manifests/<deployment>/<YYYY>/<MM>/<DD>/<timestamp>.json` + `.csv` |
| Bucket | `CONVEX_STORAGE_BACKUP_BUCKET`, falling back to `WORKSPACE_STORAGE_BUCKET_NAME` |
| Orphan report | `convex-storage-orphan-report`, `0 5 * * 1` UTC (Monday), report only |
| Restore | `scripts/restore-convex-storage.mjs` (manual, deploy key required) |

The manifest records, per blob:

| Field | Meaning |
|---|---|
| `storageId` | Original Convex `_storage` id |
| `sha256` | Content hash; also the B2 object key |
| `size` | Byte size |
| `status` | `referenced` (a live document/field points at it) or `orphan` |
| `references[]` | `{ table, documentId, field, kind, arrayIndex? }` for every live reference |
| `b2Key` | `convex-storage-backup/sha256/<sha256>` |
| `alreadyBackedUp` | The object existed and the run reused it |
| `backedUpAt` | First time this job verified/wrote the object |

References from `fileUploads` and `studentOnboardingUploadRecords` are
recorded for the restore remap but do **not** make a blob `referenced`:
those tables are bookkeeping, not rendered content. A blob with only a
ledger reference is still an orphan candidate.

### Required Trigger environment

| Variable | Source |
|---|---|
| `NEXT_PUBLIC_CONVEX_URL` | Deployment name + cloud URL. |
| `CONVEX_SITE_URL` or `NEXT_PUBLIC_CONVEX_URL` | HTTP action host; `.convex.cloud` is normalized to `.convex.site`. |
| `CONVEX_HTTP_KEY` | Authenticates `/storage-backup/inventory` (the same internal-caller key used elsewhere). |
| `WORKSPACE_STORAGE_B2_KEY_ID`, `WORKSPACE_STORAGE_B2_APPLICATION_KEY` | Workspace-scoped B2 credentials (preferred). Transitional fallback: `B2_KEY_ID`, `B2_APPLICATION_KEY` when neither workspace var is set. See `docs/runbooks/b2-credentials.md`. |
| `WORKSPACE_STORAGE_BUCKET_NAME` | Bucket, unless `CONVEX_STORAGE_BACKUP_BUCKET` overrides it. |
| `WORKSPACE_STORAGE_BUCKET_REGION` / `B2_REGION` | Defaults to `us-east-005`. |
| `CONVEX_BACKUP_ALERT_EMAIL` | Optional failure/usage/orphan email recipient. |
| `CONVEX_STORAGE_BACKUP_ALERT_EMAIL` | Optional override for the storage-specific recipient. |
| `RESEND_API_KEY` | Optional; without it the alerts are skipped and the task result is the signal. |
| `CONVEX_STORAGE_ORPHAN_MIN_AGE_DAYS` | Optional; default `30` (Dee's open question). |

No new secrets are added to the repo. The deploy key is only needed for
the manual restore script, never for the scheduled backup.

## Verify a backup

1. Trigger dashboard → `convex-storage-backup` → latest run. It must end
   `COMPLETED` and return `{ blobs, uploaded, skipped, failed, totalBytes, manifestKey }`.
   A non-zero `failed` makes the run fail after the manifest is written.
2. Read the latest manifest:

   ```bash
   node scripts/restore-convex-storage.mjs --dry-run
   ```

   This checks every selected blob's B2 object exists and has the
   manifest size. It does not upload or patch anything.
3. Spot-check a blob: download
   `convex-storage-backup/sha256/<sha256>` and confirm its sha256 equals
   the manifest value.
4. Confirm the manifest counts match the Convex dashboard's file-storage
   count. A sudden drop in `totalBlobs` without a matching deletion is
   worth investigating before trusting the day.

## Manifest selection for restore

```bash
# latest manifest
node scripts/restore-convex-storage.mjs --dry-run

# one day's manifest
node scripts/restore-convex-storage.mjs \
  --date 2026-12-11 \
  --manifest-deployment fine-bulldog-260 \
  --target-deployment fine-bulldog-260 \
  --dry-run

# exact key (the 2026-12-10 audit or a dated run)
node scripts/restore-convex-storage.mjs \
  --manifest convex-storage-backup/manifests/fine-bulldog-260/2026/12/11/20261211T031500000Z.json \
  --dry-run
```

`--scope referenced` (default) restores only blobs a live document
points at. `--scope all` includes the orphans. The audit's 119
referenced blobs are the normal recovery set; restoring orphans is only
useful for a full-storage rebuild.

## Restore decision tree

1. **Is the loss inside the Convex native backup window?**
   Daily backups are kept 7 days (weekly 14). If yes, use the Convex
   dashboard restore (or a fresh preview import first). It preserves
   storage and document ids; skip the B2 remap.
2. **Is the loss older than the native window, or is the native backup
   itself missing/corrupt?**
   Use the B2 manifest + `scripts/restore-convex-storage.mjs`.
3. **Did only the file bytes disappear, while documents are intact?**
   B2 restore is the right tool. The script re-uploads the bytes and
   remaps the existing documents to the new storage ids.
4. **Did documents also disappear?**
   Restore the documents first (native backup or the Convex → B2
   database export), then run the B2 storage restore so the restored
   rows point at live blobs. If the document restore came from a native
   ZIP, its storage ids are already preserved and the B2 remap is
   unnecessary.

Never run a production restore without Dee's explicit go-ahead for that
incident. "The backup exists" is not approval.

## Staging restore drill

The drill proves the end-to-end path on staging before any production
procedure is written. It uses a **production manifest** against the
**staging deployment**; that mismatch is expected and must be allowed
explicitly.

The remap patches documents by their Convex document id, so a full
restore drill requires staging to hold the production tables from the
same snapshot. Importing that snapshot into shared staging is
destructive and needs Dee's explicit approval. Without it, use the
blob-only drill: it proves the B2 download, Convex re-upload, and URL
path, but not document remapping.

### Blob-only drill (no staging wipe, no document remap)

No application tables are touched. The dry-run first checks B2 coverage,
then `--apply --upload-only` re-uploads the selected blobs and verifies
their new URLs.

```bash
# Dry-run: B2 coverage only
node scripts/restore-convex-storage.mjs \
  --manifest <prod-dated-manifest-key> \
  --target-deployment <staging-deployment> \
  --allow-deployment-mismatch \
  --scope referenced \
  --dry-run

# Upload bytes to staging and verify URLs; no document remap
CONVEX_DEPLOY_KEY=<staging-deploy-key> \
node scripts/restore-convex-storage.mjs \
  --manifest <prod-dated-manifest-key> \
  --target-deployment <staging-deployment> \
  --allow-deployment-mismatch \
  --scope referenced \
  --upload-only \
  --apply \
  --verify-urls \
  --out /tmp/opencode/convex-storage-blob-drill
```

### Full restore drill (requires matching staging documents)

Only use this when staging contains the same document ids as the
manifest (a dedicated preview, a redacted copy, or a shared-staging wipe
Dee explicitly approved).

1. Dry-run and confirm B2 coverage:

   ```bash
   node scripts/restore-convex-storage.mjs \
     --manifest <prod-dated-manifest-key> \
     --target-deployment <staging-deployment> \
     --allow-deployment-mismatch \
     --scope referenced \
     --dry-run
   ```

2. Upload and remap:

   ```bash
   CONVEX_DEPLOY_KEY=<staging-deploy-key> \
   node scripts/restore-convex-storage.mjs \
     --manifest <prod-dated-manifest-key> \
     --target-deployment <staging-deployment> \
     --allow-deployment-mismatch \
     --scope referenced \
     --apply \
     --verify-urls \
     --out /tmp/opencode/convex-storage-drill
   ```

3. Verify in staging:
   - the mapping file has one entry per referenced blob;
   - `--verify-urls` returned 200 for every new storage URL;
   - an instructor profile page renders the profile image and portfolio;
   - a student result image renders;
   - a workspace resource / chat image / note image opens;
   - the Convex dashboard file-storage count increased by the restored
     blob count (the old blobs are not deleted by this work).

4. Record the manifest key, mapping file, counts, timings, and the pages
   checked in the tracking issue. Keep the mapping file until the drill
   is signed off.

If the drill fails, fix the script and re-run on staging. Do not write a
production procedure around an unproven path.

## Production restore procedure (B2 → Convex Storage)

**Status:** the **blob-only path is drill-proven** on staging
(`hardy-alligator-227`, 2026-12-11: 119/119 referenced blobs uploaded,
159,952,046 bytes, 0 failures, 119/119 URLs verified). The
**document-remap step is implemented and unit-tested but has NOT been
run end-to-end in a full remap drill.** Treat the remap phase as
unproven until the follow-up drill in
[Full remap drill](#full-remap-drill-follow-up) passes.

This procedure is for a real production incident on
`fine-bulldog-260`. It is not a staging exercise and it is not approval
to run a restore. Dee must give explicit go-ahead for each incident.

### 1. When to use it — and when not to

Use this procedure when:

- Convex Storage file bytes on production `fine-bulldog-260` are lost
  or corrupt, and the documents that reference them still exist or will
  be restored separately.
- The loss is older than the native Convex backup window, or the native
  backup itself is unavailable/corrupt, or the native backup does not
  contain the affected files.

Do **not** use it when:

- A native Convex backup within the retention window covers the loss.
  Use the native restore first; it preserves storage ids and document
  ids and needs no remap.
- The loss is limited to documents, not file bytes. Restore documents
  first; if that restore came from a native ZIP, its storage ids are
  already preserved.
- The request is really an orphan cleanup or a storage migration. Those
  are separate, approved operations. This procedure never deletes old
  blobs.

Decision rule: **native first when it covers the loss; B2 when it does
not.** The full decision tree is above.

### 2. Preconditions and safety gates

Complete every item before touching production. If any item fails,
stop and escalate to Dee.

1. **Incident approval.** Dee has explicitly approved this production
   restore and named the rollback owner. “The backup exists” is not
   approval.
2. **Scope and write freeze.** Announce the window and freeze writes
   that could race the remap (admin edits to instructor images,
   workspace uploads, or storage deletes). Record the freeze start.
3. **Fresh native backup first, if possible.** Take a Convex dashboard
   backup immediately before the restore, with file storage included,
   or run the `convex-database-backup` task. Record the backup id and
   time. Do not wipe or replace production data without this fresh
   copy.
4. **B2 manifest present and intact.** Confirm the latest manifest at:
   - bucket: `mentorship-workspace-storage`
   - key: `convex-storage-backup/manifests/fine-bulldog-260/latest.json`
   - bytes: `convex-storage-backup/sha256/`

   The current Dec 10 manifest is an `entries` object with 359 members;
   `scripts/restore-convex-storage.mjs` reads it via the adapter added
   in commit `8c8e717`. Do not rewrite or re-upload the manifest. The
   dry-run must print the manifest count line, for the Dec 10 manifest:
   `Manifest entries: 359; cohort null (referenced): 119; A/B/C/E (orphan): 240`.
5. **Deploy key and permissions.** Use a production-scoped key for
   `fine-bulldog-260` only. It needs:
   - `deployment:deploy`
   - `deployment:data:view`
   - `deployment:data:write`
   - `deployment:functions:runInternalMutations`
   - `deployment:functions:runInternalQueries`

   `deployment:env:view` is not required. Never use a staging key for
   production, and never print or paste the key.
6. **Staging validation status.** The blob-only drill has passed. The
   full remap drill has **not** passed. A production restore is
   therefore approved with that residual risk acknowledged, and the
   remap verification below is mandatory before announcing recovery.
7. **Dry-run review.** Run the B2 coverage dry-run and read the output
   with the rollback owner:

   ```bash
   B2_KEY_ID=<b2-key-id> \
   B2_APPLICATION_KEY=<b2-application-key> \
   WORKSPACE_STORAGE_BUCKET_NAME=mentorship-workspace-storage \
   node scripts/restore-convex-storage.mjs \
     --manifest-deployment fine-bulldog-260 \
     --target-deployment fine-bulldog-260 \
     --scope referenced \
     --dry-run \
     --out /tmp/opencode/convex-storage-prod-restore
   ```

   Expected shape: `Selected blobs: <count> (<bytes>)`,
   `B2 coverage check: OK`, and no `MISSING B2 copy`. The Dec 11 drill
   baseline was **119 referenced blobs / 159,952,046 bytes**; use the
   count from the current manifest, not the baseline, if storage has
   grown. Do not proceed if any selected blob is missing or
   size-mismatched.

### 3. Blob restore — proven by the staging drill

This phase only uploads bytes to Convex Storage. It does not patch
documents.

```bash
CONVEX_DEPLOY_KEY=<production-fine-bulldog-260-key> \
B2_KEY_ID=<b2-key-id> \
B2_APPLICATION_KEY=<b2-application-key> \
WORKSPACE_STORAGE_BUCKET_NAME=mentorship-workspace-storage \
node scripts/restore-convex-storage.mjs \
  --manifest-deployment fine-bulldog-260 \
  --target-deployment fine-bulldog-260 \
  --scope referenced \
  --upload-only \
  --apply \
  --verify-urls \
  --out /tmp/opencode/convex-storage-prod-restore
```

Inputs:

- `--manifest-deployment fine-bulldog-260` selects the latest manifest.
  Use `--date YYYY-MM-DD` with the same flag for a dated manifest, or
  `--manifest <exact-key>` for a specific object.
- `--target-deployment fine-bulldog-260` is the production deployment.
  No `--allow-deployment-mismatch` is needed for a production-to-
  production restore.
- `--scope referenced` restores the live reference set. `--scope all`
  is only for a full storage rebuild and needs separate approval.

Expected output:

- `Selected blobs: <count> (<bytes>)`
- `B2 coverage check: OK`
- `Upload-only drill: <count> blob(s) uploaded; no documents were remapped.`
- `Verified <count> re-uploaded blob URL(s)`
- Mapping file under `--out` (`mapping.json`)

Any non-zero exit, `MISSING B2 copy`, sha256/size mismatch, upload
failure, or URL verification failure is a stop condition. Do not run
the remap phase.

### 4. Document remap — designed, NOT yet drill-proven

This phase re-points every known document/field from the old storage
ids to the new production storage ids produced by the blob phase. It
uses the mapping file, so it does **not** re-upload blobs.

```bash
CONVEX_DEPLOY_KEY=<production-fine-bulldog-260-key> \
B2_KEY_ID=<b2-key-id> \
B2_APPLICATION_KEY=<b2-application-key> \
WORKSPACE_STORAGE_BUCKET_NAME=mentorship-workspace-storage \
node scripts/restore-convex-storage.mjs \
  --mapping /tmp/opencode/convex-storage-prod-restore/mapping.json \
  --target-deployment fine-bulldog-260 \
  --apply \
  --verify-urls
```

What it changes (`convex/storageRestore.ts`, `applyStorageIdRemap`):

- `instructors.profileImageStorageId` + `profileImageUrl`
- `instructors.portfolioImageStorageIds` + `portfolioImages`
- `studentResults.imageStorageId` + `imageUrl`
- `instructorResources.storageId`
- `workspaceMessages.storageId` + embedded `/api/storage/<id>` URLs
- `workspaceImages.storageId` + `imageUrl`
- `workspaceNoteComments.storageId` + embedded URLs
- `workspaceNotes.content` embedded URLs
- `fileUploads.storageId`
- `studentOnboardingSubmissions.imageStorageIds`
- `studentOnboardingUploadRecords.storageIds`

The remap is idempotent: rerunning it for the same mapping skips rows
that already point at the new id. The script has no separate
remap-only dry-run flag; the preflight is the upload-only dry-run plus
the staging full remap drill (not yet run).

Expected output:

- `Remapping <count> storage id(s)`
- one line per mapping: `<old> → <new>: <n> reference(s) patched`
- `Verified <count> restored blob URL(s)`
- `Restore complete: <count> blob(s) uploaded, <n> reference(s) patched.`

The “uploaded” wording is script output; mapping mode skips the upload
loop. The reference count is the real remap signal.

### 5. Post-restore verification

Do not announce recovery until all checks pass.

1. **URLs:** `--verify-urls` must report every restored URL as
   `Verified`, with no `NO URL` or non-200 responses.
2. **Instructor surfaces:** open an affected instructor profile and
   confirm the profile image and portfolio images render.
3. **Student results:** open an affected student result image.
4. **Workspace surfaces:** open a workspace resource, a chat image/file,
   and a note image/attachment.
5. **Counts:** compare the dry-run count with the manifest. The Dec 11
   baseline is **119 referenced blobs**; the full backup is **359
   blobs** (including orphans). If the current manifest has more
   referenced blobs, expect the larger count.
6. **Storage state:** the new blobs exist in the Convex dashboard file
   storage; old blobs are still present and must not be deleted as part
   of this restore.
7. **Health:** after any environment redeploy, verify `/api/health`
   serves the expected commit and reports healthy.

Record the manifest key, mapping file, counts, timings, pages checked,
and the rollback owner’s sign-off.

### 6. Failure handling and rollback

- **Stop at the first failed step.** Do not continue to the next phase.
- **Blob phase fails partway:** rerun the same upload-only command with
  the same `--out`; the mapping file lets it skip already-uploaded
  blobs and resume the rest. Do not switch to a different manifest or
  key.
- **Remap phase fails partway:** stop writes and rerun the mapping-only
  command with the same mapping. The remap is idempotent, so already
  patched rows are skipped and remaining rows are retried.
- **Remap verification fails:** do not announce recovery. Retain the
  mapping and old blobs, take a fresh native backup, and investigate
  the failing references. The script has no automatic reverse remap;
  use the native backup/snapshot for row rollback and engineering
  review for any manual repair.
- **Never** delete old blobs, run `--replace-all`, or wipe production
  data during recovery. Orphan cleanup is a separate, Dee-approved
  operation after the Postgres/Drizzle cross-check.
- If a fresh native backup exists, it is the primary rollback for
  documents. B2 is the file-byte recovery source.

### 7. Full remap drill follow-up

The blob-only drill does not prove document remapping. Run a full remap
drill on staging once staging holds documents with the same ids as the
production manifest (a dedicated preview, a redacted copy, or a
shared-staging import Dee explicitly approves).

- Candidate cadence: **quarterly recovery drills starting 2027-04-01**.
- Until that drill passes, treat Section 4 as designed and
  unit-tested, not end-to-end proven.
- After the drill, update this runbook with the observed counts,
  timings, failures, and any command/flag changes, and re-validate the
  production procedure before relying on it in an incident.

## Orphan report and deletion approval

`convex-storage-orphan-report` runs weekly and writes:

- `convex-storage-backup/orphan-reports/<deployment>/latest.json`
- `convex-storage-backup/orphan-reports/<deployment>/<YYYY>/<MM>/<DD>/<timestamp>.json`
- the matching `.csv`

It selects blobs with **no live reference** and age ≥
`CONVEX_STORAGE_ORPHAN_MIN_AGE_DAYS` (Dee's decision: 30 days), then
verifies each content-addressed B2 copy exists. It sends an email when a
recipient is configured. It **never deletes**.

The immediate 240-orphan cleanup is a separate decision:

1. Review the latest orphan report and confirm every candidate is
   `backedUp: true`.
2. Cross-check the Postgres/Drizzle legacy image columns (cohort E)
   before deleting. The Convex audit cannot prove no external reader
   exists. Do not skip this because a blob looks unreferenced in Convex.
3. Split the approved set into batches. Dee approves each batch
   explicitly; there is no standing deletion rule.
4. Delete, then re-run the report and confirm the remaining set shrank
   by exactly the approved batch.

## Usage alerts

The daily sync computes total Convex Storage usage against the 100 GB
Pro cap and sends one email when usage newly crosses 50% or 80%. It
stores the level in the manifest, so a steady 55% does not alert every
day; dropping below 50% and crossing again does. Alert state lives in
the per-deployment latest manifest (`usage.alertLevel`), so do not
delete that key when cleaning up. Staging and production are separate
keys, so one cannot overwrite the other's alert state.

## Troubleshooting

| Symptom | Check |
|---|---|
| `CONVEX_HTTP_KEY is not set` | Trigger environment; the inventory endpoint is authenticated. |
| `Convex Storage inventory failed: HTTP 401` | `CONVEX_HTTP_KEY` does not match the deployment's value. |
| `NEXT_PUBLIC_CONVEX_URL is not set` | The task cannot derive the deployment name for the manifest path. |
| Every blob is `alreadyBackedUp` but the count is wrong | Compare `_storage` count in the Convex dashboard with `totalBlobs`; the inventory pages the system table. |
| `sha256 mismatch` | Convex metadata and the downloaded bytes disagree. Do not upload the object; investigate the blob. |
| Restore dry-run says `MISSING B2 copy` | Run the daily backup first; do not remap a blob with no B2 object. |
| Restore uploaded but pages still show old images | Check the mapping file and re-run `--mapping <file> --apply`; the remap is idempotent. |
| Orphan report shows `missingBackup > 0` | The daily sync has not covered that blob yet. Do not approve deletion. |

## Security

- The deploy key is read from `CONVEX_DEPLOY_KEY`; it is never printed,
  written to the repo, or placed in a Trigger runtime.
- The inventory endpoint is gated by `CONVEX_HTTP_KEY` and returns only
  storage metadata, temporary storage URLs, and reference coordinates —
  no document bodies, no provider credentials.
- The manifest contains storage ids and document ids, not file contents
  or user secrets. Treat it as internal operational data.
