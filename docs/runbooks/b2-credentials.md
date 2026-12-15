# B2 credential separation — consumer inventory and transition plan

Backblaze B2 application keys can be scoped to a single bucket. Historically
every runtime shared one account-wide `B2_KEY_ID` / `B2_APPLICATION_KEY` pair.
This runbook defines the target credential layout, the complete consumer
inventory, and the staged migration from the shared pair to bucket-scoped keys.

No secret values belong in this repo. Keys live in Bitwarden and are injected at
deploy time (see [Provisioning](#provisioning)).

## Credential pairs

| Credential pair | Bucket | Bitwarden item (name only) |
| --- | --- | --- |
| `B2_KEY_ID` / `B2_APPLICATION_KEY` | `huckleberry-drive-files` (Drive uploads) | `drive-prod-scoped` |
| `WORKSPACE_STORAGE_B2_KEY_ID` / `WORKSPACE_STORAGE_B2_APPLICATION_KEY` | `mentorship-workspace-storage` (Workspace Storage) | `mentorships-convex-workspace-prod` |
| `RECORDINGS_B2_KEY_ID` / `RECORDINGS_B2_APPLICATION_KEY` | `mentorship-call-storage` (call recordings) | existing recordings-scoped key |

Bucket configuration variables (`B2_BUCKET_NAME`, `B2_REGION`, `B2_ENDPOINT`,
`B2_DOWNLOAD_HOST`, `B2_BUCKET_ID`, `WORKSPACE_STORAGE_BUCKET_NAME`,
`WORKSPACE_STORAGE_BUCKET_REGION`, `WORKSPACE_STORAGE_BUCKET_ENDPOINT`,
`RECORDINGS_BUCKET_NAME`, `CONVEX_STORAGE_BACKUP_BUCKET`) are unchanged.

### Resolution rules (implemented in `packages/storage/src/client.ts` and mirrored in `convex/lib/b2WorkspaceCredentials.ts`)

1. **Workspace Storage consumers** prefer `WORKSPACE_STORAGE_B2_KEY_ID` +
   `WORKSPACE_STORAGE_B2_APPLICATION_KEY`. If neither var is set they fall back
   to the shared `B2_KEY_ID` + `B2_APPLICATION_KEY` pair (transitional).
2. **Drive consumers** always use `B2_KEY_ID` + `B2_APPLICATION_KEY`. Scoped
   workspace/recordings vars never apply to the Drive bucket.
3. **Recordings consumers** prefer `RECORDINGS_B2_KEY_ID` +
   `RECORDINGS_B2_APPLICATION_KEY`, falling back to `B2_*` when absent.
4. A **half-set scoped pair** (one var present, one missing) throws instead of
   silently falling back to the shared pair.
5. The legacy `WORKSPACE_B2_*` names briefly introduced by PR #1251 are no
   longer read. If any environment set them, rename them to
   `WORKSPACE_STORAGE_B2_*`.

## Consumer inventory

Legend: **Preferred** = vars read first; **Fallback** = vars used while the
preferred pair is absent. "Drive (B2_*)" means the consumer stays on the shared
pair, which in production holds the `drive-prod-scoped` key.

### Workspace Storage — `mentorship-workspace-storage`

| Consumer | Runtime | Purpose | Preferred | Transitional fallback |
| --- | --- | --- | --- | --- |
| `convex/lib/b2WorkspaceUpload.ts` | Convex | Presigned PUT/GET/HEAD URLs for workspace images, chat files, note attachments, instructor resources, onboarding work examples (`onboarding/` prefix) | `WORKSPACE_STORAGE_B2_*` | `B2_*` |
| `convex/workspaceStorage.ts` (`loadB2Credentials`) | Convex | SigV4 DELETE for workspace upload cleanup/retention | `WORKSPACE_STORAGE_B2_*` | `B2_*` |
| `src/trigger/workspace-export.ts` | Trigger.dev | Builds workspace export ZIPs (`exports/`) | `WORKSPACE_STORAGE_B2_*` | `B2_*` |
| `src/trigger/export-artifact-cleanup.ts` | Trigger.dev | Deletes expired export artifacts (`exports/`, `onboarding-exports/`) | `WORKSPACE_STORAGE_B2_*` | `B2_*` |
| `src/trigger/onboarding-artwork-export.ts` | Trigger.dev | Exports onboarding artwork from the workspace bucket | `WORKSPACE_STORAGE_B2_*` | `B2_*` |
| `src/trigger/onboarding-artwork-retention.ts` | Trigger.dev | Six-month retention purge of onboarding artwork | `WORKSPACE_STORAGE_B2_*` | `B2_*` |
| `src/trigger/convex-backup.ts` | Trigger.dev | Daily Convex database backup (`convex-backups/`) | `WORKSPACE_STORAGE_B2_*` | `B2_*` |
| `src/trigger/convex-storage-backup.ts` | Trigger.dev | Daily Convex Storage backup; uses `CONVEX_STORAGE_BACKUP_BUCKET` if set, else workspace bucket | `WORKSPACE_STORAGE_B2_*` when bucket equals `WORKSPACE_STORAGE_BUCKET_NAME` | `B2_*` |
| `src/trigger/convex-storage-orphan-report.ts` | Trigger.dev | Weekly orphan/usage report written to the backup bucket | `WORKSPACE_STORAGE_B2_*` when bucket equals `WORKSPACE_STORAGE_BUCKET_NAME` | `B2_*` |
| `scripts/set-b2-bucket-cors.ts` | Operator script | Applies CORS rules to the workspace bucket | `WORKSPACE_STORAGE_B2_*` | `B2_*` |
| `scripts/restore-convex-backup.mjs` | Operator script | Lists/downloads/verifies DB backups | `WORKSPACE_STORAGE_B2_*` | `B2_*` |
| `scripts/restore-convex-storage.mjs` | Operator script | Restores Convex Storage blobs from backups; resolves credentials by the actual bucket (workspace bucket → workspace key, `CONVEX_STORAGE_BACKUP_BUCKET` override → `B2_*`, matching the backup writer) | `WORKSPACE_STORAGE_B2_*` when bucket is `WORKSPACE_STORAGE_BUCKET_NAME` | `B2_*` otherwise |

> **Backup bucket override caveat:** if `CONVEX_STORAGE_BACKUP_BUCKET` is set to
> a bucket other than `WORKSPACE_STORAGE_BUCKET_NAME`, `getB2CredentialsForBucket`
> does not match the workspace bucket and falls back to `B2_*`. Once `B2_*`
> holds the Drive-scoped key, a dedicated scoped key (and resolver entry) is
> required for that override bucket. Default configuration (override unset)
> uses the workspace bucket and the workspace-scoped key.

### Drive — `huckleberry-drive-files` (unchanged: `B2_*`)

| Consumer | Runtime | Purpose | Credentials |
| --- | --- | --- | --- |
| `apps/huckleberry-drive` API routes (`uploads/initiate|complete|abort`, `files/[id]/stream`, `download/[id]`, `shared/[token]`, `files/bulk-download*`, `admin/storage/*`) | Vercel (`mentorships-infra-huckleberry-drive`) | Video-editor uploads, streams, downloads, bulk downloads, share links via `@mentorships/storage` | `B2_*` (`B2_BUCKET_NAME=huckleberry-drive-files`) |
| `convex/instructorUploads.ts` | Convex | Instructor upload ledger: S3 delete, native-API list/delete versions (`B2_APPLICATION_KEY_ID` or `B2_KEY_ID` + `B2_APPLICATION_KEY`) | `B2_*` |
| `src/trigger/bulk-download-chunk.ts` (+ `bulk-download.ts`) | Trigger.dev | Zips Drive bulk-download chunks into the Drive bucket (`getB2Client()` default bucket) | `B2_*` |
| `packages/storage/src/uploads.ts` (`getB2Auth`, `listFileVersions`, `deleteFileVersion`, `deleteAllVersionsFromB2`) | Shared lib | Native-API helpers used by Drive orphan cleanup and multipart upload bookkeeping | `B2_*` (+ `B2_APPLICATION_KEY_ID` alias) |
| `apps/edge-functions/src/lib/b2.ts` (`routes/shared.ts`) | Cloudflare Worker | Presigned GET URLs for Drive share links | `B2_ACCESS_KEY_ID` / `B2_SECRET_ACCESS_KEY` (Worker secret names — set to the same Drive-scoped key) + `B2_BUCKET_NAME` |
| `scripts/set-b2-lifecycle-abort-multipart.ts` | Operator script | Lifecycle rule on `huckleberry-drive-files` | `B2_*` |

### Call recordings — `mentorship-call-storage` (already scoped)

| Consumer | Runtime | Purpose | Preferred | Transitional fallback |
| --- | --- | --- | --- | --- |
| `apps/platform/app/api/video/recording/[sessionId]/route.ts` | Vercel (`mentorships-infra-platform`) | Signed stream/download URLs via `@mentorships/storage` | `RECORDINGS_B2_*` | `B2_*` |
| `src/trigger/recording-transfer.ts`, `recording-retention.ts`, `reconcile-recordings-bucket.ts`, `lib/recording-cleanup.ts`, `lib/recording-reconciliation.ts` | Trigger.dev | Upload from Daily, retention purge, bucket reconciliation | `RECORDINGS_B2_*` | `B2_*` |
| `convex/recordingRetention` / recording callbacks | Convex | Record metadata only (no B2 credential calls) | n/a | n/a |
| `scripts/purge-hidden-recordings.mjs` | Operator script | Hidden-version purge in the recordings bucket | `RECORDINGS_B2_*` | `B2_*` |
| `scripts/migrate-recordings-bucket.ts` | Operator script | Moves recordings from the legacy source bucket (`instructor-uploads`) to `mentorship-call-storage` | — (intentionally uses shared `B2_*`: the migration reads/delete the **source** bucket and writes the target, and a recordings-scoped key cannot access the source bucket) | — |

> **Provisioning callout:** the `mentorships-infra-platform` Vercel project
> currently has `RECORDINGS_BUCKET_NAME` but no `RECORDINGS_B2_*` vars. Before
> `B2_*` is replaced with the Drive-scoped key, platform must receive the
> recordings-scoped key, otherwise its recording route would fall back to a
> Drive-only key and fail on the recordings bucket.

### Shared library and non-B2 credential paths

| Consumer | Notes |
| --- | --- |
| `packages/storage/src/client.ts` | `getB2CredentialsForBucket()` — bucket-aware selector for all `@mentorships/storage` operations (uploads, downloads, files, list, zip, bulk-download-jobs). Default bucket is `B2_BUCKET_NAME` (Drive). |
| `packages/storage/src/recordings.ts` | Explicitly passes `RECORDINGS_BUCKET_NAME` into bucket-aware helpers. |
| `packages/storage/src/archive.ts` (`deleteFromS3`) | Legacy AWS S3 path using `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_S3_BUCKET`; **not** B2 credentials and not configured in production. Out of scope for B2 key rotation. |
| Bucket administration scripts | `scripts/set-b2-lifecycle-abort-multipart.ts` (Drive) and `scripts/set-b2-bucket-cors.ts` (Workspace) require bucket-config capabilities on their respective scoped keys (`admin` or `writeBucketEncryption` + `listBuckets`). |

### Runtime → env var checklist

| Runtime | Vars required after migration |
| --- | --- |
| Convex deployment (staging + prod) | `WORKSPACE_STORAGE_B2_KEY_ID`, `WORKSPACE_STORAGE_B2_APPLICATION_KEY` (workspace storage); `B2_KEY_ID`, `B2_APPLICATION_KEY` (Drive ledger); `B2_BUCKET_ID` (Drive native deletes) |
| Trigger.dev (staging + prod) | `WORKSPACE_STORAGE_B2_KEY_ID`, `WORKSPACE_STORAGE_B2_APPLICATION_KEY`; `B2_KEY_ID`, `B2_APPLICATION_KEY` (Drive bulk downloads); `RECORDINGS_B2_KEY_ID`, `RECORDINGS_B2_APPLICATION_KEY` (recordings tasks) |
| Vercel `mentorships-infra-platform` | `RECORDINGS_B2_KEY_ID`, `RECORDINGS_B2_APPLICATION_KEY` (recordings route); shared `B2_*` no longer needed for platform once recordings key is set |
| Vercel `mentorships-infra-huckleberry-drive` | `B2_KEY_ID`, `B2_APPLICATION_KEY` (set to `drive-prod-scoped`), `B2_BUCKET_ID`, `B2_BUCKET_NAME`, `B2_ENDPOINT`, `B2_REGION` |
| Vercel `mentorships-infra-marketing` | none |
| Cloudflare Worker `mentorships-edge-functions` | `B2_ACCESS_KEY_ID`, `B2_SECRET_ACCESS_KEY` (set to `drive-prod-scoped`), `B2_BUCKET_NAME`, `B2_ENDPOINT`, `B2_REGION` |
| Operator scripts | Export the matching pair from Bitwarden before running: workspace scripts use `WORKSPACE_STORAGE_B2_*`, Drive scripts use `B2_*`, recordings scripts use `RECORDINGS_B2_*` |

`trigger.config.ts` syncs `WORKSPACE_STORAGE_B2_KEY_ID` /
`WORKSPACE_STORAGE_B2_APPLICATION_KEY` only when present in the deploying
process environment (skipping empty and `[SENSITIVE]` placeholders). A deploy
without them leaves the dashboard values untouched; the code's `B2_*` fallback
keeps tasks working until they are set.

## Provisioning (Bitwarden → runtimes)

1. Retrieve the scoped key pair from Bitwarden item `mentorships-convex-workspace-prod`
   (`WORKSPACE_STORAGE_B2_*`) and `drive-prod-scoped` (`B2_*`). Never paste
   values into chat, PRs, logs, committed files, or CI output.
2. Set env vars in each runtime listed above (staging first):
   - Convex: `npx convex env set <NAME>` against the target deployment.
   - Trigger.dev: set in the dashboard, or export from Bitwarden in the
     deploying shell for a deploy so `trigger.config.ts` syncs
     `WORKSPACE_STORAGE_B2_*`.
   - Vercel: set/rotate via the project settings or CLI; an env change is
     inert until the next deployment.
   - Cloudflare: `wrangler secret put` for the worker secrets.
3. Keep both vars of a pair set together; a half-set pair fails loudly.

## Transition plan (phased, reversible)

1. **Phase 0 — code (this PR):** workspace consumers prefer
   `WORKSPACE_STORAGE_B2_*`, fall back to `B2_*` when absent, and throw on a
   half-set pair. Drive keeps `B2_*`. No keys are rotated or revoked.
2. **Phase 1 — provision scoped workspace key:** set
   `WORKSPACE_STORAGE_B2_*` in Convex staging, Trigger.dev staging, then prod
   equivalents. Verify workspace upload/download, workspace export,
   onboarding-artwork export, and the Convex backup task. (With both vars
   present, the scoped key is used; the shared key is not consulted.)
3. **Phase 2 — provision recordings key on platform:** set
   `RECORDINGS_B2_*` in Vercel `mentorships-infra-platform` (confirm
   Trigger.dev already has `RECORDINGS_B2_*`) before any Drive key rotation.
4. **Phase 3 — rotate Drive/shared pair:** replace `B2_KEY_ID` /
   `B2_APPLICATION_KEY` in Vercel (platform/drive), Convex, Trigger.dev, and
   the Cloudflare Worker secrets with the `drive-prod-scoped` key. This
   deliberately makes the shared pair Drive-only, so any unconverted consumer
   surfaces immediately as `AccessDenied`.
5. **Phase 4 — remove transitional fallback (follow-up PR):** once every
   runtime has its scoped pair set and has been verified (staging + prod),
   delete the `B2_*` fallback from `getWorkspaceStorageB2Credentials`
   (both `packages/storage/src/client.ts` and
   `convex/lib/b2WorkspaceCredentials.ts`) and the workspace/recordings
   operator scripts, then require the scoped pair. Remove the legacy
   `WORKSPACE_B2_*` mention from tests/docs.
6. **Phase 5 — revoke the old shared key** in the B2 console after a soak
   period with no `AccessDenied` alerts and after confirming no script or
   external integration still uses it.

### Rollback

- Code rollback is safe at any phase: the previous code reads `B2_*`, which
  remains valid for Drive until Phase 5.
- If a scoped key is misconfigured, fix or remove the pair in that runtime;
  removing both vars restores the `B2_*` fallback (pre-Phase 4).
- Do not revoke the old shared key until Phase 5; rotating `B2_*` to the
  Drive-scoped key before Phase 1/2 would break workspace/recordings
  consumers that still rely on the fallback.
