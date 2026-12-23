#!/usr/bin/env python3
"""Self-contained policy + fixture tests for .github/workflows/fast-forward-guard.yml.

Step 87/Dee approved allowing convex/schema.ts, convex/_generated/**, and
docs/runbooks/** through the selective-promotion path while retaining all
other high-risk path denials and the fail-closed caps/linear/patch-id checks.

Step 100/Dee approved 2026-12-22 adding a narrow exact-path allowance for
root `.env.example` only and the exact Next.js #1350 package/lock paths via
`allowed_exact_paths` checked before deny_patterns by exact string membership.
All other `.env*`/nested `.env.example`, other package.json/lockfiles,
workspace, vercel, auth.config, AGENTS.md, greptile-cost-policy, and `.github/`
remain denied; caps/linear/patch-id checks are unchanged.

The policy helper lives under the self-protected `.github/scripts/` tree
(covered by CODEOWNERS and the `.github/` path denial) so selective
promotions cannot modify it.

The script extracts the deny_patterns list, allowed_exact_paths set, and the
selective-guard Python block from the actual workflow file, so tests fail if
the workflow and policy drift. It performs no network access and makes no
repository changes.
"""
from __future__ import annotations

import ast
import os
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "fast-forward-guard.yml"

EXPECTED_DENY_PATTERNS = [
    r"^\.github/",
    r"(^|/)\.env(\..*)?$",
    r"^deploy-prod\.env\.example$",
    r"(^|/)package\.json$",
    r"(^|/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lock|bun\.lockb|npm-shrinkwrap\.json)$",
    r"^pnpm-workspace\.yaml$",
    r"(^|/)vercel\.json$",
    r"^convex/auth\.config\.[A-Za-z0-9]+$",
    r"^AGENTS\.md$",
    r"^docs/greptile-cost-policy\.md$",
]

EXPECTED_ALLOWED_EXACT_PATHS = [
    ".env.example",
    "package.json",
    "apps/home/package.json",
    "apps/huckleberry-drive/package.json",
    "apps/marketing/package.json",
    "apps/platform/package.json",
    "apps/web/package.json",
    "packages/db/package.json",
    "packages/ui/package.json",
    "pnpm-lock.yaml",
]

ALLOWED_PATHS = [
    "convex/schema.ts",
    "convex/_generated/api.d.ts",
    "convex/_generated/api.js",
    "docs/runbooks/deploy-promotion.md",
    "docs/runbooks/nested/new-runbook.md",
    *EXPECTED_ALLOWED_EXACT_PATHS,
]

DENIED_PATHS = [
    ".github/workflows/fast-forward-guard.yml",
    ".github/scripts/check-fast-forward-guard-policy.py",
    ".github/actions/setup-pnpm/action.yml",
    ".env",
    ".env.local",
    ".env.production",
    "apps/platform/.env.local",
    "apps/huckleberry-drive/.env.example",
    "deploy-prod.env.example",
    "convex/auth.config.ts",
    "convex/auth.config.js",
    "package-lock.json",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "npm-shrinkwrap.json",
    "pnpm-workspace.yaml",
    "vercel.json",
    "apps/platform/vercel.json",
    "packages/storage/package.json",
    "apps/not-listed/package.json",
    "AGENTS.md",
    "docs/greptile-cost-policy.md",
]

# Exact path sets from PR #1343 (#55 staging support inbox alerting) and
# PR #1342 (#52 staging recording-health scheduling) for honest re-evaluation.
PR_55_PATHS = [
    "apps/platform/app/api/inngest/route.ts",
    "apps/platform/inngest/functions/support-inbox-shadow.test.ts",
    "apps/platform/inngest/functions/support-inbox-shadow.ts",
    "convex/_generated/api.d.ts",
    "convex/http.ts",
    "convex/lib/supportInboxDigest.ts",
    "convex/lib/supportInboxPolicy.ts",
    "convex/schema.ts",
    "convex/supportInboxShadow.test.ts",
    "convex/supportInboxShadow.ts",
    "docs/runbooks/support-inbox-alerting-shadow.md",
    "scripts/support-inbox-shadow-dry-run.ts",
    "tests/unit/fixtures/support-inbox-shadow.ts",
    "tests/unit/support-inbox-shadow-policy.test.ts",
]
PR_52_PATHS = [
    ".env.example",
    "convex/_generated/api.d.ts",
    "convex/crons.ts",
    "convex/http.ts",
    "convex/lib/recordingHealthDigest.ts",
    "convex/lib/recordingHealthPolicy.ts",
    "convex/recordingHealth.test.ts",
    "convex/recordingHealth.ts",
    "convex/recordingHealthDigest.ts",
    "convex/schema.ts",
    "scripts/recording-health-scheduling-dry-run.ts",
    "src/trigger/lib/recording-health-convex-client.ts",
    "src/trigger/lib/recording-health-scheduling.ts",
    "src/trigger/recording-health-check.ts",
    "src/trigger/recording-health-digest.ts",
    "src/trigger/recording-health-sweep.ts",
    "tests/unit/recording-health-convex-client.test.ts",
    "tests/unit/recording-health-digest.test.ts",
    "tests/unit/recording-health-scheduling.test.ts",
    "tests/unit/recording-health-task-config.test.ts",
]

HEAD_REF = "promote/selective-q88-guard-policy-test-20261220"


def workflow_text() -> str:
    return WORKFLOW_PATH.read_text(encoding="utf-8")


def extract_guard_python(text: str) -> str:
    lines = text.splitlines()
    marker = "python3 - <<'PY'"
    start = next((i for i, line in enumerate(lines) if marker in line), None)
    if start is None:
        raise AssertionError("selective guard Python heredoc not found")
    body: list[str] = []
    for line in lines[start + 1 :]:
        if line.strip() == "PY":
            break
        body.append(line)
    else:
        raise AssertionError("selective guard Python heredoc terminator not found")
    code = textwrap.dedent("\n".join(body)) + "\n"
    if "deny_patterns = [" not in code or "write_summary(\"selective exception\")" not in code:
        raise AssertionError("extracted Python block does not look like the selective guard")
    return code


def extract_deny_patterns(code: str) -> list[str]:
    lines = code.splitlines()
    start = next((i for i, line in enumerate(lines) if line.strip() == "deny_patterns = ["), None)
    if start is None:
        raise AssertionError("deny_patterns list not found in guard Python block")
    patterns: list[str] = []
    for line in lines[start + 1 :]:
        stripped = line.strip()
        if stripped == "]":
            return patterns
        if not stripped or stripped.startswith("#"):
            continue
        literal = stripped.rstrip(",")
        value = ast.literal_eval(literal)
        if not isinstance(value, str):
            raise AssertionError(f"non-string deny pattern: {literal}")
        patterns.append(value)
    raise AssertionError("unterminated deny_patterns list")


def extract_allowed_exact_paths(code: str) -> list[str]:
    lines = code.splitlines()
    start = next((i for i, line in enumerate(lines) if line.strip() == "allowed_exact_paths = {"), None)
    if start is None:
        raise AssertionError("allowed_exact_paths set not found in guard Python block")
    paths: list[str] = []
    for line in lines[start + 1 :]:
        stripped = line.strip()
        if stripped == "}":
            return paths
        if not stripped or stripped.startswith("#"):
            continue
        literal = stripped.rstrip(",")
        value = ast.literal_eval(literal)
        if not isinstance(value, str):
            raise AssertionError(f"non-string allowed exact path: {literal}")
        paths.append(value)
    raise AssertionError("unterminated allowed_exact_paths set")


def matched_patterns(path: str, patterns: list[str]) -> list[str]:
    return [pattern for pattern in patterns if re.search(pattern, path)]


def effective_matches(path: str, patterns: list[str], allowed_exact_paths: set[str]) -> list[str]:
    if path in allowed_exact_paths:
        return []
    return matched_patterns(path, patterns)


def validate_yaml_syntax() -> str:
    ruby = shutil.which("ruby")
    if not ruby:
        return "skipped (ruby not available)"
    result = subprocess.run(
        [
            ruby,
            "-e",
            'require "yaml"; YAML.safe_load(File.read(ARGV[0]), aliases: true); puts "yaml-ok"',
            str(WORKFLOW_PATH),
        ],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0 or "yaml-ok" not in result.stdout:
        raise AssertionError(
            f"workflow YAML syntax validation failed: {result.stderr.strip() or result.stdout.strip()}"
        )
    return "ruby YAML.safe_load ok"


def git_env(repo: Path) -> dict[str, str]:
    env = os.environ.copy()
    env.update(
        {
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": "Guard Policy Fixture",
            "GIT_AUTHOR_EMAIL": "guard-policy@example.invalid",
            "GIT_COMMITTER_NAME": "Guard Policy Fixture",
            "GIT_COMMITTER_EMAIL": "guard-policy@example.invalid",
            "GIT_TERMINAL_PROMPT": "0",
        }
    )
    return env


def git(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.excludesFile=/dev/null", *args],
        cwd=repo,
        env=git_env(repo),
        capture_output=True,
        text=True,
    )
    if check and result.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {result.stderr.strip()}")
    return result


def write_files(repo: Path, files: dict[str, str | bytes]) -> None:
    for relative, content in files.items():
        target = repo / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, bytes):
            target.write_bytes(content)
        else:
            target.write_text(content, encoding="utf-8")


def commit_all(repo: Path, message: str) -> str:
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", message)
    return git(repo, "rev-parse", "HEAD").stdout.strip()


def init_repo(root: Path) -> tuple[Path, str]:
    repo = root
    repo.mkdir(parents=True, exist_ok=True)
    git(repo, "init", "-q")
    (repo / "README.md").write_text("# guard policy fixture\n", encoding="utf-8")
    base = commit_all(repo, "base")
    return repo, base


def make_fixture(
    repo: Path,
    *,
    staging_files: dict[str, str | bytes],
    head_files: dict[str, str | bytes] | None = None,
    merge: bool = False,
) -> tuple[Path, str, str]:
    repo, base = init_repo(repo)
    if merge:
        git(repo, "checkout", "-q", "-b", "side", base)
        write_files(repo, {"docs/runbooks/side.md": "side\n"})
        commit_all(repo, "side change")
        git(repo, "checkout", "-q", "-b", "head", base)
        write_files(repo, {"docs/runbooks/head.md": "head\n"})
        commit_all(repo, "head change")
        git(repo, "merge", "--no-ff", "-q", "-m", "merge fixture", "side")
        head = git(repo, "rev-parse", "HEAD").stdout.strip()
        git(repo, "update-ref", "refs/remotes/origin/staging", base)
    else:
        git(repo, "checkout", "-q", "-b", "staging-fixture", base)
        write_files(repo, staging_files)
        staging_sha = commit_all(repo, "staging change")
        git(repo, "checkout", "-q", "-b", "head", base)
        write_files(repo, head_files if head_files is not None else staging_files)
        head = commit_all(repo, "head change")
        git(repo, "update-ref", "refs/remotes/origin/staging", staging_sha)
    git(repo, "update-ref", "refs/remotes/origin/main", base)
    return repo, base, head


def run_guard_fixture(
    guard_python: str,
    name: str,
    *,
    staging_files: dict[str, str | bytes],
    head_files: dict[str, str | bytes] | None = None,
    merge: bool = False,
) -> tuple[int, str, str, str]:
    with tempfile.TemporaryDirectory(prefix=f"guard-policy-{name}-") as tmp:
        repo, base, head = make_fixture(
            Path(tmp) / "repo",
            staging_files=staging_files,
            head_files=head_files,
            merge=merge,
        )
        summary_path = Path(tmp) / "summary.md"
        summary_path.write_text("", encoding="utf-8")
        env = os.environ.copy()
        env.update(
            {
                "GITHUB_STEP_SUMMARY": str(summary_path),
                "HEAD_SHA": head,
                "BASE_SHA": base,
                "HEAD_REF": HEAD_REF,
                "SELECTIVE_LABELS": "selective-promotion",
            }
        )
        result = subprocess.run(
            [sys.executable, "-"],
            input=guard_python,
            text=True,
            cwd=repo,
            env=env,
            capture_output=True,
        )
        summary = summary_path.read_text(encoding="utf-8")
        return result.returncode, result.stdout + result.stderr, summary, name


def assert_fixture_pass(
    guard_python: str, name: str, **fixture_kwargs: object
) -> str:
    code, output, summary, _ = run_guard_fixture(
        guard_python, name, **fixture_kwargs
    )
    assert code == 0, f"{name}: expected pass, got exit {code}: {output}\n{summary}"
    assert "SELECTIVE EXCEPTION APPROVED" in output, f"{name}: missing approval output: {output}"
    assert "- decision: selective exception" in summary, f"{name}: missing summary decision:\n{summary}"
    assert "- denylist: pass" in summary, f"{name}: missing denylist pass:\n{summary}"
    assert "- caps: pass" in summary, f"{name}: missing caps pass:\n{summary}"
    return f"{name}: PASS"


def assert_fixture_fail(
    guard_python: str, name: str, expected_fragment: str, **fixture_kwargs: object
) -> str:
    code, output, summary, _ = run_guard_fixture(
        guard_python, name, **fixture_kwargs
    )
    assert code != 0, f"{name}: expected fail, got exit 0: {output}\n{summary}"
    assert "- decision: fail" in summary, f"{name}: missing fail summary:\n{summary}"
    assert expected_fragment in output or expected_fragment in summary, (
        f"{name}: expected {expected_fragment!r} in output/summary:\n{output}\n{summary}"
    )
    return f"{name}: expected FAIL ({expected_fragment})"


def main() -> None:
    text = workflow_text()
    guard_python = extract_guard_python(text)
    patterns = extract_deny_patterns(guard_python)
    allowed_exact = extract_allowed_exact_paths(guard_python)
    allowed_exact_set = set(allowed_exact)
    results: list[str] = []

    # 1. Exact deny-pattern and exact-allowlist policy.
    assert patterns == EXPECTED_DENY_PATTERNS, (
        "deny_patterns drifted from approved policy:\n"
        f"expected={EXPECTED_DENY_PATTERNS}\nactual={patterns}"
    )
    results.append("deny_patterns exact Step87 set (10 patterns): PASS")

    assert len(allowed_exact) == len(allowed_exact_set) and allowed_exact == EXPECTED_ALLOWED_EXACT_PATHS, (
        "allowed_exact_paths drifted from approved Step100 policy:\n"
        f"expected={EXPECTED_ALLOWED_EXACT_PATHS}\nactual={allowed_exact}"
    )
    results.append("allowed_exact_paths exact Step100 set (10 paths): PASS")

    for path in ALLOWED_PATHS:
        matched = effective_matches(path, patterns, allowed_exact_set)
        assert not matched, f"allowed path unexpectedly denied: {path}: {matched}"
    results.append(f"allowed paths pass effective policy ({len(ALLOWED_PATHS)}): PASS")

    for path in DENIED_PATHS:
        assert path not in allowed_exact_set, f"denied path unexpectedly in allowed exact set: {path}"
        matched = effective_matches(path, patterns, allowed_exact_set)
        assert matched, f"denied path unexpectedly allowed: {path}"
    results.append(f"denied paths fail effective policy ({len(DENIED_PATHS)}): PASS")

    # 2. Honest re-evaluation of #55 and #52 path sets against effective policy.
    # #52 is allowed by policy now but is NOT being promoted.
    pr55_matches = {p: effective_matches(p, patterns, allowed_exact_set) for p in PR_55_PATHS}
    assert all(not matches for matches in pr55_matches.values()), pr55_matches
    pr52_matches = {p: effective_matches(p, patterns, allowed_exact_set) for p in PR_52_PATHS}
    assert all(not matches for matches in pr52_matches.values()), pr52_matches
    results.append("#55 and #52 path sets pass effective policy (#52 NOT being promoted): PASS")

    # 3. Workflow YAML syntax and that the workflow runs this policy test.
    results.append(f"workflow YAML syntax: {validate_yaml_syntax()}")
    assert "python3 .github/scripts/check-fast-forward-guard-policy.py" in text, (
        "fast-forward-guard workflow must run .github/scripts/check-fast-forward-guard-policy.py"
    )
    results.append("workflow runs .github/scripts/check-fast-forward-guard-policy.py: PASS")

    # 4. Full extracted-workflow fixture tests (real git repos, patch-id match).
    allowed_files = {
        "convex/schema.ts": "// schema fixture\n",
        "convex/_generated/api.d.ts": "// generated fixture\n",
        "docs/runbooks/policy-test.md": "# runbook fixture\n",
    }
    results.append(
        assert_fixture_pass(
            guard_python,
            "allowed-schema-generated-runbook",
            staging_files=allowed_files,
        )
    )

    results.append(
        assert_fixture_pass(
            guard_python,
            "allowed-exact-env-and-nextjs-paths",
            staging_files={path: f"# fixture {path}\n" for path in EXPECTED_ALLOWED_EXACT_PATHS},
        )
    )
    results.append(
        assert_fixture_pass(
            guard_python,
            "pr55-path-set",
            staging_files={path: f"# fixture {path}\n" for path in PR_55_PATHS},
        )
    )
    results.append(
        assert_fixture_pass(
            guard_python,
            "pr52-path-set-allowed-not-promoted",
            staging_files={path: f"# fixture {path}\n" for path in PR_52_PATHS},
        )
    )

    for path in [
        ".github/workflows/fast-forward-guard.yml",
        ".github/scripts/check-fast-forward-guard-policy.py",
        ".env",
        ".env.local",
        ".env.production",
        "apps/huckleberry-drive/.env.example",
        "deploy-prod.env.example",
        "packages/storage/package.json",
        "package-lock.json",
        "convex/auth.config.ts",
        "vercel.json",
        "docs/greptile-cost-policy.md",
    ]:
        safe_name = path.replace("/", "-").replace(".", "_")
        results.append(
            assert_fixture_fail(
                guard_python,
                f"denied-{safe_name}",
                f"denied path changed by selective promotion: {path}",
                staging_files={path: "fixture\n"},
            )
        )

    results.append(
        assert_fixture_fail(
            guard_python,
            "cap-over-50-files",
            "max=50",
            staging_files={f"docs/runbooks/cap-file-{i:02d}.md": "line\n" for i in range(51)},
        )
    )
    large_lines = "\n".join(f"line {i}" for i in range(10001)) + "\n"
    results.append(
        assert_fixture_fail(
            guard_python,
            "cap-over-10000-lines",
            "max=10000",
            staging_files={"docs/runbooks/large.md": large_lines},
        )
    )
    results.append(
        assert_fixture_fail(
            guard_python,
            "cap-binary",
            "binary diffs are not allowed",
            staging_files={"docs/runbooks/blob.bin": b"\x00\x01\x02\xff\x00"},
        )
    )
    results.append(
        assert_fixture_fail(
            guard_python,
            "no-merge-commits",
            "merge/root commits are not allowed",
            staging_files={},
            merge=True,
        )
    )
    results.append(
        assert_fixture_fail(
            guard_python,
            "patch-id-divergent-content",
            "is not equivalent to any commit reachable from origin/staging",
            staging_files={"docs/runbooks/divergent.md": "staging content\n"},
            head_files={"docs/runbooks/divergent.md": "different head content\n"},
        )
    )
    results.append(
        assert_fixture_fail(
            guard_python,
            "patch-id-verbatim-whitespace",
            "is not equivalent to any commit reachable from origin/staging",
            staging_files={"docs/runbooks/whitespace.md": "same\n"},
            head_files={"docs/runbooks/whitespace.md": "same \n"},
        )
    )

    print("Fast-forward guard policy check")
    print(f"workflow: {WORKFLOW_PATH}")
    for line in results:
        print(f"  PASS: {line}")
    print(f"All {len(results)} checks passed.")


if __name__ == "__main__":
    main()
