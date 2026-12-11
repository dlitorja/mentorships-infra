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
| `B2_KEY_ID`, `B2_APPLICATION_KEY` | B2 credentials. |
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

## Production restore gate

**The production restore procedure is deliberately not written yet.**
It is blocked on the staging drill above. When the drill passes, add a
section here that covers:

- Dee's explicit incident approval and the rollback owner;
- a fresh native backup immediately before the restore;
- write freeze / announcement window;
- `--scope referenced` dry-run review, then apply;
- post-restore page checks and `/api/health` commit verification after
  any env redeploy;
- how the old storage ids are retired (a separate, approved cleanup).

Until then, if production needs a file restore, use the native Convex
backup first and escalate to Dee before running the B2 script.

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
