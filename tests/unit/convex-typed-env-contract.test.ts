import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Guard the Convex 1.52 staging soak exit path:
 *  - Environment variables declared in `convex/convex.config.ts` must stay in
 *    sync with the generated `Env` type in `convex/_generated/server.d.ts`.
 *  - Declared variables must be read through the typed `env` export from
 *    `_generated/server`, never via raw `process.env` reads (dot, bracket,
 *    destructuring, or aliases).
 *  - Deprecated `signJwt` APIs must not be introduced; this app authenticates
 *    with Clerk-issued JWTs and uses typed env for configuration.
 */

// Vitest runs from the repo root; resolve from cwd (jsdom import.meta.url is http://).
const ROOT = process.cwd();
const CONVEX_DIR = resolve(ROOT, "convex");
const CONFIG_FILE = resolve(CONVEX_DIR, "convex.config.ts");
const GENERATED_SERVER_DTS = resolve(CONVEX_DIR, "_generated/server.d.ts");
const PLATFORM_ENV_KEYS = new Set(["CONVEX_CLOUD_URL", "CONVEX_SITE_URL"]);

type EnvReadAnalysis = {
  rawReads: Array<{ key: string; line: number; snippet: string }>;
  typedReads: string[];
  importsTypedEnv: boolean;
};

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

function runtimeSourceFiles(): string[] {
  return collectTsFiles(CONVEX_DIR).filter(
    (file) =>
      resolve(file) !== CONFIG_FILE &&
      !file.endsWith(".test.ts") &&
      !file.endsWith("_generated/api.d.ts") &&
      !file.endsWith("_generated/dataModel.d.ts"),
  );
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

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function staticPropertyName(node: ts.Expression): string | undefined {
  const unwrapped = unwrapExpression(node);
  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    return unwrapped.text;
  }
  return undefined;
}

function isProcessIdentifier(node: ts.Expression): boolean {
  const unwrapped = unwrapExpression(node);
  return ts.isIdentifier(unwrapped) && unwrapped.text === "process";
}

/** Match `process.env`, `process?.env`, or `process["env"]`. */
function isProcessEnvExpression(node: ts.Expression): boolean {
  const unwrapped = unwrapExpression(node);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return (
      isProcessIdentifier(unwrapped.expression) &&
      unwrapped.name.text === "env"
    );
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    return (
      isProcessIdentifier(unwrapped.expression) &&
      staticPropertyName(unwrapped.argumentExpression) === "env"
    );
  }
  return false;
}

function collectBindingKeys(name: ts.BindingName, keys: Set<string>, out: string[]): void {
  if (ts.isIdentifier(name)) {
    if (keys.has(name.text)) out.push(name.text);
    return;
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const element of name.elements) {
      const propertyName = element.propertyName
        ? ts.isIdentifier(element.propertyName) ||
          ts.isStringLiteral(element.propertyName)
          ? element.propertyName.text
          : undefined
        : ts.isIdentifier(element.name)
          ? element.name.text
          : undefined;
      if (propertyName && keys.has(propertyName)) out.push(propertyName);
      if (ts.isObjectBindingPattern(element.name)) {
        collectBindingKeys(element.name, keys, out);
      }
    }
  }
}

/**
 * AST-based contract check. Finds raw reads of declared keys through:
 *  - `process.env.KEY` / `process.env?.KEY`
 *  - `process.env["KEY"]` / `process.env['KEY']` / template literal key
 *  - `const { KEY, OTHER: alias } = process.env`
 *  - `({ KEY } = process.env)`
 *  - aliases such as `const p = process.env; p.KEY`
 */
function analyzeEnvReads(
  fileName: string,
  source: string,
  declaredKeys: string[],
): EnvReadAnalysis {
  const keys = new Set(declaredKeys);
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const rawReads: EnvReadAnalysis["rawReads"] = [];
  const typedReads = new Set<string>();
  let importsTypedEnv = false;
  const processEnvAliases = new Set<string>();

  const recordRaw = (node: ts.Node, key: string): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    );
    rawReads.push({
      key,
      line: line + 1,
      snippet: node.getText(sourceFile).replace(/\s+/g, " ").slice(0, 120),
    });
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /(?:^|\/)_generated\/server$/.test(node.moduleSpecifier.text) &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const element of node.importClause.namedBindings.elements) {
        if (element.name.text === "env" && !element.propertyName) {
          importsTypedEnv = true;
        }
      }
    }

    // Collect `const p = process.env` aliases first.
    if (ts.isVariableDeclaration(node)) {
      if (
        ts.isIdentifier(node.name) &&
        node.initializer &&
        isProcessEnvExpression(node.initializer)
      ) {
        processEnvAliases.add(node.name.text);
      }
      if (
        ts.isObjectBindingPattern(node.name) &&
        node.initializer &&
        (isProcessEnvExpression(node.initializer) ||
          (ts.isIdentifier(unwrapExpression(node.initializer)) &&
            processEnvAliases.has(
              (unwrapExpression(node.initializer) as ts.Identifier).text,
            )))
      ) {
        const found: string[] = [];
        collectBindingKeys(node.name, keys, found);
        for (const key of found) recordRaw(node, key);
      }
    }

    // `({ KEY } = process.env)`
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isObjectLiteralExpression(node.left) &&
      (isProcessEnvExpression(node.right) ||
        (ts.isIdentifier(unwrapExpression(node.right)) &&
          processEnvAliases.has(
            (unwrapExpression(node.right) as ts.Identifier).text,
          )))
    ) {
      for (const property of node.left.properties) {
        if (ts.isShorthandPropertyAssignment(property)) {
          if (keys.has(property.name.text)) recordRaw(property, property.name.text);
        } else if (ts.isPropertyAssignment(property)) {
          const name = ts.isIdentifier(property.name) ||
            ts.isStringLiteral(property.name)
            ? property.name.text
            : undefined;
          if (name && keys.has(name)) recordRaw(property, name);
        }
      }
    }

    if (ts.isPropertyAccessExpression(node)) {
      const prop = node.name.text;
      if (keys.has(prop) && isProcessEnvExpression(node.expression)) {
        recordRaw(node, prop);
      } else if (
        keys.has(prop) &&
        ts.isIdentifier(unwrapExpression(node.expression)) &&
        processEnvAliases.has(
          (unwrapExpression(node.expression) as ts.Identifier).text,
        )
      ) {
        recordRaw(node, prop);
      } else if (
        keys.has(prop) &&
        ts.isIdentifier(unwrapExpression(node.expression)) &&
        (unwrapExpression(node.expression) as ts.Identifier).text === "env"
      ) {
        typedReads.add(prop);
      }
    }

    if (ts.isElementAccessExpression(node)) {
      const prop = staticPropertyName(node.argumentExpression);
      if (prop && keys.has(prop)) {
        if (isProcessEnvExpression(node.expression)) {
          recordRaw(node, prop);
        } else if (
          ts.isIdentifier(unwrapExpression(node.expression)) &&
          processEnvAliases.has(
            (unwrapExpression(node.expression) as ts.Identifier).text,
          )
        ) {
          recordRaw(node, prop);
        } else if (
          ts.isIdentifier(unwrapExpression(node.expression)) &&
          (unwrapExpression(node.expression) as ts.Identifier).text === "env"
        ) {
          typedReads.add(prop);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { rawReads, typedReads: [...typedReads].sort(), importsTypedEnv };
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

  it("rejects raw process.env reads of declared keys in runtime files", () => {
    const declared = declaredEnvKeys();
    const offenders = runtimeSourceFiles().flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return analyzeEnvReads(file, source, declared).rawReads.map((read) => ({
        file: relative(ROOT, file),
        ...read,
      }));
    });

    expect(
      offenders,
      "Read declared Convex env vars through the typed `env` export from `_generated/server`, never process.env.",
    ).toEqual([]);
  });

  it("reads every declared env var through the typed env export", () => {
    const declared = declaredEnvKeys();
    const typedKeys = new Set<string>();
    const missingImport: string[] = [];

    for (const file of runtimeSourceFiles()) {
      const source = readFileSync(file, "utf8");
      const analysis = analyzeEnvReads(file, source, declared);
      if (analysis.typedReads.length === 0) continue;
      if (!analysis.importsTypedEnv) {
        missingImport.push(relative(ROOT, file));
      }
      for (const key of analysis.typedReads) typedKeys.add(key);
    }

    expect(
      missingImport,
      "Files reading typed env must import `env` from `_generated/server`.",
    ).toEqual([]);
    const missing = declared.filter((key) => !typedKeys.has(key));
    expect(
      missing,
      "Declare and read Convex env vars via the typed `env` export from `./_generated/server`.",
    ).toEqual([]);
  });

  it("catches simulated raw reads including dot, bracket, destructuring, and aliases", () => {
    const keys = ["RESEND_API_KEY", "EMAIL_FROM_TRANSACTIONAL"];
    const cases = [
      `const a = process.env.RESEND_API_KEY;`,
      `const b = process.env?.EMAIL_FROM_TRANSACTIONAL;`,
      `const c = process.env["RESEND_API_KEY"];`,
      `const d = process.env['EMAIL_FROM_TRANSACTIONAL'];`,
      "const e = process.env[`RESEND_API_KEY`];",
      `const { RESEND_API_KEY } = process.env;`,
      `const { EMAIL_FROM_TRANSACTIONAL: from = "x" } = process.env;`,
      `({ RESEND_API_KEY } = process.env);`,
      `const p = process.env; const f = p.RESEND_API_KEY;`,
      `const p = process.env; const { RESEND_API_KEY } = p;`,
    ];

    for (const source of cases) {
      const analysis = analyzeEnvReads("simulated.ts", source, keys);
      expect(
        analysis.rawReads.length,
        `raw read should be rejected: ${source}`,
      ).toBeGreaterThan(0);
      expect(
        analysis.typedReads,
        `raw read must not count as a typed read: ${source}`,
      ).toEqual([]);
    }

    const typed = analyzeEnvReads(
      "simulated.ts",
      `import { env } from "./_generated/server";
       const a = env.RESEND_API_KEY;
       const b = process.env.NEXT_PUBLIC_URL;
       const p = process.env;
       const c = p.OTHER_VAR;`,
      keys,
    );
    expect(typed.rawReads).toEqual([]);
    expect(typed.typedReads).toEqual(["RESEND_API_KEY"]);
    expect(typed.importsTypedEnv).toBe(true);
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
