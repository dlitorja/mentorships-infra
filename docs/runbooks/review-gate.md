# Review Gate — primary, fallback, and emergency bypass

**Applies to:** every PR into `staging` or `main`.
**Gate:** `.github/workflows/review-gate.yml` → `Review Gate`.

## Reviewers

| Role | Reviewer | What counts |
|---|---|---|
| Primary | **Greptile** | `Greptile Review` check from Greptile's GitHub App (`867647`) on the **current head SHA**. Green, `neutral`, or `skipped` all satisfy the gate. |
| Fallback | **Claude Code** | `Claude Review` job from `.github/workflows/claude-review.yml` on the **current head SHA**; only `success` counts. |
| Supplementary | CodeRabbit | Not part of the gate; useful comments only. |

The gate passes when **either** reviewer satisfies its rule. A failed or missing Greptile check no longer blocks if Claude Review passes, and a failed or missing Claude Review does not block if Greptile passes. If neither has reviewed the head SHA, the gate fails.

## Timing

- Greptile normally posts in **2–3 minutes** in this repo.
- The gate waits **15 minutes** for a missing review before failing. This replaces the old 7-minute grace period that caused the Dec 7 timeout when a PR was updated with a new head SHA.
- A review that is actively running gets up to **30 minutes**.

If the gate fails because a merge/staging update produced a new head SHA:

1. Comment `@greptileai review` to ask Greptile to review the new head.
2. Or let `Claude Review` run on the new head.
3. The `pull_request_review` event re-runs the gate when a review is posted.

## Claude Review fallback

Workflow: `.github/workflows/claude-review.yml`
Model: `claude-sonnet-5-5`
Cost controls: `--max-turns 8`, `--max-budget-usd 0.50` per review.
Scope: review-only. The job has read-only repo permissions and is restricted to read/search tools and PR comments; it cannot approve, edit, commit, push, or merge.

### Required setup

The fallback needs both of these:

1. **Claude GitHub App installed on the repository** — https://github.com/apps/claude. The action fails with `Claude Code is not installed on this repository` without it. A repository admin installs it for `dlitorja/mentorships-infra`.
2. **Anthropic Console pay-as-you-go API key:**
   - **Secret name:** `ANTHROPIC_API_KEY`
   - **Where:** GitHub → repository → **Settings → Secrets and variables → Actions → Repository secrets → New repository secret**
   - It must be a repository secret, not an environment secret: PR workflows cannot read environment secrets without an environment approval, and the fallback must run on ordinary PRs.
   - Do not commit the key, put it in `.env`, or create a Claude subscription token for this workflow.

Until both are present, `Claude Review` fails and does not satisfy the gate; Greptile remains the primary path. The failure is expected setup noise, not a merge blocker when Greptile is green.

## Emergency bypass — both reviewers unavailable

Use only when **both** Greptile and Claude Review are unavailable and a merge cannot wait. A bypass is not an AI review; it is a recorded risk acceptance.

1. Add a PR **comment** with:
   - the reason both reviewers are unavailable,
   - a link to the incident/outage or status update,
   - the exact head SHA being merged,
   - who approved the bypass (Dee or the on-call operator),
   - the follow-up plan (re-review after recovery).
2. Apply the `no-greptile` or `skip-greptile` label to the PR. This makes the `Review Gate` pass by policy; it is the auditable bypass and is visible in the PR timeline.
3. Merge normally. Do not change branch protection just to get one PR through unless the label path itself is broken.
4. After recovery:
   - remove the label,
   - ask Greptile/Claude to review the merged head or open a follow-up review issue,
   - record the bypass in the incident/Linear issue.

Repo policy is that admins do not bypass protection on either branch. The
branch-protection API observed on 2026-12-23 reports `enforce_admins: false` on
both `main` and `staging` (see settings below), so the configuration alone does
not stop an admin; do not treat that as permission to bypass. Use the same PR
comment + label process on either branch; never force-push, delete, or edit
branch protection to get one PR through.

## Branch protection settings

`Review Gate` must be a required status check on both branches. The exact settings are recorded here for verification; they are not applied by code:

- **`main`:** required checks `Review Gate` + `Fast-forward guard`, strict/up-to-date. Already configured.
- **`staging`:** required checks `convex-codegen`, `typecheck-apps`, `typecheck-convex`, `build-apps`, `Review Gate`, + `Fast-forward guard`, strict/up-to-date. Already configured (observed 2026-12-23).
- Observed protection settings on both branches (read-only API, 2026-12-23): `enforce_admins: false`, `required_approving_review_count: 0`, `require_code_owner_reviews: false`, force pushes and deletions disabled. These are recorded for verification, not as a reason to bypass; repo policy still forbids admin/force/bypass and branch-protection edits. Enabling stricter review/admin enforcement is a separate maintainer branch-protection decision, not part of a docs change.
- `.github/CODEOWNERS` protects `/.github/ @dlitorja`, but CODEOWNERS review is advisory unless `require_code_owner_reviews` is enabled (currently observed false).
- Do **not** add `Claude Review` or `Greptile Review` individually as required checks. The single `Review Gate` is the either-reviewer contract; requiring one specific reviewer would reintroduce the stall this change removes.
