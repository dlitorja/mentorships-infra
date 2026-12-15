/**
 * Collect the workspace-scoped B2 credential pair for Trigger.dev env sync.
 *
 * Both halves must be valid before either is emitted: `syncEnvVars` runs with
 * `override: true`, so pushing only one half when the other is missing or a
 * template placeholder would overwrite a working dashboard credential and
 * split the pair.
 */
export type ScopedB2EnvEntry = { name: string; value: string };

const PLACEHOLDER_PATTERN = /^<[^<>]+>$/;
const YOUR_PATTERN = /^your_[a-z0-9_]+$/i;

export function validateScopedB2Secret(
  name: string,
  raw: string | undefined
): { value: string } | { skippedForPlaceholder: string } | null {
  const value = raw?.trim();
  if (!value || value === "[SENSITIVE]") return null;
  if (PLACEHOLDER_PATTERN.test(value) || YOUR_PATTERN.test(value)) {
    return { skippedForPlaceholder: value };
  }
  return { value };
}

export function collectWorkspaceScopedB2Env(
  env: Record<string, string | undefined>
): { entries: ScopedB2EnvEntry[]; warnings: string[] } {
  const warnings: string[] = [];
  const keyId = validateScopedB2Secret(
    "WORKSPACE_STORAGE_B2_KEY_ID",
    env.WORKSPACE_STORAGE_B2_KEY_ID
  );
  const appKey = validateScopedB2Secret(
    "WORKSPACE_STORAGE_B2_APPLICATION_KEY",
    env.WORKSPACE_STORAGE_B2_APPLICATION_KEY
  );

  for (const [name, result] of [
    ["WORKSPACE_STORAGE_B2_KEY_ID", keyId],
    ["WORKSPACE_STORAGE_B2_APPLICATION_KEY", appKey],
  ] as const) {
    if (result && "skippedForPlaceholder" in result) {
      warnings.push(
        `[trigger.config] Skipping ${name} sync: template placeholder "${result.skippedForPlaceholder}" is not a credential. The Trigger.dev dashboard value is left untouched.`
      );
    }
  }

  const keyValue = keyId && "value" in keyId ? keyId.value : null;
  const appValue = appKey && "value" in appKey ? appKey.value : null;

  if (keyValue && appValue) {
    return {
      entries: [
        { name: "WORKSPACE_STORAGE_B2_KEY_ID", value: keyValue },
        { name: "WORKSPACE_STORAGE_B2_APPLICATION_KEY", value: appValue },
      ],
      warnings,
    };
  }

  if (keyValue || appValue) {
    warnings.push(
      "[trigger.config] Skipping WORKSPACE_STORAGE_B2_* sync: both values must be valid credentials; leaving both dashboard values untouched."
    );
  }

  return { entries: [], warnings };
}
