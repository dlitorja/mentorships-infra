import {
  execFileSync,
  spawnSync,
  type SpawnSyncReturns,
} from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

const SCRIPT = resolve(__dirname, "../../scripts/vercel-ignore-md-only.sh");
const PLATFORM_PROJECT_ID = "prj_Qcxbu6iZDxeUibBLGaydhOQ916pB";
const DRIVE_STAGING_PROJECT_ID = "prj_GVuxCAmsrsWbJzPsl3r7sAAx4Cwo";
const workDirs: string[] = [];

afterEach(() => {
  for (const dir of workDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "synthetic@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "synthetic@example.invalid",
    },
  }).trim();
}

function write(root: string, relativePath: string, contents: string): void {
  const fullPath = join(root, relativePath);
  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, contents);
}

function createRepo(): { root: string; rootDir: string; baseSha: string } {
  const root = mkdtempSync(join(tmpdir(), "vercel-ignore-md-"));
  workDirs.push(root);
  const rootDir = join(root, "apps", "platform");
  mkdirSync(rootDir, { recursive: true });
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "synthetic@example.invalid"]);
  git(root, ["config", "user.name", "Test"]);
  write(root, "apps/platform/src/app.ts", "export const app = true;\n");
  write(root, "README.md", "# Readme\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "initial"]);
  return { root, rootDir, baseSha: git(root, ["rev-parse", "HEAD"]) };
}

function commitFiles(
  root: string,
  changes: Record<string, string | null>,
  message: string,
): string {
  for (const [relativePath, contents] of Object.entries(changes)) {
    const fullPath = join(root, relativePath);
    if (contents === null) {
      unlinkSync(fullPath);
    } else {
      write(root, relativePath, contents);
    }
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

function runIgnore(
  rootDir: string,
  env: Record<string, string | undefined>,
): SpawnSyncReturns<string> {
  return spawnSync("bash", [SCRIPT], {
    cwd: rootDir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...env,
    },
  });
}

function previewEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    VERCEL_ENV: "preview",
    VERCEL_TARGET_ENV: "preview",
    VERCEL_GIT_COMMIT_REF: "feat/docs-only",
    VERCEL_PROJECT_ID: PLATFORM_PROJECT_ID,
    ...overrides,
  };
}

describe("vercel ignoreCommand Markdown-only preview skip", () => {
  test("cancels a preview build when every changed file is Markdown", () => {
    const { root, rootDir, baseSha } = createRepo();
    const headSha = commitFiles(
      root,
      {
        "README.md": "# Updated\n",
        "docs/notes/guide.md": "Guide\n",
      },
      "docs update",
    );
    const result = runIgnore(rootDir, previewEnv({
      VERCEL_GIT_PREVIOUS_SHA: baseSha,
      VERCEL_GIT_COMMIT_SHA: headSha,
    }));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("All changed files are Markdown");
  });

  test("builds when a code file and Markdown change together", () => {
    const { root, rootDir, baseSha } = createRepo();
    const headSha = commitFiles(
      root,
      {
        "README.md": "# Updated\n",
        "apps/platform/src/app.ts": "export const app = false;\n",
      },
      "mixed change",
    );
    const result = runIgnore(rootDir, previewEnv({
      VERCEL_GIT_PREVIOUS_SHA: baseSha,
      VERCEL_GIT_COMMIT_SHA: headSha,
    }));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Non-Markdown change detected");
  });

  test("builds when a code file is renamed to Markdown", () => {
    const { root, rootDir, baseSha } = createRepo();
    const headSha = commitFiles(
      root,
      {
        "apps/platform/src/app.ts": null,
        "docs/app.md": "export const app = true;\n",
      },
      "rename code to docs",
    );
    const result = runIgnore(rootDir, previewEnv({
      VERCEL_GIT_PREVIOUS_SHA: baseSha,
      VERCEL_GIT_COMMIT_SHA: headSha,
    }));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Non-Markdown change detected");
  });

  test("always builds production, staging refs, and custom staging environments", () => {
    const { root, rootDir, baseSha } = createRepo();
    const headSha = commitFiles(root, { "README.md": "# Updated\n" }, "docs update");

    for (const env of [
      previewEnv({
        VERCEL_ENV: "production",
        VERCEL_TARGET_ENV: "production",
        VERCEL_GIT_COMMIT_REF: "main",
        VERCEL_GIT_PREVIOUS_SHA: baseSha,
        VERCEL_GIT_COMMIT_SHA: headSha,
      }),
      previewEnv({
        VERCEL_GIT_COMMIT_REF: "main",
        VERCEL_GIT_PREVIOUS_SHA: baseSha,
        VERCEL_GIT_COMMIT_SHA: headSha,
      }),
      previewEnv({
        VERCEL_GIT_COMMIT_REF: "staging",
        VERCEL_GIT_PREVIOUS_SHA: baseSha,
        VERCEL_GIT_COMMIT_SHA: headSha,
      }),
      previewEnv({
        VERCEL_GIT_COMMIT_REF: "staging",
        VERCEL_TARGET_ENV: "staging",
        VERCEL_GIT_PREVIOUS_SHA: baseSha,
        VERCEL_GIT_COMMIT_SHA: headSha,
      }),
      previewEnv({
        VERCEL_GIT_COMMIT_REF: "feature",
        VERCEL_TARGET_ENV: "staging",
        VERCEL_GIT_PREVIOUS_SHA: baseSha,
        VERCEL_GIT_COMMIT_SHA: headSha,
      }),
      previewEnv({
        VERCEL_ENV: "development",
        VERCEL_TARGET_ENV: "development",
        VERCEL_GIT_PREVIOUS_SHA: baseSha,
        VERCEL_GIT_COMMIT_SHA: headSha,
      }),
    ]) {
      const result = runIgnore(rootDir, env);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("Not an eligible preview deployment");
    }
  });

  test("fails open when SHAs are missing or not present in the shallow clone", () => {
    const { root, rootDir, baseSha } = createRepo();
    const headSha = commitFiles(root, { "README.md": "# Updated\n" }, "docs update");
    const missingPrev = runIgnore(rootDir, previewEnv({
      VERCEL_GIT_COMMIT_SHA: headSha,
    }));
    expect(missingPrev.status).toBe(1);
    expect(missingPrev.stdout).toContain("Missing VERCEL_GIT_PREVIOUS_SHA");

    const unknownPrev = runIgnore(rootDir, previewEnv({
      VERCEL_GIT_PREVIOUS_SHA: "0".repeat(40),
      VERCEL_GIT_COMMIT_SHA: headSha,
    }));
    expect(unknownPrev.status).toBe(1);
    expect(unknownPrev.stdout).toContain("unavailable in shallow clone");

    const sameSha = runIgnore(rootDir, previewEnv({
      VERCEL_GIT_PREVIOUS_SHA: baseSha,
      VERCEL_GIT_COMMIT_SHA: baseSha,
    }));
    expect(sameSha.status).toBe(1);
    expect(sameSha.stdout).toContain("No changed files detected");
  });

  test("preserves the drive-staging build-only-on-staging rule", () => {
    const { root, rootDir, baseSha } = createRepo();
    const headSha = commitFiles(
      root,
      { "apps/platform/src/app.ts": "export const app = false;\n" },
      "code change",
    );

    const stagingResult = runIgnore(rootDir, previewEnv({
      VERCEL_PROJECT_ID: DRIVE_STAGING_PROJECT_ID,
      VERCEL_GIT_COMMIT_REF: "staging",
      VERCEL_GIT_PREVIOUS_SHA: baseSha,
      VERCEL_GIT_COMMIT_SHA: headSha,
    }));
    expect(stagingResult.status).toBe(1);
    expect(stagingResult.stdout).toContain("building staging branch");

    const featureResult = runIgnore(rootDir, previewEnv({
      VERCEL_PROJECT_ID: DRIVE_STAGING_PROJECT_ID,
      VERCEL_GIT_COMMIT_REF: "feature/code",
      VERCEL_GIT_PREVIOUS_SHA: baseSha,
      VERCEL_GIT_COMMIT_SHA: headSha,
    }));
    expect(featureResult.status).toBe(0);
    expect(featureResult.stdout).toContain("ignoring non-staging ref");
  });
});
