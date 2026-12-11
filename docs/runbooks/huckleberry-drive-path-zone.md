# Huckleberry Drive as a `/drive` multi-zone

**Status:** implemented for the production path; staging follows later.
**Date:** 2026-12-10

## Goal

Serve `apps/huckleberry-drive` at `https://mentorships.huckleberry.art/drive`,
under the same origin and Clerk session as the platform app. Drive stays a
separate Vercel project and deployment; it is not folded into `apps/platform`.

## Verified state before the change (2026-12-10)

| Item | Value |
|---|---|
| Platform project | `mentorships-infra-platform` (`apps/platform`) |
| Platform domains | `dev.mentorships.huckleberry.art` (Production), `staging.mentorships.huckleberry.art` (staging custom environment), `mentorships-infra-platform.vercel.app` |
| Apex `mentorships.huckleberry.art` | **owned by `mentorships-infra-marketing`** (`apps/marketing`) until the domain move in `docs/runbooks/environment-cutover.md` Phase 1 |
| Drive project | `mentorships-infra-huckleberry-drive` |
| Drive domains | `drive.huckleberry.art`, `mentorships-infra-huckleberry-drive.vercel.app` |
| Platform Clerk | `Huckleberry Art Mentorships` production instance; primary domain `mentorships.huckleberry.art`, not a satellite; session max lifetime 90 days |
| Drive Clerk | Drive application had **only a development instance** (`epic-rhino-31`); no production instance, no satellite domain |
| `/drive` before the change | 404 on the apex, `dev.`, and `staging.` |

Because the apex still belongs to marketing, the platform rewrite serves
`/drive` at `dev.mentorships.huckleberry.art/drive` today and will serve it at
`mentorships.huckleberry.art/drive` automatically once Phase 1 of the
environment cutover moves the apex to the platform project. No domain move is
part of this change.

## How it works

1. `apps/platform/next.config.ts` rewrites `/drive` and `/drive/:path*` to
   `${DRIVE_ZONE_URL}/drive` and `${DRIVE_ZONE_URL}/drive/:path*`.
   `DRIVE_ZONE_URL` is required for the mount to exist; when it is unset the
   rewrites are omitted (`/drive` 404s, as before).
2. `apps/huckleberry-drive/next.config.ts` sets `basePath: "/drive"`, so the
   zone's routes, `_next` assets, and public files resolve under the prefix.
3. `apps/huckleberry-drive/vercel.json` redirects the zone's own public
   hostnames (`drive.huckleberry.art`,
   `mentorships-infra-huckleberry-drive.vercel.app`) to the canonical
   `https://mentorships.huckleberry.art/drive/...`, preserving the path. The
   redirect is host-scoped because Next.js scopes the proxy to `basePath`: it
   never sees `/` on the zone's own host, so the redirect cannot live in app
   code. `DRIVE_ZONE_URL` therefore **must** be a branch/deployment alias that
   is not one of those two hosts; `apps/platform/next.config.ts` fails the
   build if it is, because the rewrite and the redirect would loop.
4. Root-relative API calls are prefixed with `/drive` through
   `withDriveBasePath()` in `src/lib/drive-urls.ts`. `basePath` does not affect
   `fetch("/api/...")`.
5. `apps/platform/proxy.ts` lets `/drive/*` through untouched so platform auth,
   CSRF, and rate limits do not intercept the zone.
6. `apps/huckleberry-drive/src/proxy.ts` is the Next 16 proxy file (renamed
   from the root `middleware.ts`). Clerk's `clerkMiddleware()` must live in
   `src/proxy.ts` for an app that uses `src/app`; the previous root-level file
   was never loaded, which is why Drive's protected pages 404'd.

## Environment variables (names only)

Drive project:

| Variable | Purpose |
|---|---|
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Platform Clerk instance publishable key |
| `CLERK_SECRET_KEY` | Platform Clerk instance secret key |
| `NEXT_PUBLIC_CLERK_DOMAIN` / `CLERK_JWT_ISSUER_DOMAIN` | Platform instance frontend API domain |
| `NEXT_PUBLIC_DRIVE_CANONICAL_ORIGIN` | Origin that hosts `/drive` |
| `NEXT_PUBLIC_DRIVE_BASE_URL` | Optional absolute zone base URL (defaults to `${origin}/drive`) |

Platform project:

| Variable | Purpose |
|---|---|
| `DRIVE_ZONE_URL` | Drive **branch/deployment** alias used by the rewrite (no trailing slash). Must not be `drive.huckleberry.art` or `mentorships-infra-huckleberry-drive.vercel.app` — those redirect to `/drive`. |

Never commit values. Publishable keys are public but are still referenced by
name in PRs and docs.

## Verification on a preview deployment

1. Set `DRIVE_ZONE_URL` on the platform Preview environment to the Drive branch
   alias.
2. Set `NEXT_PUBLIC_DRIVE_CANONICAL_ORIGIN` on the Drive Preview environment to
   the platform branch alias.
3. Sign in once on the platform preview, open `/drive` — no second sign-in.
4. Sign out from `/drive` — the platform session ends.
5. Open the Drive deployment URL directly — it 308s to the platform
   `<origin>/drive`.

## Staging (follow-up, not in this change)

Staging has its own Clerk instance (`pk_test_`) and Convex deployment. To mount
`staging.mentorships.huckleberry.art/drive`:

1. Provision a staging deployment of Drive (a `staging` custom environment, or
   a dedicated Vercel project) using the **same** Clerk instance as
   `staging.mentorships.huckleberry.art`.
2. Set `DRIVE_ZONE_URL` in the platform `staging` environment to that
   deployment.
3. Repeat the preview verification above against `staging.`.

Until then the staging build leaves `DRIVE_ZONE_URL` unset and `/drive` is not
mounted there.

## Clerk key swap (operator)

**Project:** `mentorships-infra-huckleberry-drive`. **Scope:** Preview first;
Production only in the cutover window. Values are never committed or pasted
into chat.

Set on the Drive project in the matching environment, copying from
`mentorships-infra-platform`:

- `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`
- `CLERK_SECRET_KEY` (operator only)
- `CLERK_JWT_ISSUER_DOMAIN`
- `CLERK_FRONTEND_API_URL` (Preview; platform Preview frontend API URL)
- `NEXT_PUBLIC_CLERK_DOMAIN` (legacy; platform frontend API host)

Then redeploy the Drive deployment in that environment.

**Preview caveat:** platform Preview currently uses the **development** Clerk
instance (`major-sparrow-1`). Migrated production accounts do not exist in that
instance, so Preview can prove the mount and the shared-session mechanics with
a development test account, but it cannot show a migrated production user's
files. Migrated-data verification belongs to Production, or to a separate
preview pass that deliberately uses the **production** keys (which would not
share a session with platform Preview).

## Invitations after the swap

Drive invitations are created in whichever Clerk instance Drive uses. After the
swap that is the platform instance, so the platform Clerk webhook
(`apps/platform/app/api/webhooks/clerk`) must accept the pending
`hdInvitations` row when the invited person is created. The route now calls
`acceptHdInvitationFromClerk` for `instructor`, `admin`, and `video_editor`
signups. It is inert until `CONVEX_WEBHOOK_SECRET` is set on the platform
project (same value the Convex deployment verifies); a failure is logged and
does not fail platform user creation.

## Account inventory

Drive's development-instance users were compared by email with the platform
production instance. Exact matches, Drive-only users, and aliases are tracked
**privately in Linear HUC-205** (no account emails in this public repo).

Current state (2026-12-10): all 10 Drive accounts have a disposition — five
exact-email merges, one identity merge, and four migrations. The four migrated
platform accounts exist and their Convex `users` rows are dual-linked
(`userId` = the stable Drive data key, `clerkId` = the new platform Clerk id).
No old Drive Clerk user was deleted; the old instance is the rollback source.
