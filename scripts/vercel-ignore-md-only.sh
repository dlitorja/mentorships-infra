#!/usr/bin/env bash
set -euo pipefail

# Vercel repo-level ignoreCommand for live apps (Step 175).
#
# Contract: exit 0 cancels the build; exit 1 continues the build.
# Skip only preview deployments whose changed files are all Markdown (*.md).
# Production, custom staging, main, and staging branch deployments always
# build. Missing/ambiguous Git data fails open (builds).
#
# `mentorships-infra-huckleberry-drive-staging` has a project-level Ignored
# Build Step that builds only the `staging` branch. A repo-level ignoreCommand
# overrides project-level settings, so preserve that exact rule for that
# project.

DRIVE_STAGING_PROJECT_ID="prj_GVuxCAmsrsWbJzPsl3r7sAAx4Cwo"
project_id="${VERCEL_PROJECT_ID:-}"
commit_ref="${VERCEL_GIT_COMMIT_REF:-}"
vercel_env="${VERCEL_ENV:-}"
target_env="${VERCEL_TARGET_ENV:-$vercel_env}"

if [ "$project_id" = "$DRIVE_STAGING_PROJECT_ID" ]; then
  if [ "$commit_ref" = "staging" ]; then
    echo "mentorships-infra-huckleberry-drive-staging: building staging branch"
    exit 1
  fi
  echo "mentorships-infra-huckleberry-drive-staging: ignoring non-staging ref"
  exit 0
fi

if [ "$vercel_env" != "preview" ] ||
  [ "$target_env" = "production" ] ||
  [ "$target_env" = "staging" ] ||
  [ "$commit_ref" = "main" ] ||
  [ "$commit_ref" = "staging" ]; then
  echo "Not an eligible preview deployment; building"
  exit 1
fi

prev_sha="${VERCEL_GIT_PREVIOUS_SHA:-}"
curr_sha="${VERCEL_GIT_COMMIT_SHA:-}"
if [ -z "$prev_sha" ] || [ -z "$curr_sha" ]; then
  echo "Missing VERCEL_GIT_PREVIOUS_SHA or VERCEL_GIT_COMMIT_SHA; building"
  exit 1
fi

if ! git cat-file -e "${prev_sha}^{commit}" 2>/dev/null ||
  ! git cat-file -e "${curr_sha}^{commit}" 2>/dev/null; then
  echo "Previous or current commit unavailable in shallow clone; building"
  exit 1
fi

changed_files="$(git -c core.quotePath=false diff --name-only --no-renames "$prev_sha" "$curr_sha")" || {
  echo "git diff failed; building"
  exit 1
}
if [ -z "$changed_files" ]; then
  echo "No changed files detected between known commits; building"
  exit 1
fi

while IFS= read -r changed_file; do
  case "$changed_file" in
    *.md) ;;
    *)
      echo "Non-Markdown change detected ($changed_file); building"
      exit 1
      ;;
  esac
done <<< "$changed_files"

echo "All changed files are Markdown; ignoring preview build"
exit 0
