# Deployment Guidance

This repo is a monorepo with multiple apps:
- apps/web
- apps/platform
- apps/huckleberry-drive
- apps/marketing

## CI (GitHub Actions)

- CI builds only the apps affected by a PR using a paths filter.
- Marketing build is optional (non-blocking) to reduce noise.

## Vercel Ignored Build Step

Live app projects (`mentorships-infra-platform`, `mentorships-infra-marketing`, and
`mentorships-infra-huckleberry-drive`) set `ignoreCommand` in their `vercel.json` to
`bash ../../scripts/vercel-ignore-md-only.sh`:

- Preview deployments on non-`main`/non-`staging` branches are canceled only when
  every changed file ends with `.md` (`**/*.md`).
- Production, custom `staging`, `main`, and `staging` branch deployments always build.
- Missing/ambiguous Git data, shallow-clone limits, empty diffs, and any non-Markdown
  change fail open by continuing the build.
- `mentorships-infra-huckleberry-drive-staging` keeps its existing "build only the
  `staging` branch" rule inside the script because a repo-level `ignoreCommand`
  overrides project-level Ignored Build Step settings.

The older `scripts/ignored-build-step.sh` script remains available for folder-based
project-level builds:

Configure per-project in Vercel → Settings → Build & Deployment → Ignored Build Step.

Use the `scripts/ignored-build-step.sh` script to skip builds when no relevant files changed:

1. Enable System Environment Variables (so `VERCEL_GIT_PREVIOUS_SHA` is available).
2. Set Ignored Build Step to run: `scripts/ignored-build-step.sh`
3. Provide `FOLDERS` env var per project:
   - Web: `FOLDERS="apps/web packages convex"`
   - Platform: `FOLDERS="apps/platform packages convex"`
   - Huckleberry Drive: `FOLDERS="apps/huckleberry-drive packages convex"`
   - Marketing: `FOLDERS="apps/marketing packages"`

Behavior:
- If any changed file is inside one of the specified folders, the script exits `1` (build continues).
- Otherwise it exits `0` and Vercel cancels the build.

## Notes

- For PRs that touch shared `packages/` or `convex/` code, both Web and Platform should build.
- Keep PRs scoped to one app when possible to reduce cross-app build triggers.
