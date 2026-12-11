# Convex Storage exit plan (instructor images)

Status: **plan only, not implemented**. Backups and restore land first
(see `docs/runbooks/convex-storage-backups.md`); this plan stops new
growth and retires the 119 referenced Convex blobs.

## Why

The instructor profile / portfolio / result image path still uploads to
Convex Storage (`convex/instructors.ts`). Every new instructor image
therefore grows Convex Storage, which is capped at 100 GB on the Pro
plan and is the more expensive place to serve images from. Workspace
files already moved to B2 (`convex/workspaceStorage.ts`); instructor
images are the remaining writer.

Until this lands, the daily B2 backup is the safety net, not a fix for
growth.

## Target shape

- New instructor images upload straight to B2 under a dedicated prefix,
  for example `instructors/<slug>/profile/<fileId>` and
  `instructors/<slug>/portfolio/<fileId>`, in the workspace bucket (or
  a dedicated instructor bucket if egress/cost review prefers it).
- Convex keeps the metadata (`b2Key`, content type, size, uploader) and
  mints a short-lived signed URL for reads, mirroring the workspace
  storage path.
- The existing Convex storage id + URL columns stay during the migration
  (widen), and are removed only after the B2 path is proven in staging
  and production.

## Widen–migrate–narrow

### 1. Widen (schema + read fallback)

Add optional fields, no behavior change:

| Table | New fields |
|---|---|
| `instructors` | `profileImageB2Key?`, `portfolioImageB2Keys?: string[]` |
| `studentResults` | `imageB2Key?` |

Update the readers so a present B2 key wins over the Convex storage id,
then the cached URL:

- `getFreshProfileUrl` / `getFreshPortfolioUrls` in `convex/instructors.ts`
- the public student-results resolver
- admin edit forms that currently submit a storage id

B2 reads use the same signed-URL helper as workspace storage. Keep the
Convex-storage fallback for rows that have not migrated.

### 2. Migrate (copy, then repoint)

A Trigger.dev task mirrors the workspace migration pattern:

1. Read a referenced blob from Convex (`ctx.storage.getUrl`).
2. Upload to B2 at a deterministic key.
3. Patch the row's `*B2Key` field; leave the storage id in place.
4. Verify the signed URL returns 200 and the image decodes.
5. Record the old storage id + B2 key in a ledger so the cleanup is
   resumable and auditable.

Run the migration against staging first, then production in batches.
After each batch, open the instructor profile, portfolio, and a student
result page.

### 3. Narrow (delete Convex blobs)

Only after every referenced row has a verified B2 key:

- Remove the Convex-storage fallback in the readers.
- Drop the legacy storage-id columns and their indexes in a later
  schema change.
- Delete the now-unreferenced Convex blobs **per batch with Dee's
  explicit approval**, after the orphan report confirms B2 coverage.
  Deletion is not part of this plan's implementation.

## Immediate orphan batch (240 blobs, ~1.4 GiB)

Separate from the code change:

1. Review `convex-storage-orphan-report` output; confirm all are
   `backedUp: true`.
2. Cross-check the Postgres/Drizzle legacy image columns (cohort E) for
   external readers. The Convex audit cannot prove absence.
3. Get Dee's approval for a named batch, delete only that batch, re-run
   the report.

No standing deletion rule.

## Risks and checks

| Risk | Check |
|---|---|
| B2 CORS blocks the browser PUT | Reuse the workspace bucket CORS config; verify in staging with a real upload. |
| Signed URL TTL breaks an open admin tab | Keep the TTL aligned with workspace images; refresh on save. |
| `next/image` rejects the B2 host | Add the B2 download host to `remotePatterns` in both apps. |
| Portfolio arrays lose index alignment | Patch by index; assert array lengths before/after; keep a dry-run report. |
| Rollback needs the old Convex blob | Do not delete until the B2 copy has been verified for one full retention cycle. |
| New terms creep in | Use instructor/student, never the forbidden terms. |

## Gates

- Staging first for the schema, upload, read, and migration.
- Greptile/CodeRabbit review on the PR; no merge on a green check alone.
- Convex remains the source of truth for instructor data.
- No production deletion without Dee's per-batch approval.
- `/api/health` commit verified after any env redeploy.

## Out of scope for the backup/restore PR

The backup job, restore script, orphan report, and runbook land first.
This plan is the follow-up that changes the upload path; it should be
its own PR (or a widen/migrate/narrow series) because it touches schema,
storage writes, and user-facing image reads.
