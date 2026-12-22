import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard the Convex 1.52 staging soak exit path:
 *  - Environment variables declared in `convex/convex.config.ts` must stay in
 *    sync with the generated `Env` type in `convex/_generated/server.d.ts`.
 *  - Declared variables must be read through the typed `env` export from
 *    `_generated/server`, not raw `process.env`.
 *  - Deprecated `signJwt` APIs must not be introduced; this app authenticates
 *    with Clerk-issued JWTs and uses typed env for configuration.
 */

// Vitest runs from the repo root; resolve from cwd (jsdom import.meta.url is http://).
const ROOT = process.cwd();
const CONVEX_DIR = resolve(ROOT, "convex");
const CONFIG_FILE = resolve(CONVEX_DIR, "convex.config.ts");
const GENERATED_SERVER_DTS = resolve(CONVEX_DIR, "_generated/server.d.ts");
const PLATFORM_ENV_KEYS = new Set(["CONVEX_CLOUD_URL", "CONVEX_SITE_URL"]);

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "_generated") continue;
      files.push(...collectTsFiles(fullPath));
    } else if (entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

function declaredEnvKeys(): string[] {
  const source = readFileSync(CONFIG_FILE, "utf8");
  const keys = [
    ...source.matchAll(/^\s{4}([A-Z][A-Z0-9_]*):\s*v\./gm),
  ].map((match) => match[1]);
  return [...new Set(keys)].sort();
}

function generatedEnvKeys(): string[] {
  const source = readFileSync(GENERATED_SERVER_DTS, "utf8");
  const keys = [
    ...source.matchAll(/^\s{2}readonly ([A-Z][A-Z0-9_]*):/gm),
  ].map((match) => match[1]);
  return [...new Set(keys)].sort();
}

describe("Convex typed env contract", () => {
  it("declares the same env keys as the generated Env type", () => {
    const declared = declaredEnvKeys();
    expect(declared.length).toBeGreaterThan(0);
    const generated = generatedEnvKeys().filter(
      (key) => !PLATFORM_ENV_KEYS.has(key),
    );
    expect(generated).toEqual(declared);
  });

  it("reads every declared env var through the typed env export", () => {
    const declared = declaredEnvKeys();
    const runtimeFiles = collectTsFiles(CONVEX_DIR).filter(
      (file) =>
        resolve(file) !== CONFIG_FILE &&
        !file.endsWith(".test.ts") &&
        !file.endsWith("_generated/api.d.ts") &&
        !file.endsWith("_generated/dataModel.d.ts"),
    );
    const source = runtimeFiles
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");

    const missing = declared.filter(
      (key) => !new RegExp(`\\benv\\.${key}\\b`).test(source),
    );
    expect(
      missing,
      "Declare and read Convex env vars via the typed `env` export from `./_generated/server`.",
    ).toEqual([]);
  });

  it("does not use the deprecated signJwt APIs", () => {
    const files = collectTsFiles(CONVEX_DIR);
    const offenders = files
      .map((file) => ({
        file: relative(ROOT, file),
        source: readFileSync(file, "utf8"),
      }))
      .filter(({ source }) => /\bsignJwt\b|\bsign_jwt\b/i.test(source))
      .map(({ file }) => file);

    expect(
      offenders,
      "Do not add signJwt usage; Clerk issues app JWTs and typed env is the dev/config exit path.",
    ).toEqual([]);
  });
});
