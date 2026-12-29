<!-- PULL REQUEST MERGE POLICY -->
# Pull Request Merge Policy (CRITICAL)

**Prefer both Greptile and CodeRabbit to review and approve a pull request before merge; require approval from at least one.**

- Aim: `Greptile Review` should be visible and have approved the PR before merging; `CodeRabbit` is supplementary and should also be visible when available.
- Minimum: **either Greptile or the Claude Code fallback reviewer** must have reviewed the current head SHA. Greptile is primary; Claude Code (`Claude Review`) is the fallback when Greptile is unavailable. `Review Gate` enforces this either-reviewer contract; see `docs/runbooks/review-gate.md`.
- If a review raises actionable issues (P1/P2 from Greptile, or actionable comments from CodeRabbit), fix them and re-run the check before merging.
- **A green check is not a clean review.** `Greptile Review` can conclude `success` while the same review has posted P1/P2 **inline comments** — that happened on PR #1018 (green check, two P1s merged past). Before merging, read the review bodies *and* the inline comments, not just `gh pr checks`:
  - `gh pr view <n> --json reviews --jq '.reviews[] | {author: .author.login, state, body}'`
  - `gh api repos/{owner}/{repo}/pulls/<n>/comments --jq '.[] | "\(.user.login) \(.path):\(.line // .original_line)\n\(.body)"'`
  - Check the latest head commit specifically: a comment on an older commit (`original_commit_id`) may already be fixed, and a fix is not reviewed until the bot re-runs on the new head. Ping `@greptileai` if no check run exists for the head.
  - The same applies to `Vercel Agent Review`: its check goes `neutral` when it has suggestions, which is not a failure and will not block a merge.
- If CodeRabbit is unavailable (e.g., the bot posts a "skip review" notice because the repo has fewer than 10 stars), skip it and rely on Greptile alone.
- If Greptile is unavailable for any reason, the `Claude Review` fallback may satisfy the gate on the current head SHA. If both are down, use the documented emergency bypass in `docs/runbooks/review-gate.md` (PR comment with a reason, incident link, head SHA, approver, follow-up plan, plus `no-greptile`/`skip-greptile`). Do not silently relax branch protection.
- Do not rely on local-only verification; at least one bot review must be visible in GitHub.
- If neither bot has responded AND the user explicitly asks to skip or override these checks, confirm the instruction before proceeding.
- **Enforcement is `Review Gate`** (`.github/workflows/review-gate.yml`), not the raw `Greptile Review` status. The gate passes when every changed path is in Greptile's own `ignorePatterns` (markdown, lockfiles, build output), when `no-greptile` / `skip-greptile` is applied, and otherwise requires a green `Greptile Review` from Greptile's GitHub App on the head commit. This exists because those ignored paths never get a Greptile status, so requiring its check directly blocked every documentation PR. See `docs/greptile-cost-policy.md`.

<!-- NAMING CONVENTIONS - CRITICAL -->
# Naming Conventions: NEVER use mentor/mentee

**ABSOLUTE RULE: The words "mentor" and "mentee" are FORBIDDEN in code.**

- Use `instructor` instead of `mentor`
- Use `student` instead of `mentee`
- The ONLY exception is the word "mentorships" in UI copy/text

**If you see mentor/mentee in code, DELETE IT and rebuild with instructor/student. I don't care what breaks.**

Convex is the source of truth for instructor data (profile, tokens, inventory).
Supabase/Postgres should NOT be used for instructor data in apps/platform and apps/web.

<!-- CLERK ID DISPLAY CONVENTION -->
# Clerk User ID Display Convention

Clerk user IDs (e.g. `user_3KKDorF19kh4Lpwh9Ot5cewqhbT`) are
administrative identifiers. They are not meaningful to instructors or
students and should NEVER be the primary identifier users see.

## Always

- Show email or full name as the headline / primary identifier in any
  user-facing UI (instructor dashboard, student dashboard, settings,
  roster tables, archived-history cards, etc.).
- If a Clerk id must be visible (data repair, support diagnostics,
  cross-app reconciliation), render it as SECONDARY info:
  - small font (`text-xs` or smaller),
  - subdued colour (`text-muted-foreground`, often `/70` or `/80`
    alpha so it reads as a footnote rather than a label),
  - mono (`font-mono`) so it parses cleanly when copy-pasted,
  - included verbatim (truncation is fine, but never overwrite any
    prefix with stars or "…" beyond a few chars),
  - and ideally behind a disclosure if the row is crowded.
- "Account ID" / "Clerk id" labels on user-facing surfaces must read
  as a footnote ("Account ID (for support requests)" beats "User ID"
  as a label) so users do not mistake the id for something they should
  share in normal product flows.

## Never

- Use `<ClerkUserIdCell />` (or any Clerk-id-as-primary widget — pill
  styling, copy + dashboard link buttons) in non-admin surfaces.
  That component is intended for admin tables and audit logs where
  the Clerk id IS the canonical identifier.
- Fall back to a raw Clerk id as the displayed primary identifier in a
  user-facing row. When email and name are both empty, render a
  human placeholder such as "Unnamed student" or "Student (no name
  on file)" — never `user_3K…`.

## Operational Policy: Assistants run CLIs

We prefer automating ops via CLI tools instead of asking humans to run them manually.

- Database migrations and queries: use Supabase CLI with committed SQL files under `packages/db/drizzle/`
  - Apply: `supabase db query --linked -f <path-to-sql>`
- One-off data fixes/backfills: prefer committed SQL; only use scripts when logic can’t be expressed deterministically in SQL
- GitHub PRs: use `gh` CLI to create and manage pull requests
- Long-running jobs: use Trigger.dev tasks (`@trigger.dev/sdk`), but prefer SQL where safe and deterministic

### Trigger.dev deploys

`trigger.config.ts` uses `syncEnvVars` to push env vars into the Trigger.dev project at deploy time. The extension defaults to `override: true`, which means a deploy from a machine WITHOUT a secret in its local `.env` would overwrite the production secret in the Trigger.dev project with an empty string. The config guards against this by only emitting a row when the local process.env value is non-empty. Safe public defaults (B2 bucket name, region, download host) are still emitted.

**Reserved-prefix block:** Trigger.dev's `syncEnvVars` silently strips any env var whose name starts with `TRIGGER_` (it's reserved for the platform's own runtime). See `node_modules/@trigger.dev/build/dist/esm/extensions/core/syncEnvVars.js` (`UNSYNCABLE_ENV_VARS_PREFIXES = ["TRIGGER_"]`). If you need to sync an env var consumed by a Trigger task, give it a name that does **not** start with `TRIGGER_` (e.g. `CONVEX_TRIGGER_CALLBACK_SECRET` rather than `TRIGGER_CONVEX_CALLBACK_SECRET`). There is also no CLI `env set` command; the only way to populate a var that bypasses the prefix filter is to set it in the Trigger.dev dashboard by hand, which is why this rename exists.

When deploying:
- CI deploys must have all required secrets (`CONVEX_HTTP_KEY`, `B2_KEY_ID`, `B2_APPLICATION_KEY`, `B2_ENDPOINT`, `DAILY_API_KEY`, `RESEND_API_KEY`, `CONVEX_TRIGGER_CALLBACK_SECRET`, etc.) in the deploy environment.
- Local deploys from a developer machine will only push the secrets that are present in their `.env.local`. Production secrets are not overwritten by missing local values.
- **`NEXT_PUBLIC_URL` is validated, not passed through.** It is the base for every link in every email a task sends, and the CLI loads `.env.local` into `process.env` before deploying — so a deploy from a checkout whose `.env.local` is the redacted template pushed `NEXT_PUBLIC_URL="[SENSITIVE]"` into production and every email shipped `[SENSITIVE]/auth-redirect?…` (unclickable in every mail client). `syncEnvVars` now skips any value that is not an absolute http(s) URL (warning + dashboard value kept), and `getBaseUrl()` in `packages/emails/src/send.ts` throws rather than returning an unusable base, so a bad value fails the sending task loudly instead of emailing a dead link. Validation lives in `packages/emails/src/base-url.ts`.
- To validate a deploy without actually deploying: `npx trigger.dev@4.9.7 deploy --dry-run` (must match the installed `@trigger.dev/sdk` version, pinned exactly in `package.json`).
- Staging-first deploy procedure, the short-lived deploy key, and the env-sync guardrails live in `docs/runbooks/trigger-deploy.md`. `trigger deploy` defaults to **prod** when no key/env is supplied, so always pass `--env staging` for the first deploy.

Required env vars for the recording pipeline tasks (`transfer-daily-recording-to-b2`, `send-recording-retention-warning-page`):
- `NEXT_PUBLIC_CONVEX_URL` (Convex deployment URL)
- `CONVEX_HTTP_KEY` (Convex HTTP key)
- `B2_KEY_ID`, `B2_APPLICATION_KEY`, `B2_ENDPOINT`, `B2_BUCKET_NAME`, `B2_REGION`, `B2_DOWNLOAD_HOST`
- `DAILY_API_KEY` (only for the transfer task)
- `RESEND_API_KEY`, `EMAIL_FROM` (only for the warning task)
- `CONVEX_TRIGGER_CALLBACK_SECRET` (only for the transfer task callback)


This repo’s DB changes follow widen-migrate-narrow using Supabase CLI. Assistants will:
1. Commit SQL migrations or backfill scripts
2. Apply them to the linked Supabase project with the CLI
3. Open a PR with a summary and verification steps

## Dependency and CLI Version Checks

When working on a feature that depends on a specific tool or SDK, check whether the repo is on a recent version and whether the latest release adds useful features or fixes. Do not upgrade blindly, but do surface outdated versions to the user when relevant.

Common commands to check versions:

```bash
# Installed workspace packages
pnpm ls -r --depth=0 | grep -E "inngest|clerk|convex|supabase|@trigger|@clerk|@supabase"

# Latest published versions
npm view inngest version
npm view inngest-cli version
npm view @clerk/nextjs version
npm view convex version
npm view @supabase/supabase-js version
npm view @trigger.dev/sdk version
npm view @trigger.dev/build version
npm view @trigger.dev/cli version
```

Current known version snapshots (verify before relying on these):

| Package / Tool | Current project version | Latest known | Notes |
| --- | --- | --- | --- |
| `node` | `24.24.0` (`.nvmrc`) | `24.24.0` | Pinned via `.nvmrc`; CI uses `actions/setup-node` with `node-version-file`. Apps declare `engines.node: ^24.0.0` so Vercel pins explicitly. `apps/edge-functions` is Workers-only and not pinned. |
| `inngest` (platform) | `^4.14.0` | `4.14.0` | Latest as of last check. |
| `inngest` (web) | `^3.54.0` | `4.14.0` | Legacy; upgrade to v4 is a separate initiative. |
| `inngest-cli` | `^1.40.0` | `1.40.0` | Latest as of last check. |
| `@clerk/nextjs` (platform) | `^7.3.4` | `7.6.4` | Newer patch/minor available. |
| `@clerk/nextjs` (web) | `^6.36.5` | `7.6.4` | Major version behind; upgrade separately. |
| `convex` | `^1.52.0` | `1.52.0` | Aligned across root, `apps/platform`, `apps/marketing`, `apps/huckleberry-drive`; triggering pin `convex@1.52.0` in `trigger.config.ts` / backup fallback; staging soak only (not promoted to production). |
| `@supabase/supabase-js` | `^2.81.1` | `2.111.0` | Minor update available. |
| `@trigger.dev/sdk` | `4.9.7` | `4.9.7` | Pinned exactly. 4.9.6 shipped the Node.js December 2026 security releases (Node 24.24.0 on `node-24`); 4.9.7 closes a build-variable permission loophole and requires CLI Node.js >= 22.22. Keep the OTEL log exporter matched to core (`0.219.0`). |
| `@trigger.dev/build` | `4.9.7` | `4.9.7` | Pinned exactly; keep in lockstep with the SDK. |
| `trigger.dev` CLI | not installed | `4.9.7` | Run via `npx trigger.dev@4.9.7`. `@trigger.dev/cli@3.3.12` is the legacy package and is not used. Deploy-only auth keys are short-lived; see `docs/runbooks/trigger-deploy.md`. |

When an upgrade is needed:
1. Update the relevant `package.json`.
2. Run `pnpm install`.
3. Run typecheck, lint, and build for affected apps.
4. Run tests (unit and Convex) for affected code.
5. Update this table if the upgrade is merged.

## Greptile Code Review

Greptile provides AI code reviews with full codebase context. The GitHub App is already installed and reviews every PR automatically — comments land within ~3 minutes of the push. That is the **only** Greptile check we run; we do not run the `greptile` CLI locally before opening a PR (the per-PR cost of the GitHub App is already paid once, and a local pre-check duplicates it).

Approval is gated on the GitHub App review posting a green check, per the Pull Request Merge Policy at the top of this file.

## Engineering Quality Policy

Always prefer sound, durable engineering solutions over band-aids or temporary fixes.

- Do not disable type-checking, linting, or build checks to "get it green." Fix the root cause.
- Avoid temporary casts like `any`, ignoring errors, or selectively excluding files from builds. Use correct typings and update codegen when schemas change.
- Follow widen–migrate–narrow for schema changes; backfill first, then remove legacy paths only after verification.
- Keep CI deterministic: refresh codegen for Convex or other generated types whenever schemas change, and fail fast if generated artifacts are outdated.
- Prefer server-side filtering and validation to avoid leaking hidden/sensitive data to clients.
- Keep changes minimal but correct; do not introduce partial fixes that increase technical debt.

## Convex CLI Safety and Schema-Change Tooling (convex >= 1.48)

The workspace resolves a single `convex` version (see the version table above), enforced in CI
by `scripts/check-convex-version.mjs`. Three rules follow from the 1.47–1.50 releases.

### 1. Never run anonymous / agent mode below 1.48

`convex@1.32.0–1.47.x` is affected by two advisories that are fixed in 1.48.0:

- [`GHSA-qw8j-4xj7-6f28`](https://github.com/convex/convex-backend/security/advisories/GHSA-qw8j-4xj7-6f28)
  (High): a malicious site visited while `npx convex dev` runs in **anonymous mode**
  (`CONVEX_AGENT_MODE=anonymous`) can run arbitrary code on the developer's machine.
- [`GHSA-9mw5-7p28-rvv4`](https://github.com/convex/convex-backend/security/advisories/GHSA-9mw5-7p28-rvv4)
  (Moderate): a checkout whose local-deployment settings someone else controls can run code
  or delete files when the CLI is invoked.

CI is not exposed: it uses `CONVEX_DEPLOY_KEY` against cloud deployments and never anonymous
mode. Local checkouts are exposed, and the agent skills under `.agents/skills/` and
`.claude/skills/` (gitignored, generated by `npx convex ai-files install`) recommend
`CONVEX_AGENT_MODE=anonymous npx convex dev --once`. Check the version first:

```bash
node -e "console.log(require('convex/package.json').version)"   # must be >= 1.48.0
```

**Worktrees and long-lived branches keep their own `node_modules` and are not upgraded by a
merge.** `pnpm install` alone does not help a branch whose lockfile still pins an older
version — rebase onto `main` first, then install:

```bash
git -C <worktree> fetch origin
git -C <worktree> rebase origin/main
(cd <worktree> && pnpm install)
```

Do not do that in a worktree another session is using; see "Parallel Session Collision
Prevention" and ask that session to commit or rebase first.

### 2. Use staged validators for large-table schema changes

`convex@1.47+` supports `.staged()` on `defineTable`, which validates a proposed document
shape in the background instead of blocking `convex deploy` on a full table scan. This is the
tool for the **widen** step of widen–migrate–narrow when the table is not small:

```ts
defineTable({ /* current shape */ }).staged({
  newField: v.optional(v.string()),
  legacyField: undefined, // set a field to undefined to remove it
})
```

The deploy reports `validating` → `validated`; then the change moves into `defineTable` and
deploys without rescanning. Indexes have had the equivalent since 1.26 — pass
`{ fields: [...], staged: true }` and the index backfills in the background, unusable until
the flag is removed.

Use it for any validator or index change on a large table. Current candidates: `sessions`,
`workspaceMessages`, `workspaceAuditLogs`, `auditLogs`, `storageLedger`.
`convex/schema.ts` already records the threshold for `workspaces` (~50k rows). Adding an
index to a large table without `staged: true` now triggers a confirmation prompt during
deploy — see the comment in `.github/workflows/convex-deploy.yml`.

### 3. Environment variables: names by default

`npx convex env list` prints names only when it detects an agent (`AI_AGENT`, `CLAUDECODE`,
…); values require `--include-values`. Never add `--include-values` to a command whose output
lands in a transcript, log, or PR body, and read a single value with
`npx convex env get <NAME>` only when the task requires it. This is the CLI half of the Secret
Protection Policy below.

### 4. Storage in mutations (1.48)

`ctx.storage.get()` and `ctx.storage.store()` are now available in mutations and count toward
the transaction limits; `delete()` has been mutation-legal for longer. Prefer a mutation over
an action when the work is a bounded blob read/write plus a ledger update in the same table —
it makes the pair atomic. Keep actions for outbound network I/O (B2/Daily/Resend) and for
large blobs that would blow the transaction limits.

## Secret Protection Policy (CRITICAL)

**NEVER expose secrets in PR bodies, commit messages, comments, or documentation.**

When documenting environment variables or configuration that includes secrets:
- ALWAYS use placeholders like `<VALUE>` or `<COPY_FROM_APP_X>`
- NEVER copy actual secret values from `.env.local`, `.env.production`, or similar files
- NEVER include real API keys, tokens, or passwords in any text output

### What is a secret:
- API keys (Clerk, Convex, Stripe, Resend, Backblaze B2, etc.)
- Database connection strings
- JWT tokens or session secrets
- OAuth credentials
- Any string that starts with `sk_`, `pk_`, `key_`, `token_`, `secret_`, or resembles a UUID/base64 key

### If you accidentally expose a secret:
1. Immediately inform the user with the exact secret value
2. Recommend revocation/rotation steps
3. Update any public text to use placeholders

### Example correct documentation:
```env
# CORRECT - uses placeholder
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=<COPY_FROM_APPS_PLATFORM>
```

### Example incorrect documentation (NEVER DO THIS):
```env
# WRONG - real secret exposed
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_bWFqb3Itc3BhcnJvdy0xLmNsZXJrLmFjY291bnRzLmRldiQ
```

<!-- CLERK POLICY - DO NOT TOUCH -->
# Clerk Changes Policy (Do Not Touch)

- Do NOT modify Clerk configuration or code anywhere unless the user explicitly asks you to.
- This prohibition applies to all apps (platform, web, marketing, home, huckleberry-drive) and any shared packages.
- Do not add, remove, or change any of the following without explicit user approval:
  - `ClerkProvider` props (e.g. `domainUrl`, `proxyUrl`, `clerkJSVersion`, `clerkJSUrl`, UI-related props)
  - Environment variables related to Clerk (e.g. `NEXT_PUBLIC_CLERK_*`, `CLERK_*`)
  - Any dashboard-domain or proxy wiring in code
- If you believe a Clerk change is necessary to fix a build or runtime issue: stop, report the exact error, and wait for explicit permission before acting.

# Clerk CLI Operations

Use the Clerk CLI for read-only or debugging operations instead of hand-rolling `curl` against the Clerk Backend API. This is allowed under the operational policy and does **not** violate the "Do Not Touch" policy above as long as you only inspect or impersonate, not modify instance config or code.

## CLI version and setup

- `clerk` is installed via `npx` / `pnpm dlx` as needed; prefer the latest version.
- Always start a session with `clerk doctor --json` to verify auth, project link, and keys.
- The CLI 2.0+ adds `clerk webhooks`, `clerk impersonate`, and `clerk mcp`. `clerk skill install` was removed in 2.0.

## Common read/debug commands

```bash
# Health check
clerk doctor --json

# List users and find one by email
clerk users list
clerk users list --email-address alice@example.com

# Inspect a user, sessions, and orgs
clerk api /users/user_abc123
clerk api '/sessions?user_id=user_abc123&status=active'
clerk api /organizations/org_abc123/memberships
```

> **Note:** `clerk env pull` writes Clerk keys into local `.env*` files. That is prohibited by the Clerk Changes Policy without explicit user approval. Do not run it unless the user explicitly asks for it.

## Impersonation (for debugging)

```bash
# Open a browser signed in as a specific user
clerk impersonate user_abc123 --open

# Or print the sign-in URL without opening a browser
clerk impersonate alice@example.com --print

# Revoke an active/pending impersonation token
clerk impersonate revoke act_abc123
```

- Prefer dev/staging instances for impersonation.
- Use `--instance prod` only when the issue is production-specific.
- Impersonation creates an auditable actor token; do not share the sign-in URL.

## MCP server

The Clerk MCP server can be installed for local AI editors:

```bash
clerk mcp install --all
```

This exposes Clerk operations to Cursor, VS Code, and OpenCode agents so you can inspect users, sessions, and webhooks through the CLI rather than asking a human to check the Clerk dashboard.

## Important limits

- **Read-only by default**: never run a mutating `clerk api` or `clerk config` call without first doing a `--dry-run` and then getting explicit user approval to execute it.
- **Do not modify instance config** (`clerk config patch`, `clerk config put`) without explicit user approval.
- **Do not change Clerk code or env vars**; this section is for inspection and debugging only. Use `clerk env pull` only when the user explicitly approves it.
- **Do not create, update, or delete users, orgs, sessions, or memberships** via the Clerk CLI unless the user explicitly asks for it.

# Linear (Project Management)

Linear is used in this repo for **post-merge operational risk** — the things that live outside the PR/commit lifecycle. It is **not** a general planning system. If the work is a feature, a bug, or a refactor, it goes in a PR. Linear tracks what happens *after* the PR merges.

## CLI wrapper (use this, not raw MCP)

Opencode's Linear MCP server (see "MCP server" below) is connected but its 65 tools are NOT loaded into the agent's available tool list. The OAuth token works — it's just that opencode doesn't expose the tools to the model.

To work around this without burning personal API keys each session, use `scripts/linear-cli.mjs`. The wrapper:

- Reads the OAuth access token from opencode's MCP auth cache (`~/.local/share/opencode/mcp-auth.json` or `~/.config/opencode/...`). Token refreshes automatically; **no manual key rotation needed.**
- Initializes a session with the Linear MCP server and calls tools by name.
- Falls back to `LINEAR_API_KEY` env var if the cache is missing.
- Wraps `list_teams`, `list_issues`, `get_issue`, `save_issue`, `save_comment`, etc. as subcommands.

```bash
node scripts/linear-cli.mjs teams
node scripts/linear-cli.mjs issues --team HUC --limit 20
node scripts/linear-cli.mjs issue HUC-12
node scripts/linear-cli.mjs update-issue HUC-12 --state Done
node scripts/linear-cli.mjs add-comment HUC-12 --body "Fixed in PR #838."
node scripts/linear-cli.mjs create-issue --team HUC --title "..." --description "..."
```

Set `LINEAR_CLI_VERBOSE=1` to print which auth source was used. Set `LINEAR_CLI_DEBUG=1` to dump full error stacks.

If neither the MCP cache nor `LINEAR_API_KEY` is available, the wrapper errors with a clear instruction to run `opencode mcp auth linear` (one-time browser approval, ~30 seconds). After that initial setup, the wrapper works across all future sessions without further intervention.

## MCP server (reference)

The workspace `opencode.json` registers a remote MCP server:

```json
"linear": {
  "type": "remote",
  "url": "https://mcp.linear.app/mcp",
  "enabled": true,
  "oauth": {}
}
```

OAuth is handled by opencode on first use — the agent calls a tool, opencode opens a browser window for the user to approve, and the resulting token is reused across sessions.

**Why we don't rely on the MCP server directly:** opencode currently advertises the Linear MCP as "✓ connected (OAuth)" but does NOT load its 65 tools into the agent's available tool list (Cloudflare MCPs load fine; Linear doesn't). The MCP server itself is functional — `scripts/linear-cli.mjs` proves it. The issue is in opencode's tool-registration path. Until that's fixed, use the CLI wrapper.

**Read-only mode** is available at `https://mcp.linear.app/mcp/readonly` (use if operator only wants browse, not write).

## When to use Linear

Create or update issues for:

- **Post-merge verification** — the T1–T5 smoke-test pattern from a 4-PR arc. See `docs/post-merge/instructor-profiles-consolidation.md` for the canonical example.
- **Production monitoring windows** — 24h / 48h check-ins after a high-risk merge.
- **Cross-PR housekeeping** — small follow-ups that don't warrant their own PR (e.g. "Update plan doc line 225", "Archive acceptance JSON").
- **Deferred-but-tracked work** — only when there is a clear owner AND a target date. Issues without both rot fast.
- **Multi-PR arc tracking** — when a feature spans 3+ PRs, create a Linear Project to host the verification issues rather than a `HANDOFF.md`.

Move issues through `In Progress` → `Done` as work completes. Linear's GitHub integration auto-links issues to PRs via branch name / PR title (`HUC-12` in branch `chore/fix-huc-12`).

## When NOT to use Linear

- Code review feedback (Greptile / CodeRabbit — stays on the PR).
- Commit messages, PR descriptions (the commit/PR is the artifact).
- Features, bug fixes, refactors (use a PR).
- Anything completable in the current session.
- Roadmap items with no owner. They will rot; the doc alone is fine.

## Post-merge verification convention

A PR that introduces risky, hard-to-revert, or cross-app changes SHOULD have a corresponding verification issue in Linear. This is a **manual agent step at PR open time** — no CI automation.

The trigger is broader than just schema changes: anything that warrants an explicit Phase-1 verification window on prod. Specifically, file an issue if the PR does any of the following:

- Modifies `convex/schema.ts` (schema drops / renames are the highest-blast-radius PR type and have caught us before — see `INSTRUCTOR_PROFILES_CONSOLIDATION_PLAN.md` for the 4-PR arc that prompted this convention).
- Touches auth, permission, or role-gate logic in any app (e.g. `requireRoleForApi`, `isAdminUser`, `getMyRole`, bootstrap paths, service-key checks).
- Changes a Trigger.dev or Inngest task that talks to a long-lived production deployment (recording transfer, email send, daily call pipeline, payment webhook handler).
- Alters a public Convex query or mutation consumed by more than one app (e.g. orders, users, bookings — anything in `convex/` whose change in shape or behavior ripples into multiple apps).
- Touches a CI workflow that gates a deploy (`.github/workflows/*.yml`).

Files under `convex/_generated/` regenerate on every `convex deploy`, including routine codegen (new queries, env var types). Treat `_generated/` diffs as codegen artifacts unless `convex/schema.ts` is also changed in the same PR.

When opening such a PR, the agent:

1. Ensures the `schema-change` label exists in the team (idempotent create — purple `#a855f7`). Add additional labels as appropriate (`auth-change`, `workflow-change`, etc.) — same idempotent-create pattern.
2. Creates a verification issue:
   - Title: `Verify "<change summary>" on prod`
   - Project: `Schema Changes` (create once, idempotent, blue `#3b82f6`) — if no project fits, leave the issue without one; the `schema-change` label is what identifies it.
   - Labels: `schema-change` (always), plus any category-specific label; `verification`; `prod`.
   - State: `Backlog` initially; move to `In Progress` once the PR merges.
   - Description: Phase 1 smoke tests appropriate to the change. For schema: T1–T5 from the instructorProfiles arc (confirm schema deployed, exercise the affected read path, exercise the affected write path on every app that writes the table). For auth/role changes: exercise every code path that uses the new gate (admin API routes, public queries, service-key paths) with at least one user at each role; verify the linked-row update works when an admin has multiple `users` rows sharing one `clerkId`; verify the bootstrap path inserts exactly one row. For workflow changes: confirm the workflow ran end-to-end against prod (or the closest preview) and that downstream callbacks fired.
3. Adds `Refs HUC-XX` to the PR description (auto-link via Linear's GitHub integration). **Use `Refs`, not `Fixes`** — `Fixes` auto-closes the issue when the PR merges, but the verification work is meant to happen *after* the merge.

This convention exists because the highest-blast-radius PR types in this repo (schema drops, auth-gate rewrites, cross-app behavior changes) need a real human verification window on prod before they can be considered done.

## HANDOFF.md vs Linear

- **`HANDOFF.md`** (e.g. `docs/post-merge/HANDOFF.md`) is reserved for genuine session-broken cases: a previous agent died mid-task, OAuth flow blocked, partial work that's hard to reconstruct from commit history alone. The instructorProfiles arc's handoff is the canonical example — the OAuth popup had to be authorized by the next session's operator, and the 9 verification tasks needed to be created. Treat the file as a **snapshot in time** — branch state and "Latest commit" references become stale on later merges by design; the file documents the state at the moment of interruption, not the current state.
- **Linear** is the canonical home for multi-PR arc tracking, post-merge verification, and any work that needs to survive across sessions or handoffs.

Going forward, **do not** write new `HANDOFF.md` files for multi-PR arcs — open a Linear Project instead. Reserve `HANDOFF.md` for the narrow set of cases where work was actually interrupted and reconstruction is hard.

## Reference

- Linear MCP server: <https://linear.app/docs/mcp.md>
- Linear Agent (bidirectional MCP): <https://linear.app/docs/connect-mcp-servers>
- GitHub PR ↔ Linear issue sync: configure in Linear workspace settings > GitHub
- Canonical example: `docs/post-merge/instructor-profiles-consolidation.md` (the 9-issue spec that produced the `Post-Merge Verification` project).

# Fly Sprites (Sandboxed Agent Execution)

[Fly Sprites](https://fly.io/sprites) are hardware-isolated Firecracker VMs (own kernel, dedicated CPU/RAM, own network namespace, persistent ext4 disk) that give the agent a fresh Linux computer — separate from the laptop that launched it. They are the recommended sandbox for risky, long-running, or parallel agent work that should not run on the operator's machine.

When the agent runs a Sprite, its code never touches the agent's host: every shell command, file write, and network request happens inside the VM. Sprites support whole-filesystem checkpoint/restore, optional network policy, durable storage that survives sleep, and a public URL on port 8080.

## MCP server

The workspace `opencode.json` registers Sprites as a local MCP server that invokes the pinned `mcp-remote` proxy from `node_modules` (matches the `resend-mcp` / `firecrawl-mcp` convention — `mcp-remote` is listed in `package.json` `devDependencies` and the lockfile, so `pnpm install` pins it):

```json
"sprites": {
  "type": "local",
  "command": ["node", "./node_modules/mcp-remote/dist/proxy.js", "https://sprites.dev/mcp"],
  "enabled": true
}
```

OAuth is handled on first use — call any `sprites_*` tool, opencode spawns the pinned `mcp-remote` proxy from `node_modules/mcp-remote/dist/proxy.js`, which opens a browser window for the operator to pick the Fly.io organization to scope the token to. The resulting token is cached for future sessions (same one-time flow as the Linear MCP).

**Default safety guards** (set by the hosted MCP server, configurable in your Fly.io org):

- Sprite name prefix `mcp-` — easy to spot and disassemble
- Cap of 5 concurrent Sprites per org
- Network policy default: unrestricted outbound; apply a policy to narrow egress

## When to use Sprites

**Default to a Sprite over a local opencode run whenever a task matches one of the patterns below.** Each pattern lists a typical cost, the velocity / reliability benefit, and why the spend pays for itself. Numbers assume `small-1x` (0.5 vCPU, 0.5 GB) unless noted; see [Cost awareness](#cost-awareness) for the rules that govern larger or recurring spends.

- **Risky or destructive work** — schema migrations, mass refactors, "rewrite X", "delete Y". Checkpoint the Sprite before, and on rollback **restore the Sprite AND roll back the external state** (database migration, deployed resource, etc.) — a Sprite restore only reverts the VM filesystem; it does not undo writes already applied to Convex, Supabase, B2, GitHub, or any other external system. **~$0.05–$0.50 per run.** A botched prod migration costs many engineer-hours of incident response; the sandbox spend pays for itself on the first near-miss.

- **Long-running agent jobs (multi-hour)** — Sprites idle for free and resume in <1 s after the operator returns. **~$0.04/hr; a 4 h sweep is ~$0.16.** Pays for itself the first time you don't lose hours of agent work to laptop sleep or tab refresh.

- **Reproducible / env-heavy setups** — install packages once; the env is checkpointed with the code, so the next run starts from the same state. Pays for itself by eliminating "works on my machine" debugging cycles and re-install rounds.

- **Parallel / fan-out** — up to 5 concurrent Sprites per org. A 5-branch CI sweep that would take 5 sequential hours collapses to ~1 hour. **~$0.20 per 5-batch run** vs. the wall-clock savings of parallel developer time.

- **Public URL hosting for agent-generated apps** — listen on port 8080 and the hostnames stay reachable while the agent is elsewhere. Useful for sharing preview URLs with reviewers. See [Cost awareness](#cost-awareness) before leaving a preview up across sessions.

- **Untrusted or unproven input** — user-supplied code, AI-generated commands, anything with prompt-injection risk. The sprite's isolation is the entire point. The cost is a few cents and it unlocks tasks you couldn't safely run on the host at all.

For interactive day-to-day editing (single-file changes, small PRs, debugging sessions) run opencode locally. The latency and context cost of pushing the repo to a remote VM every turn makes Sprites strictly worse for this.

## Cost awareness

**All Fly Sprites usage in this repo incurs real spend.** The hosted MCP defaults are intentionally permissive (network unrestricted, 5 concurrent Sprites per org, name prefix `mcp-`); cost discipline is on the operator.

### Pricing recap

- `$0.07` per vCPU-hour
- `$0.011` per GB-hour RAM
- `$0.10` per GB-month storage
- Idle ≈ free; compute billed per second of actual use

### Typical per-task cost ranges

Estimates cover **CPU + RAM only** (compute-active time on `small-1x` = 0.5 vCPU × $0.07 + 0.5 GB × $0.011 = **~$0.0405/hr**). Persistent storage ($0.10/GB-month) is billed separately for retained disks and checkpoints, even while idle — add it when projecting cumulative spend against the disclosure thresholds below. Revise the estimates if you size up.

| Task pattern | Wall time | Estimated cost (compute only) |
|---|---|---|
| Schema migration rehearsal on a preview | 1–2 h | **$0.05–$0.10** |
| 5-branch parallel CI sweep | 1–2 h | **$0.20–$0.40** |
| Web app preview URL, idle between agent sessions | 24 h | **$0.04** (mostly idle — see storage note above) |
| Multi-hour backfill job | 4 h | **$0.16** |
| Long-lived dev preview left up 24/7 for a week | 168 h | **~$6.80** (plus retained storage) |

### Disclosure thresholds

- **Under $3/month cumulative** — no explicit disclosure required; the table above is the standing visibility. Individual tasks stay well within this band for the patterns listed.
- **$3/month cumulative and up** — flag the projected spend in the PR description, the Linear issue, or the operator-facing chat **before triggering**. Triggering cases:
  - Long-lived preview URLs left up across sessions (each week of 24/7 uptime on `small-1x` ≈ **$6.80** compute, plus retained storage)
  - Recurring scheduled runs that accumulate compute time (5 min/day on `small-1x` ≈ **$0.10/month**; 1 h/day on `small-1x` ≈ **$1.20/month**)
  - Parallel fan-out that grows beyond the 5-Sprite default cap
  - Larger presets (`medium-1x` and up) used routinely rather than one-off
- **$20/month cumulative and up** — confirm with the operator before triggering. Cite the per-hour rate, projected wall time, and the cheaper alternative (local opencode, GitHub Actions free tier, Vercel preview, etc.).

## When NOT to use Sprites

- Day-to-day edits inside one small PR.
- Anything that needs to commit back to the host git working tree mid-run — Sprites have their own filesystem; you pull results back into the host repo when the run ends.
- Tasks that need the operator's local state (open browser tabs, SSH agent, macOS keychain) — Sprites are isolated by design.
- Smoke tests of `convex deploy`, `supabase db push`, or any other command that talks to a long-lived production deployment, unless the agent is running in a checkout that intentionally points at a preview/dev deployment.

## Quick start

```bash
# One-time browser auth (cached for future sessions)
opencode mcp auth sprites

# Verify the connection from inside an opencode session
# Ask the agent: "List my sprites" → empty list means auth OK

# Drive a Sprite through the agent
# Ask the agent: "On a new Sprite, take this repo, run `pnpm typecheck`, and report failures"
```

For direct (non-agent) use, install the Sprites CLI:

```bash
curl -fsSL https://sprites.dev/install.sh | sh
sprite org auth   # one-time browser auth
sprite create mcp-scratchpad
sprite exec mcp-scratchpad -- bash
```

The CLI uses the same OAuth token cache as the MCP, so you only authorize once.

## Reference

- Sprites overview: <https://fly.io/sprites>
- OpenCode integration: <https://fly.io/sprites/ecosystem> (see the "opencode" row)
- MCP launch (alternative: wrap any stdio MCP server in a Fly Machine): <https://fly.io/docs/mcp/launch>
- Pricing: `$0.07/vCPU-hour`, `$0.011/GB-hour` RAM, `$0.10/GB-month` storage; idle ≈ free; compute billed per second of actual use
- Blog post (rationale + Sprites-MCP design): <https://fly.io/blog/sprites-mcp>

<!-- TRIGGER.DEV basic START -->
# Trigger.dev Basic Tasks (v4)

**MUST use `@trigger.dev/sdk`, NEVER `client.defineJob`**

## Basic Task

```ts
import { task } from "@trigger.dev/sdk";

export const processData = task({
  id: "process-data",
  retry: {
    maxAttempts: 10,
    factor: 1.8,
    minTimeoutInMs: 500,
    maxTimeoutInMs: 30_000,
    randomize: false,
  },
  run: async (payload: { userId: string; data: any[] }) => {
    // Task logic - runs for long time, no timeouts
    console.log(`Processing ${payload.data.length} items for user ${payload.userId}`);
    return { processed: payload.data.length };
  },
});
```

## Schema Task (with validation)

```ts
import { schemaTask } from "@trigger.dev/sdk";
import { z } from "zod";

export const validatedTask = schemaTask({
  id: "validated-task",
  schema: z.object({
    name: z.string(),
    age: z.number(),
    email: z.string().email(),
  }),
  run: async (payload) => {
    // Payload is automatically validated and typed
    return { message: `Hello ${payload.name}, age ${payload.age}` };
  },
});
```

## Triggering Tasks

### From Backend Code

```ts
import { tasks } from "@trigger.dev/sdk";
import type { processData } from "./trigger/tasks";

// Single trigger
const handle = await tasks.trigger<typeof processData>("process-data", {
  userId: "123",
  data: [{ id: 1 }, { id: 2 }],
});

// Batch trigger (up to 1,000 items, 3MB per payload)
const batchHandle = await tasks.batchTrigger<typeof processData>("process-data", [
  { payload: { userId: "123", data: [{ id: 1 }] } },
  { payload: { userId: "456", data: [{ id: 2 }] } },
]);
```

### Debounced Triggering

Consolidate multiple triggers into a single execution:

```ts
// Multiple rapid triggers with same key = single execution
await myTask.trigger(
  { userId: "123" },
  {
    debounce: {
      key: "user-123-update",  // Unique key for debounce group
      delay: "5s",              // Wait before executing
    },
  }
);

// Trailing mode: use payload from LAST trigger
await myTask.trigger(
  { data: "latest-value" },
  {
    debounce: {
      key: "trailing-example",
      delay: "10s",
      mode: "trailing",  // Default is "leading" (first payload)
    },
  }
);
```

**Debounce modes:**
- `leading` (default): Uses payload from first trigger, subsequent triggers only reschedule
- `trailing`: Uses payload from most recent trigger

### From Inside Tasks (with Result handling)

```ts
export const parentTask = task({
  id: "parent-task",
  run: async (payload) => {
    // Trigger and continue
    const handle = await childTask.trigger({ data: "value" });

    // Trigger and wait - returns Result object, NOT task output
    const result = await childTask.triggerAndWait({ data: "value" });
    if (result.ok) {
      console.log("Task output:", result.output); // Actual task return value
    } else {
      console.error("Task failed:", result.error);
    }

    // Quick unwrap (throws on error)
    const output = await childTask.triggerAndWait({ data: "value" }).unwrap();

    // Batch trigger and wait
    const results = await childTask.batchTriggerAndWait([
      { payload: { data: "item1" } },
      { payload: { data: "item2" } },
    ]);

    for (const run of results) {
      if (run.ok) {
        console.log("Success:", run.output);
      } else {
        console.log("Failed:", run.error);
      }
    }
  },
});

export const childTask = task({
  id: "child-task",
  run: async (payload: { data: string }) => {
    return { processed: payload.data };
  },
});
```

> Never wrap triggerAndWait or batchTriggerAndWait calls in a Promise.all or Promise.allSettled as this is not supported in Trigger.dev tasks.

## Waits

```ts
import { task, wait } from "@trigger.dev/sdk";

export const taskWithWaits = task({
  id: "task-with-waits",
  run: async (payload) => {
    console.log("Starting task");

    // Wait for specific duration
    await wait.for({ seconds: 30 });
    await wait.for({ minutes: 5 });
    await wait.for({ hours: 1 });
    await wait.for({ days: 1 });

    // Wait until specific date
    await wait.until({ date: new Date("2024-12-25") });

    // Wait for token (from external system)
    await wait.forToken({
      token: "user-approval-token",
      timeoutInSeconds: 3600, // 1 hour timeout
    });

    console.log("All waits completed");
    return { status: "completed" };
  },
});
```

> Never wrap wait calls in a Promise.all or Promise.allSettled as this is not supported in Trigger.dev tasks.

## Key Points

- **Result vs Output**: `triggerAndWait()` returns a `Result` object with `ok`, `output`, `error` properties - NOT the direct task output
- **Type safety**: Use `import type` for task references when triggering from backend
- **Waits > 5 seconds**: Automatically checkpointed, don't count toward compute usage
- **Debounce + idempotency**: Idempotency keys take precedence over debounce settings

## NEVER Use (v2 deprecated)

```ts
// BREAKS APPLICATION
client.defineJob({
  id: "job-id",
  run: async (payload, io) => {
    /* ... */
  },
});
```

Use SDK (`@trigger.dev/sdk`), check `result.ok` before accessing `result.output`

<!-- TRIGGER.DEV basic END -->

<!-- TRIGGER.DEV advanced-tasks START -->
# Trigger.dev Advanced Tasks (v4)

**Advanced patterns and features for writing tasks**

## Tags & Organization

```ts
import { task, tags } from "@trigger.dev/sdk";

export const processUser = task({
  id: "process-user",
  run: async (payload: { userId: string; orgId: string }, { ctx }) => {
    // Add tags during execution
    await tags.add(`user_${payload.userId}`);
    await tags.add(`org_${payload.orgId}`);

    return { processed: true };
  },
});

// Trigger with tags
await processUser.trigger(
  { userId: "123", orgId: "abc" },
  { tags: ["priority", "user_123", "org_abc"] } // Max 10 tags per run
);

// Subscribe to tagged runs
for await (const run of runs.subscribeToRunsWithTag("user_123")) {
  console.log(`User task ${run.id}: ${run.status}`);
}
```

**Tag Best Practices:**

- Use prefixes: `user_123`, `org_abc`, `video:456`
- Max 10 tags per run, 1-64 characters each
- Tags don't propagate to child tasks automatically

## Batch Triggering v2

Enhanced batch triggering with larger payloads and streaming ingestion.

### Limits

- **Maximum batch size**: 1,000 items (increased from 500)
- **Payload per item**: 3MB each (increased from 1MB combined)
- Payloads > 512KB automatically offload to object storage

### Rate Limiting (per environment)

| Tier | Bucket Size | Refill Rate |
|------|-------------|-------------|
| Free | 1,200 runs | 100 runs/10 sec |
| Hobby | 5,000 runs | 500 runs/5 sec |
| Pro | 5,000 runs | 500 runs/5 sec |

### Concurrent Batch Processing

| Tier | Concurrent Batches |
|------|-------------------|
| Free | 1 |
| Hobby | 10 |
| Pro | 10 |

### Usage

```ts
import { myTask } from "./trigger/myTask";

// Basic batch trigger (up to 1,000 items)
const runs = await myTask.batchTrigger([
  { payload: { userId: "user-1" } },
  { payload: { userId: "user-2" } },
  { payload: { userId: "user-3" } },
]);

// Batch trigger with wait
const results = await myTask.batchTriggerAndWait([
  { payload: { userId: "user-1" } },
  { payload: { userId: "user-2" } },
]);

for (const result of results) {
  if (result.ok) {
    console.log("Result:", result.output);
  }
}

// With per-item options
const batchHandle = await myTask.batchTrigger([
  {
    payload: { userId: "123" },
    options: {
      idempotencyKey: "user-123-batch",
      tags: ["priority"],
    },
  },
  {
    payload: { userId: "456" },
    options: {
      idempotencyKey: "user-456-batch",
    },
  },
]);
```

## Debouncing

Consolidate multiple triggers into a single execution by debouncing task runs with a unique key and delay window.

### Use Cases

- **User activity updates**: Batch rapid user actions into a single run
- **Webhook deduplication**: Handle webhook bursts without redundant processing
- **Search indexing**: Combine document updates instead of processing individually
- **Notification batching**: Group notifications to prevent user spam

### Basic Usage

```ts
await myTask.trigger(
  { userId: "123" },
  {
    debounce: {
      key: "user-123-update",  // Unique identifier for debounce group
      delay: "5s",              // Wait duration ("5s", "1m", or milliseconds)
    },
  }
);
```

### Execution Modes

**Leading Mode** (default): Uses payload/options from the first trigger; subsequent triggers only reschedule execution time.

```ts
// First trigger sets the payload
await myTask.trigger({ action: "first" }, {
  debounce: { key: "my-key", delay: "10s" }
});

// Second trigger only reschedules - payload remains "first"
await myTask.trigger({ action: "second" }, {
  debounce: { key: "my-key", delay: "10s" }
});
// Task executes with { action: "first" }
```

**Trailing Mode**: Uses payload/options from the most recent trigger.

```ts
await myTask.trigger(
  { data: "latest-value" },
  {
    debounce: {
      key: "trailing-example",
      delay: "10s",
      mode: "trailing",
    },
  }
);
```

In trailing mode, these options update with each trigger:
- `payload` — task input data
- `metadata` — run metadata
- `tags` — run tags (replaces existing)
- `maxAttempts` — retry attempts
- `maxDuration` — maximum compute time
- `machine` — machine preset

### Important Notes

- Idempotency keys take precedence over debounce settings
- Compatible with `triggerAndWait()` — parent runs block correctly on debounced execution
- Debounce key is scoped to the task

## Concurrency & Queues

```ts
import { task, queue } from "@trigger.dev/sdk";

// Shared queue for related tasks
const emailQueue = queue({
  name: "email-processing",
  concurrencyLimit: 5, // Max 5 emails processing simultaneously
});

// Task-level concurrency
export const oneAtATime = task({
  id: "sequential-task",
  queue: { concurrencyLimit: 1 }, // Process one at a time
  run: async (payload) => {
    // Critical section - only one instance runs
  },
});

// Per-user concurrency
export const processUserData = task({
  id: "process-user-data",
  run: async (payload: { userId: string }) => {
    // Override queue with user-specific concurrency
    await childTask.trigger(payload, {
      queue: {
        name: `user-${payload.userId}`,
        concurrencyLimit: 2,
      },
    });
  },
});

export const emailTask = task({
  id: "send-email",
  queue: emailQueue, // Use shared queue
  run: async (payload: { to: string }) => {
    // Send email logic
  },
});
```

## Error Handling & Retries

```ts
import { task, retry, AbortTaskRunError } from "@trigger.dev/sdk";

export const resilientTask = task({
  id: "resilient-task",
  retry: {
    maxAttempts: 10,
    factor: 1.8, // Exponential backoff multiplier
    minTimeoutInMs: 500,
    maxTimeoutInMs: 30_000,
    randomize: false,
  },
  catchError: async ({ error, ctx }) => {
    // Custom error handling
    if (error.code === "FATAL_ERROR") {
      throw new AbortTaskRunError("Cannot retry this error");
    }

    // Log error details
    console.error(`Task ${ctx.task.id} failed:`, error);

    // Allow retry by returning nothing
    return { retryAt: new Date(Date.now() + 60000) }; // Retry in 1 minute
  },
  run: async (payload) => {
    // Retry specific operations
    const result = await retry.onThrow(
      async () => {
        return await unstableApiCall(payload);
      },
      { maxAttempts: 3 }
    );

    // Conditional HTTP retries
    const response = await retry.fetch("https://api.example.com", {
      retry: {
        maxAttempts: 5,
        condition: (response, error) => {
          return response?.status === 429 || response?.status >= 500;
        },
      },
    });

    return result;
  },
});
```

## Machines & Performance

```ts
export const heavyTask = task({
  id: "heavy-computation",
  machine: { preset: "large-2x" }, // 8 vCPU, 16 GB RAM
  maxDuration: 1800, // 30 minutes timeout
  run: async (payload, { ctx }) => {
    // Resource-intensive computation
    if (ctx.machine.preset === "large-2x") {
      // Use all available cores
      return await parallelProcessing(payload);
    }

    return await standardProcessing(payload);
  },
});

// Override machine when triggering
await heavyTask.trigger(payload, {
  machine: { preset: "medium-1x" }, // Override for this run
});
```

**Machine Presets:**

- `micro`: 0.25 vCPU, 0.25 GB RAM
- `small-1x`: 0.5 vCPU, 0.5 GB RAM (default)
- `small-2x`: 1 vCPU, 1 GB RAM
- `medium-1x`: 1 vCPU, 2 GB RAM
- `medium-2x`: 2 vCPU, 4 GB RAM
- `large-1x`: 4 vCPU, 8 GB RAM
- `large-2x`: 8 vCPU, 16 GB RAM

## Idempotency

```ts
import { task, idempotencyKeys } from "@trigger.dev/sdk";

export const paymentTask = task({
  id: "process-payment",
  retry: {
    maxAttempts: 3,
  },
  run: async (payload: { orderId: string; amount: number }) => {
    // Automatically scoped to this task run, so if the task is retried, the idempotency key will be the same
    const idempotencyKey = await idempotencyKeys.create(`payment-${payload.orderId}`);

    // Ensure payment is processed only once
    await chargeCustomer.trigger(payload, {
      idempotencyKey,
      idempotencyKeyTTL: "24h", // Key expires in 24 hours
    });
  },
});

// Payload-based idempotency
import { createHash } from "node:crypto";

function createPayloadHash(payload: any): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(payload));
  return hash.digest("hex");
}

export const deduplicatedTask = task({
  id: "deduplicated-task",
  run: async (payload) => {
    const payloadHash = createPayloadHash(payload);
    const idempotencyKey = await idempotencyKeys.create(payloadHash);

    await processData.trigger(payload, { idempotencyKey });
  },
});
```

## Metadata & Progress Tracking

```ts
import { task, metadata } from "@trigger.dev/sdk";

export const batchProcessor = task({
  id: "batch-processor",
  run: async (payload: { items: any[] }, { ctx }) => {
    const totalItems = payload.items.length;

    // Initialize progress metadata
    metadata
      .set("progress", 0)
      .set("totalItems", totalItems)
      .set("processedItems", 0)
      .set("status", "starting");

    const results = [];

    for (let i = 0; i < payload.items.length; i++) {
      const item = payload.items[i];

      // Process item
      const result = await processItem(item);
      results.push(result);

      // Update progress
      const progress = ((i + 1) / totalItems) * 100;
      metadata
        .set("progress", progress)
        .increment("processedItems", 1)
        .append("logs", `Processed item ${i + 1}/${totalItems}`)
        .set("currentItem", item.id);
    }

    // Final status
    metadata.set("status", "completed");

    return { results, totalProcessed: results.length };
  },
});

// Update parent metadata from child task
export const childTask = task({
  id: "child-task",
  run: async (payload, { ctx }) => {
    // Update parent task metadata
    metadata.parent.set("childStatus", "processing");
    metadata.root.increment("childrenCompleted", 1);

    return { processed: true };
  },
});
```

## Logging & Tracing

```ts
import { task, logger } from "@trigger.dev/sdk";

export const tracedTask = task({
  id: "traced-task",
  run: async (payload, { ctx }) => {
    logger.info("Task started", { userId: payload.userId });

    // Custom trace with attributes
    const user = await logger.trace(
      "fetch-user",
      async (span) => {
        span.setAttribute("user.id", payload.userId);
        span.setAttribute("operation", "database-fetch");

        const userData = await database.findUser(payload.userId);
        span.setAttribute("user.found", !!userData);

        return userData;
      },
      { userId: payload.userId }
    );

    logger.debug("User fetched", { user: user.id });

    try {
      const result = await processUser(user);
      logger.info("Processing completed", { result });
      return result;
    } catch (error) {
      logger.error("Processing failed", {
        error: error.message,
        userId: payload.userId,
      });
      throw error;
    }
  },
});
```

## Hidden Tasks

```ts
// Hidden task - not exported, only used internally
const internalProcessor = task({
  id: "internal-processor",
  run: async (payload: { data: string }) => {
    return { processed: payload.data.toUpperCase() };
  },
});

// Public task that uses hidden task
export const publicWorkflow = task({
  id: "public-workflow",
  run: async (payload: { input: string }) => {
    // Use hidden task internally
    const result = await internalProcessor.triggerAndWait({
      data: payload.input,
    });

    if (result.ok) {
      return { output: result.output.processed };
    }

    throw new Error("Internal processing failed");
  },
});
```

## Best Practices

- **Concurrency**: Use queues to prevent overwhelming external services
- **Retries**: Configure exponential backoff for transient failures
- **Idempotency**: Always use for payment/critical operations
- **Metadata**: Track progress for long-running tasks
- **Machines**: Match machine size to computational requirements
- **Tags**: Use consistent naming patterns for filtering
- **Debouncing**: Use for user activity, webhooks, and notification batching
- **Batch triggering**: Use for bulk operations up to 1,000 items
- **Error Handling**: Distinguish between retryable and fatal errors

Design tasks to be stateless, idempotent, and resilient to failures. Use metadata for state tracking and queues for resource management.

<!-- TRIGGER.DEV advanced-tasks END -->

<!-- TRIGGER.DEV config START -->
# Trigger.dev Configuration (v4)

**Complete guide to configuring `trigger.config.ts` with build extensions**

## Basic Configuration

```ts
import { defineConfig } from "@trigger.dev/sdk";

export default defineConfig({
  project: "<project-ref>", // Required: Your project reference
  dirs: ["./trigger"], // Task directories
  runtime: "node", // "node", "node-22", or "bun"
  logLevel: "info", // "debug", "info", "warn", "error"

  // Default retry settings
  retries: {
    enabledInDev: false,
    default: {
      maxAttempts: 3,
      minTimeoutInMs: 1000,
      maxTimeoutInMs: 10000,
      factor: 2,
      randomize: true,
    },
  },

  // Build configuration
  build: {
    autoDetectExternal: true,
    keepNames: true,
    minify: false,
    extensions: [], // Build extensions go here
  },

  // Global lifecycle hooks
  onStartAttempt: async ({ payload, ctx }) => {
    console.log("Global task start");
  },
  onSuccess: async ({ payload, output, ctx }) => {
    console.log("Global task success");
  },
  onFailure: async ({ payload, error, ctx }) => {
    console.log("Global task failure");
  },
});
```

## Build Extensions

### Database & ORM

#### Prisma

```ts
import { prismaExtension } from "@trigger.dev/build/extensions/prisma";

extensions: [
  prismaExtension({
    schema: "prisma/schema.prisma",
    version: "5.19.0", // Optional: specify version
    migrate: true, // Run migrations during build
    directUrlEnvVarName: "DIRECT_DATABASE_URL",
    typedSql: true, // Enable TypedSQL support
  }),
];
```

#### TypeScript Decorators (for TypeORM)

```ts
import { emitDecoratorMetadata } from "@trigger.dev/build/extensions/typescript";

extensions: [
  emitDecoratorMetadata(), // Enables decorator metadata
];
```

### Scripting Languages

#### Python

```ts
import { pythonExtension } from "@trigger.dev/build/extensions/python";

extensions: [
  pythonExtension({
    scripts: ["./python/**/*.py"], // Copy Python files
    requirementsFile: "./requirements.txt", // Install packages
    devPythonBinaryPath: ".venv/bin/python", // Dev mode binary
  }),
];

// Usage in tasks
const result = await python.runInline(`print("Hello, world!")`);
const output = await python.runScript("./python/script.py", ["arg1"]);
```

### Browser Automation

#### Playwright

```ts
import { playwright } from "@trigger.dev/build/extensions/playwright";

extensions: [
  playwright({
    browsers: ["chromium", "firefox", "webkit"], // Default: ["chromium"]
    headless: true, // Default: true
  }),
];
```

#### Puppeteer

```ts
import { puppeteer } from "@trigger.dev/build/extensions/puppeteer";

extensions: [puppeteer()];

// Environment variable needed:
// PUPPETEER_EXECUTABLE_PATH: "/usr/bin/google-chrome-stable"
```

#### Lightpanda

```ts
import { lightpanda } from "@trigger.dev/build/extensions/lightpanda";

extensions: [
  lightpanda({
    version: "latest", // or "nightly"
    disableTelemetry: false,
  }),
];
```

### Media Processing

#### FFmpeg

```ts
import { ffmpeg } from "@trigger.dev/build/extensions/core";

extensions: [
  ffmpeg({ version: "7" }), // Static build, or omit for Debian version
];

// Automatically sets FFMPEG_PATH and FFPROBE_PATH
// Add fluent-ffmpeg to external packages if using
```

#### Audio Waveform

```ts
import { audioWaveform } from "@trigger.dev/build/extensions/audioWaveform";

extensions: [
  audioWaveform(), // Installs Audio Waveform 1.1.0
];
```

### System & Package Management

#### System Packages (apt-get)

```ts
import { aptGet } from "@trigger.dev/build/extensions/core";

extensions: [
  aptGet({
    packages: ["ffmpeg", "imagemagick", "curl=7.68.0-1"], // Can specify versions
  }),
];
```

#### Additional NPM Packages

Only use this for installing CLI tools, NOT packages you import in your code.

```ts
import { additionalPackages } from "@trigger.dev/build/extensions/core";

extensions: [
  additionalPackages({
    packages: ["wrangler"], // CLI tools and specific versions
  }),
];
```

#### Additional Files

```ts
import { additionalFiles } from "@trigger.dev/build/extensions/core";

extensions: [
  additionalFiles({
    files: ["wrangler.toml", "./assets/**", "./fonts/**"], // Glob patterns supported
  }),
];
```

### Environment & Build Tools

#### Environment Variable Sync

```ts
import { syncEnvVars } from "@trigger.dev/build/extensions/core";

extensions: [
  syncEnvVars(async (ctx) => {
    // ctx contains: environment, projectRef, env
    return [
      { name: "SECRET_KEY", value: await getSecret(ctx.environment) },
      { name: "API_URL", value: ctx.environment === "prod" ? "api.prod.com" : "api.dev.com" },
    ];
  }),
];
```

#### ESBuild Plugins

```ts
import { esbuildPlugin } from "@trigger.dev/build/extensions";
import { sentryEsbuildPlugin } from "@sentry/esbuild-plugin";

extensions: [
  esbuildPlugin(
    sentryEsbuildPlugin({
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
    }),
    { placement: "last", target: "deploy" } // Optional config
  ),
];
```

## Custom Build Extensions

```ts
import { defineConfig } from "@trigger.dev/sdk";

const customExtension = {
  name: "my-custom-extension",

  externalsForTarget: (target) => {
    return ["some-native-module"]; // Add external dependencies
  },

  onBuildStart: async (context) => {
    console.log(`Build starting for ${context.target}`);
    // Register esbuild plugins, modify build context
  },

  onBuildComplete: async (context, manifest) => {
    console.log("Build complete, adding layers");
    // Add build layers, modify deployment
    context.addLayer({
      id: "my-layer",
      files: [{ source: "./custom-file", destination: "/app/custom" }],
      commands: ["chmod +x /app/custom"],
    });
  },
};

export default defineConfig({
  project: "my-project",
  build: {
    extensions: [customExtension],
  },
});
```

## Advanced Configuration

### Telemetry

```ts
import { PrismaInstrumentation } from "@prisma/instrumentation";
import { OpenAIInstrumentation } from "@langfuse/openai";

export default defineConfig({
  // ... other config
  telemetry: {
    instrumentations: [new PrismaInstrumentation(), new OpenAIInstrumentation()],
    exporters: [customExporter], // Optional custom exporters
  },
});
```

### Machine & Performance

```ts
export default defineConfig({
  // ... other config
  defaultMachine: "large-1x", // Default machine for all tasks
  maxDuration: 300, // Default max duration (seconds)
  enableConsoleLogging: true, // Console logging in development
});
```

## Common Extension Combinations

### Full-Stack Web App

```ts
extensions: [
  prismaExtension({ schema: "prisma/schema.prisma", migrate: true }),
  additionalFiles({ files: ["./public/**", "./assets/**"] }),
  syncEnvVars(async (ctx) => [...envVars]),
];
```

### AI/ML Processing

```ts
extensions: [
  pythonExtension({
    scripts: ["./ai/**/*.py"],
    requirementsFile: "./requirements.txt",
  }),
  ffmpeg({ version: "7" }),
  additionalPackages({ packages: ["wrangler"] }),
];
```

### Web Scraping

```ts
extensions: [
  playwright({ browsers: ["chromium"] }),
  puppeteer(),
  additionalFiles({ files: ["./selectors.json", "./proxies.txt"] }),
];
```

## Best Practices

- **Use specific versions**: Pin extension versions for reproducible builds
- **External packages**: Add modules with native addons to the `build.external` array
- **Environment sync**: Use `syncEnvVars` for dynamic secrets
- **File paths**: Use glob patterns for flexible file inclusion
- **Debug builds**: Use `--log-level debug --dry-run` for troubleshooting

Extensions only affect deployment, not local development. Use `external` array for packages that shouldn't be bundled.

<!-- TRIGGER.DEV config END -->

<!-- INNGEST START -->
# Inngest

This project uses [Inngest](https://www.inngest.com/) for durable background jobs in `apps/platform` and `apps/web`.

## Current versions

- `apps/platform`: `inngest@^4.14.0` with `inngest-cli@^1.40.0` (dev dependency)
- `apps/web`: `inngest@^3.54.0` (legacy, still event-triggered)

## Inngest v4 `createFunction` signature

Inngest v4 changed `createFunction` from three arguments to two arguments. The trigger(s) move into the options object under `triggers: [...]`.

```ts
// ❌ Inngest v3
export const myFunction = inngest.createFunction(
  { id: "my-function", retries: 2 },
  { event: "my/event" },
  async ({ event, step }) => { /* ... */ }
);

// ✅ Inngest v4
export const myFunction = inngest.createFunction(
  {
    id: "my-function",
    name: "My Function",
    retries: 2,
    triggers: [{ event: "my/event" }],
  },
  async ({ event, step }) => { /* ... */ }
);
```

Cron triggers and event triggers live in the same `triggers` array:

```ts
export const myScheduledFunction = inngest.createFunction(
  {
    id: "my-scheduled-function",
    triggers: [
      { cron: "0 9 * * *" },
      { event: "my/manual-trigger" },
    ],
  },
  async ({ step }) => { /* ... */ }
);
```

## Deferred functions (Inngest v4+)

Use `createDefer` for typed, fire-and-forget handoffs between functions. This is the preferred way to start a background job from another function when you already have the function definition in scope.

```ts
import { createDefer } from "inngest/experimental";
import { z } from "zod";

const myDeferredInputSchema = z.object({
  orderId: z.string(),
  userId: z.string(),
  provider: z.enum(["stripe", "paypal"]),
});

export const myDeferredJob = createDefer(
  inngest,
  {
    id: "my-deferred-job",
    name: "My Deferred Job",
    schema: myDeferredInputSchema,
    retries: 2,
  },
  async ({ event, step }) => {
    const { orderId, userId, provider } = event.data;
    // ... idempotent, durable work
  }
);
```

Trigger it from another function:

```ts
await inngest.defer("unique-event-id", {
  function: myDeferredJob,
  data: { orderId, userId, provider: "stripe" },
});
```

- The first argument to `defer()` is an event ID used for idempotency and tracing; it must be unique per logical call.
- The second argument provides the function definition and typed payload.
- The payload is validated against the `schema` at runtime.

### When to use `defer()` vs `inngest.send()`

- Use `defer()` when the caller and the target function are both defined in the same codebase and the target is a deferred function. This gives compile-time type safety and payload validation.
- Use `inngest.send({ name: "my/event", data: ... })` when the producer and consumer are decoupled (e.g., a webhook handler emitting an event that multiple functions may subscribe to).

## Inngest CLI

`inngest-cli` is installed in `apps/platform` as a dev dependency. Use it for local development and introspection.

```bash
# Run the local dev server
npx inngest-cli@latest dev

# List available commands
npx inngest-cli@latest --help
```

## Function registration conflicts

`apps/platform` and `apps/web` share the same default Inngest app ID (`mentorships-platform`). Do not register the same function ID in both apps with incompatible trigger models. If a function must exist in both apps, give them distinct IDs (e.g., `platform-onboarding-flow` vs `web-onboarding-flow`) or ensure both use the same trigger model.

## Upgrading Inngest across apps

`apps/web` is legacy and still on Inngest v3. If you change function IDs in `apps/platform`, verify that the legacy `apps/web` handler is not broken by registration collisions. When upgrading `apps/web` to v4, migrate all `createFunction` calls to the two-arg `triggers` form.

<!-- INNGEST END -->

<!-- TRIGGER.DEV scheduled-tasks START -->
# Scheduled tasks (cron)

Recurring tasks using cron. For one-off future runs, use the **delay** option.

## Define a scheduled task

```ts
import { schedules } from "@trigger.dev/sdk";

export const task = schedules.task({
  id: "first-scheduled-task",
  run: async (payload) => {
    payload.timestamp; // Date (scheduled time, UTC)
    payload.lastTimestamp; // Date | undefined
    payload.timezone; // IANA, e.g. "America/New_York" (default "UTC")
    payload.scheduleId; // string
    payload.externalId; // string | undefined
    payload.upcoming; // Date[]

    payload.timestamp.toLocaleString("en-US", { timeZone: payload.timezone });
  },
});
```

> Scheduled tasks need at least one schedule attached to run.

## Attach schedules

**Declarative (sync on dev/deploy):**

```ts
schedules.task({
  id: "every-2h",
  cron: "0 */2 * * *", // UTC
  run: async () => {},
});

schedules.task({
  id: "tokyo-5am",
  cron: { pattern: "0 5 * * *", timezone: "Asia/Tokyo", environments: ["PRODUCTION", "STAGING"] },
  run: async () => {},
});
```

**Imperative (SDK or dashboard):**

```ts
await schedules.create({
  task: task.id,
  cron: "0 0 * * *",
  timezone: "America/New_York", // DST-aware
  externalId: "user_123",
  deduplicationKey: "user_123-daily", // updates if reused
});
```

### Dynamic / multi-tenant example

```ts
// /trigger/reminder.ts
export const reminderTask = schedules.task({
  id: "todo-reminder",
  run: async (p) => {
    if (!p.externalId) throw new Error("externalId is required");
    const user = await db.getUser(p.externalId);
    await sendReminderEmail(user);
  },
});
```

```ts
// app/reminders/route.ts
export async function POST(req: Request) {
  const data = await req.json();
  return Response.json(
    await schedules.create({
      task: reminderTask.id,
      cron: "0 8 * * *",
      timezone: data.timezone,
      externalId: data.userId,
      deduplicationKey: `${data.userId}-reminder`,
    })
  );
}
```

## Cron syntax (no seconds)

```
* * * * *
| | | | └ day of week (0–7 or 1L–7L; 0/7=Sun; L=last)
| | | └── month (1–12)
| | └──── day of month (1–31 or L)
| └────── hour (0–23)
└──────── minute (0–59)
```

## When schedules won't trigger

- **Dev:** only when the dev CLI is running.
- **Staging/Production:** only for tasks in the **latest deployment**.

## SDK management (quick refs)

```ts
await schedules.retrieve(id);
await schedules.list();
await schedules.update(id, { cron: "0 0 1 * *", externalId: "ext", deduplicationKey: "key" });
await schedules.deactivate(id);
await schedules.activate(id);
await schedules.del(id);
await schedules.timezones(); // list of IANA timezones
```

## Dashboard

Create/attach schedules visually (Task, Cron pattern, Timezone, Optional: External ID, Dedup key, Environments). Test scheduled tasks from the **Test** page.

<!-- TRIGGER.DEV scheduled-tasks END -->

<!-- TRIGGER.DEV realtime START -->
# Trigger.dev Realtime (v4)

**Real-time monitoring and updates for runs**

## Core Concepts

Realtime allows you to:

- Subscribe to run status changes, metadata updates, and streams
- Build real-time dashboards and UI updates
- Monitor task progress from frontend and backend

## Authentication

### Public Access Tokens

```ts
import { auth } from "@trigger.dev/sdk";

// Read-only token for specific runs
const publicToken = await auth.createPublicToken({
  scopes: {
    read: {
      runs: ["run_123", "run_456"],
      tasks: ["my-task-1", "my-task-2"],
    },
  },
  expirationTime: "1h", // Default: 15 minutes
});
```

### Trigger Tokens (Frontend only)

```ts
// Single-use token for triggering tasks
const triggerToken = await auth.createTriggerPublicToken("my-task", {
  expirationTime: "30m",
});
```

## Backend Usage

### Subscribe to Runs

```ts
import { runs, tasks } from "@trigger.dev/sdk";

// Trigger and subscribe
const handle = await tasks.trigger("my-task", { data: "value" });

// Subscribe to specific run
for await (const run of runs.subscribeToRun<typeof myTask>(handle.id)) {
  console.log(`Status: ${run.status}, Progress: ${run.metadata?.progress}`);
  if (run.status === "COMPLETED") break;
}

// Subscribe to runs with tag
for await (const run of runs.subscribeToRunsWithTag("user-123")) {
  console.log(`Tagged run ${run.id}: ${run.status}`);
}

// Subscribe to batch
for await (const run of runs.subscribeToBatch(batchId)) {
  console.log(`Batch run ${run.id}: ${run.status}`);
}
```

### Realtime Streams v2 (Recommended)

```ts
import { streams, InferStreamType } from "@trigger.dev/sdk";

// 1. Define streams (shared location)
export const aiStream = streams.define<string>({
  id: "ai-output",
});

export type AIStreamPart = InferStreamType<typeof aiStream>;

// 2. Pipe from task
export const streamingTask = task({
  id: "streaming-task",
  run: async (payload) => {
    const completion = await openai.chat.completions.create({
      model: "gpt-4",
      messages: [{ role: "user", content: payload.prompt }],
      stream: true,
    });

    const { waitUntilComplete } = aiStream.pipe(completion);
    await waitUntilComplete();
  },
});

// 3. Read from backend
const stream = await aiStream.read(runId, {
  timeoutInSeconds: 300,
  startIndex: 0, // Resume from specific chunk
});

for await (const chunk of stream) {
  console.log("Chunk:", chunk); // Fully typed
}
```

Enable v2 by upgrading to 4.1.0 or later.

## React Frontend Usage

### Installation

```bash
npm add @trigger.dev/react-hooks
```

### Triggering Tasks

```tsx
"use client";
import { useTaskTrigger, useRealtimeTaskTrigger } from "@trigger.dev/react-hooks";
import type { myTask } from "../trigger/tasks";

function TriggerComponent({ accessToken }: { accessToken: string }) {
  // Basic trigger
  const { submit, handle, isLoading } = useTaskTrigger<typeof myTask>("my-task", {
    accessToken,
  });

  // Trigger with realtime updates
  const {
    submit: realtimeSubmit,
    run,
    isLoading: isRealtimeLoading,
  } = useRealtimeTaskTrigger<typeof myTask>("my-task", { accessToken });

  return (
    <div>
      <button onClick={() => submit({ data: "value" })} disabled={isLoading}>
        Trigger Task
      </button>

      <button onClick={() => realtimeSubmit({ data: "realtime" })} disabled={isRealtimeLoading}>
        Trigger with Realtime
      </button>

      {run && <div>Status: {run.status}</div>}
    </div>
  );
}
```

### Subscribing to Runs

```tsx
"use client";
import { useRealtimeRun, useRealtimeRunsWithTag } from "@trigger.dev/react-hooks";
import type { myTask } from "../trigger/tasks";

function SubscribeComponent({ runId, accessToken }: { runId: string; accessToken: string }) {
  // Subscribe to specific run
  const { run, error } = useRealtimeRun<typeof myTask>(runId, {
    accessToken,
    onComplete: (run) => {
      console.log("Task completed:", run.output);
    },
  });

  // Subscribe to tagged runs
  const { runs } = useRealtimeRunsWithTag("user-123", { accessToken });

  if (error) return <div>Error: {error.message}</div>;
  if (!run) return <div>Loading...</div>;

  return (
    <div>
      <div>Status: {run.status}</div>
      <div>Progress: {run.metadata?.progress || 0}%</div>
      {run.output && <div>Result: {JSON.stringify(run.output)}</div>}

      <h3>Tagged Runs:</h3>
      {runs.map((r) => (
        <div key={r.id}>
          {r.id}: {r.status}
        </div>
      ))}
    </div>
  );
}
```

### Realtime Streams with React

```tsx
"use client";
import { useRealtimeStream } from "@trigger.dev/react-hooks";
import { aiStream } from "../trigger/streams";

function StreamComponent({ runId, accessToken }: { runId: string; accessToken: string }) {
  // Pass defined stream directly for type safety
  const { parts, error } = useRealtimeStream(aiStream, runId, {
    accessToken,
    timeoutInSeconds: 300,
    throttleInMs: 50, // Control re-render frequency
  });

  if (error) return <div>Error: {error.message}</div>;
  if (!parts) return <div>Loading...</div>;

  const text = parts.join(""); // parts is typed as AIStreamPart[]

  return <div>Streamed Text: {text}</div>;
}
```

### Wait Tokens

```tsx
"use client";
import { useWaitToken } from "@trigger.dev/react-hooks";

function WaitTokenComponent({ tokenId, accessToken }: { tokenId: string; accessToken: string }) {
  const { complete } = useWaitToken(tokenId, { accessToken });

  return <button onClick={() => complete({ approved: true })}>Approve Task</button>;
}
```

### SWR Hooks (Fetch Once)

```tsx
"use client";
import { useRun } from "@trigger.dev/react-hooks";
import type { myTask } from "../trigger/tasks";

function SWRComponent({ runId, accessToken }: { runId: string; accessToken: string }) {
  const { run, error, isLoading } = useRun<typeof myTask>(runId, {
    accessToken,
    refreshInterval: 0, // Disable polling (recommended)
  });

  if (isLoading) return <div>Loading...</div>;
  if (error) return <div>Error: {error.message}</div>;

  return <div>Run: {run?.status}</div>;
}
```

## Run Object Properties

Key properties available in run subscriptions:

- `id`: Unique run identifier
- `status`: `QUEUED`, `EXECUTING`, `COMPLETED`, `FAILED`, `CANCELED`, etc.
- `payload`: Task input data (typed)
- `output`: Task result (typed, when completed)
- `metadata`: Real-time updatable data
- `createdAt`, `updatedAt`: Timestamps
- `costInCents`: Execution cost

## Best Practices

- **Use Realtime over SWR**: Recommended for most use cases due to rate limits
- **Scope tokens properly**: Only grant necessary read/trigger permissions
- **Handle errors**: Always check for errors in hooks and subscriptions
- **Type safety**: Use task types for proper payload/output typing
- **Cleanup subscriptions**: Backend subscriptions auto-complete, frontend hooks auto-cleanup

<!-- TRIGGER.DEV realtime END -->

<!-- VERCEL PLUGIN START -->
# Vercel Plugin

We use the official Vercel plugin for OpenCode: <https://github.com/vercel/vercel-plugin>.

## Setup (already done for this machine)

- Install (global config, not repo config): `opencode plugin add github:vercel/vercel-plugin`
- Authenticate: `opencode mcp auth vercel` — opens a browser, choose the team that owns the
  `mentorships-infra-*` projects. The token is cached; no per-session action needed.
- Verify: `opencode mcp list` should show `vercel  connected`.

The plugin registers an HTTP MCP server at `https://mcp.vercel.com` plus ~40 skills
(`vercel-functions`, `ai-sdk`, `workflow`, `env-vars`, `deployments-cicd`, `vercel-cli`,
`domains`, `vercel-storage`, `react-best-practices`, and others).

## When to use it

Use the Vercel MCP **before** asking the operator to check the Vercel dashboard:

- A deploy failed, is stuck, or behaves unexpectedly → deployment state + build logs.
- "Which project serves domain X / which commit is live?" → projects, domains, deployments.
- Production 5xx or slow routes → runtime errors, then runtime logs.
- Environment-variable inventory (names/targets only — see guardrails).
- Anything touching Vercel configuration: functions, regions, caching, domains.

For failed deployments, inspect state and build logs. For production errors, start with
`get_runtime_errors`, then `get_runtime_logs`. The plugin's skills are the reference for
Vercel platform behaviour; prefer them over memorised API knowledge.

## Project topology (do not re-derive this — it has caused confusion before)

| Vercel project | Builds (root dir) | Production domain |
| --- | --- | --- |
| `mentorships-infra-marketing` | `apps/marketing` | `mentorships.huckleberry.art` |
| `mentorships-infra-platform` | `apps/platform` | `dev.mentorships.huckleberry.art` |
| `mentorships-infra-huckleberry-drive` | `apps/huckleberry-drive` | `drive.huckleberry.art` |
| `mentorships-infra` | `apps/platform` (duplicate) | none — **paused** |

Traps:

- **`mentorships-infra-marketing` was previously named `mentorships-infra-web`.** The name was
  historical: the project was repointed to build `apps/marketing` but not renamed. It does **not**
  serve `apps/web`. Do not create a "web" project from that name.
- **`apps/web` is not deployed anywhere.** It has a `vercel.json` and a deploy-hook secret named
  after it, but no Vercel project builds it. Treat it as legacy until someone decommissions it.
- **`apps/home` is not deployed either.** `home.huckleberry.art` is served by Kajabi.
- The secret `VERCEL_WEB_DEPLOY_HOOK_URL` actually triggers the **marketing** deployment. The name
  is legacy; secrets cannot be renamed in place, so the name is kept and documented here.
- All four projects deploy from `main`. Production deploys flow `CI → deploy-on-main → deploy hook`.

## Guardrails

- **Never use `/vercel:deploy` or `vercel --prod` for this repo.** Deploys go through
  `deploy-on-main` after CI passes and a PR is reviewed and merged.
- **Never create, change, or delete a Vercel environment variable without explicit operator
  approval.** State the key, target, and value shape first.
- **Never decrypt environment values.** Use `filter_project_envs` (names + targets only). Do not
  call endpoints that return secrets — notably the Turnstile widget-detail endpoint returns the
  widget **secret** alongside the config.
- **An env-var change is inert until a redeploy.** Vercel snapshots env per deployment, so
  changing a var affects nothing until a new build runs. `NEXT_PUBLIC_*` in particular is inlined
  at build time.
- Root `.env.local` is a **partially redacted template**: 40 of its 96 keys are literally
  `[SENSITIVE]` and 12 are empty, but 44 hold real values (including `RESEND_API_KEY`,
  `CONVEX_*`, `TRIGGER_*`, and `TURNSTILE_*`). Do not treat the file as fake. Check the
  specific key before using it, and never print or commit a real value. Blindly copying a
  placeholder still breaks the app (a `[SENSITIVE]` Upstash URL throws at boot).
- OpenCode's Resend MCP server keeps no copy of the key. `scripts/resend-mcp.sh` reads
  `apps/platform/.env.local` at spawn time and exports `RESEND_API_KEY` and
  `SENDER_EMAIL_ADDRESS` before starting the server. Rotate the key in that env file; do not
  add it to OpenCode's service environment (`opencode service set env`).

<!-- VERCEL PLUGIN END -->

<!-- VERCEL SECURITY REVIEW START -->
# Vercel Security Review

Vercel Agent's Security Review statically scans pushes and files findings in the team's
**Vulnerabilities** dashboard. It is **supplementary**: it does not replace Greptile + CodeRabbit
per PR (see "Pull Request Merge Policy") or the recurring cadence in
`docs/security/sweep-protocol.md`.

- Runbook (enablement, triage, severity SLAs, cost, rollback):
  `docs/security/vercel-security-review.md`
- Policy text that must be pasted into **Settings → Agent → Security Reviews → Policy**:
  `docs/security/vercel-security-review-policy.md` — edit the file first, then re-paste.
- Triage automation: `node scripts/security-review-triage.mjs` (dry run by default, `--apply` to
  open Linear issues, skips anything already carrying a `security-review-ref` marker).
- Status: **enabled** for the three live projects. The team-level toggle was verified by comparing
  the CLI result against a team without the feature; project selection and the policy paste are
  dashboard-only. Do not describe the policy as active without checking the dashboard.

Hard rules:

- **Never run `vercel security vulnerabilities` or `vercel security check` in CI, and never put
  their output on a public surface** — PR bodies or comments, commit messages, committed docs, CI
  logs or artifacts. This repository is public; both commands print source snippets, member
  emails, and security posture. Linear is private and is where the triage detail belongs; link the
  dashboard finding instead of quoting source snippets.
- Do not wire the triage script into a workflow for the same reason. Run it locally: right after a
  push whose commit shows a non-green `Vercel Security Review` check, or at the start of a Tier 2
  sweep.
- A finding marks that check **`failure`** (confirmed on PR #1021), so a red check is the
  notification — but it only links to the dashboard. Turning it into a Linear issue with the triage
  steps is still the script's job.
- Reviews are triggered by **Git pushes**, not pull requests, and are scoped per project root.
  The selected projects are the three live ones (`platform`, `marketing`,
  `huckleberry-drive`); the paused `mentorships-infra` duplicate is excluded so one push does not
  buy two reviews of the same tree.
- Every finding becomes a Linear issue (Critical/High: same week; Medium: next Tier 2 pass),
  or a `dismiss` with `--reason false-positive|accepted-risk` and a message. `accepted-risk`
  dismissals **also** get a Linear issue so the risk stays re-reviewable — a dismissal leaves no
  trace in git.
- A finding that requires changing Clerk is report-only. Nobody edits Clerk config to satisfy
  it without explicit approval (see "Clerk Changes Policy (Do Not Touch)").

<!-- VERCEL SECURITY REVIEW END -->

<!-- CONTEXT7 START -->
# Context7 Documentation

**Use Context7 for up-to-date library documentation**

When working with new libraries or unfamiliar APIs, add `use context7` to the prompt to get current, version-specific documentation and code examples.

## Usage

```
Build the upload API route. use context7
```

```
Configure the S3 client for Backblaze B2. use context7
```

## Libraries to use Context7 for

- Uppy (file uploads)
- AWS SDK for S3
- Backblaze B2 S3-compatible API
- Inngest (v4 functions, deferred functions, cron, event triggers)
- Trigger.dev tasks
- Recharts (charts)
- Convex (reactive database, queries, mutations, pagination, schema)
- TanStack React Query (useInfiniteQuery, useQuery, caching, debouncing patterns)
- Clerk (CLI, Backend API, Next.js SDK, webhooks)
- GitHub (REST API, Actions, repository management)
- GitHub CLI (`gh` command usage, PR creation, issue management)
- Vercel (deployment, CLI, configuration, hosting)

<!-- CONTEXT7 END -->

<!-- SUPABASE SSH DOCS START -->
# Supabase Documentation

When working with Supabase features in this project, use the Supabase docs over SSH:

```bash
ssh supabase.sh cat /supabase/docs/guides/platform/ssl-enforcement.md
ssh supabase.sh grep "branching" /supabase/docs/
```

Or add to agent instructions:
```bash
ssh supabase.sh agents
```

Reference: https://supabase.sh
<!-- SUPABASE SSH DOCS END -->

<!-- FIRECRAWL LOCAL START -->
# Firecrawl Local (default free research lane)

Use Firecrawl Local for ad-hoc public-web research and page capture. The Rust
binary is installed outside the repo at `/home/sprite/.cargo/bin/firecrawl-local`
(`v0.1.1` on current Sprites; not a repo dependency, so forks from older
checkpoints may need the coordinator to copy it in first).

Keyless search uses Firecrawl Cloud's search index without an API key
(rate-limited — keep queries minimal):

```bash
env -u FIRECRAWL_API_KEY /home/sprite/.cargo/bin/firecrawl-local search "Firecrawl Local keyless search changelog"
```

Local-only scrape fetches and renders on this machine. `FIRECRAWL_CLOUD=off`
disables cloud fallback; no API key is needed or injected:

```bash
env -u FIRECRAWL_API_KEY FIRECRAWL_CLOUD=off \
  /home/sprite/.cargo/bin/firecrawl-local scrape https://example.com --markdown
```

Omit `--markdown` for the Firecrawl-shaped JSON envelope and verify the source:

```bash
env -u FIRECRAWL_API_KEY FIRECRAWL_CLOUD=off \
  /home/sprite/.cargo/bin/firecrawl-local scrape https://example.com \
  | jq '{success, source: .data.source, status: .data.metadata.statusCode}'
# expected: {"success": true, "source": "local", "status": 200}
```

The same binary also supports local `crawl` and `map`. Keyless search reports
`source: "firecrawl-cloud"` because there is no local search index; local
scrape/crawl/map with `FIRECRAWL_CLOUD=off` must report `data.source: "local"`.

Caveats:

- Never inject, configure, or commit a Firecrawl cloud API key for this lane.
  Never print keys, tokens, or auth headers.
- Do not use cloud fallback as evidence for a local scrape; keep
  `FIRECRAWL_CLOUD=off` set for local-only work.
- Keyless search is rate-limited and goes to Firecrawl Cloud by design. If it
  is rate-limited, stop and retry later rather than adding a key.
- Bot-protected or JavaScript-heavy pages may need the local browser; use
  `--browser` options or `--public-only` for untrusted URLs. Cloud fallback
  requires explicit operator approval and the relevant Cloud setup.
<!-- FIRECRAWL LOCAL END -->

<!-- convex-ai-start -->

This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read
`convex/_generated/ai/guidelines.md` first** for important guidelines on
how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running
`npx convex ai-files install`.

<!-- convex-ai-end -->

## Workspace Safety Policy

**NEVER delete, move, or discard untracked files or uncommitted working-directory changes without explicit user permission.**

- Untracked files and uncommitted changes belong to the user's current work. They may be part of another branch, another PR, or local work in progress.
- When you need to create an isolated branch or PR, preserve the existing working directory first:
  - `git stash` modified files
  - Move untracked files to a temporary location outside the repo (e.g., `/tmp/...`) and restore them afterward
  - Or ask the user before touching anything
- If you must switch branches, confirm whether to stash or preserve local changes first. Do not assume untracked files are disposable.
- If you accidentally delete or lose user work, stop immediately, report exactly what was lost, and do not continue until the user responds.

## Parallel Session Collision Prevention

When more than one agent or session is operating in this repo at the same time, untracked files and uncommitted edits are vulnerable to silent loss. The pattern that bit this repo (Sept 2026, `workspaceStorage` PR 1): a parallel session on a different branch ran `convex codegen`, which swept untracked WIP out of `_generated/`; around the same time a branch switch in another session removed the untracked source files from the working tree. Both events were individually reasonable; together they erased several hours of uncommitted work.

**Hard rules for any agent working in this repo:**

- **Commit before you walk away.** If the user has confirmed a set of files is in-progress for a feature, the next action is `git add` + commit to a topic branch — never leave it as floating untracked work. A WIP commit on `feat/<topic>` is better than a clean working tree.
- **Never run `git checkout <branch>` in another agent's session.** A checkout resets the working tree and removes untracked files visible to other sessions. If you need a different branch, either (a) ask the operator to coordinate, or (b) open a worktree: `git worktree add ../<repo>-<branch> <branch>`.
- **Never `git stash --include-untracked` an agent's WIP.** Stashing hides work-in-progress from other sessions and from `git status`; the other session can `git stash pop` against the wrong base and corrupt the WIP.
- **Treat `_generated/` and other regenerated directories as scratch.** `convex codegen`, `drizzle-kit generate`, `prisma generate`, etc. may sweep WIP out of these dirs on a different branch. Real edits belong in source files, not generated ones.
- **Name new modules after the topic.** `convex/workspaceStorage.ts` for workspace-storage PR 1 is obviously owned; an unnamed `convex/util.ts` is not. Make ownership visible.

**Operational policy for the operator running multiple sessions:**

- Coordinate which session owns which topic before starting. Write the assignment in Linear or a comment so both sessions can read it.
- Prefer one agent per topic. Two agents on the same PR is coordination cost without value.
- If you need to switch the working tree to a different branch while another session has WIP, ask that session to commit or move files to `/tmp/` first.

**If a collision has already happened:**

1. Stop and report exactly what is lost (file paths, approximate content, what branch each session was on).
2. Do NOT silently rewrite — the operator may have had context that the colliding work was correct as-is.
3. Wait for explicit confirmation before recreating.

## CLI Execution Policy

**NEVER stop after presenting an npx/npm/pnpm command. ALWAYS continue to execute the command.**

When presenting a CLI command (especially npx commands), do not stop or wait for the user to run it. Execute the command immediately and continue to the next step. The user should not have to copy-paste and run commands manually.

If multiple commands are needed in sequence, run them all without stopping.
