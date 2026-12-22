/**
 * Collect the NeetoCal N3-A Huckleberry email/invite suppression settings for
 * Trigger.dev env sync.
 *
 * `syncEnvVars` runs with `override: true`, so these settings are OPT-IN and
 * never pushed merely because a developer's local `.env.local` contains them.
 * Set `SYNC_NEETOCAL_EMAIL_SUPPRESSION_TO_TRIGGER=1` with the intended staging
 * values to carry the flag and allowlist to Trigger workers. Both keys are
 * emitted together so a worker never keeps an old allowlist after the flag is
 * changed (e.g. turning suppression off or rotating approved recipients).
 *
 * No allowlist/recipient value is logged by this module.
 */
export type NeetoCalEmailSuppressionEnvEntry = { name: string; value: string };

const PLACEHOLDER_PATTERN = /^<[^<>]+>$/;
const YOUR_PATTERN = /^your_[a-z0-9_]+$/i;
const EXACT_EMAIL_PATTERN = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

function sanitizeAllowlist(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed === "[SENSITIVE]") return "";
  if (PLACEHOLDER_PATTERN.test(trimmed) || YOUR_PATTERN.test(trimmed)) return "";

  const accepted: string[] = [];
  for (const token of trimmed.split(/[\s,]+/)) {
    const candidate = token.trim().toLowerCase();
    if (!candidate || candidate.includes("*")) continue;
    if (!EXACT_EMAIL_PATTERN.test(candidate)) continue;
    accepted.push(candidate);
  }
  return accepted.join(",");
}

export function collectNeetoCalEmailSuppressionTriggerEnv(
  env: Record<string, string | undefined>
): { entries: NeetoCalEmailSuppressionEnvEntry[]; warnings: string[] } {
  const warnings: string[] = [];
  if (env.SYNC_NEETOCAL_EMAIL_SUPPRESSION_TO_TRIGGER !== "1") {
    return { entries: [], warnings };
  }

  const enabled =
    (env.NEETOCAL_EMAIL_SUPPRESSION_ENABLED ?? "").trim().toLowerCase() ===
    "true";
  const rawAllowlist = env.NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST;
  const sanitizedAllowlist = sanitizeAllowlist(rawAllowlist);
  if (rawAllowlist?.trim() && !sanitizedAllowlist) {
    warnings.push(
      "[trigger.config] NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST had no valid exact recipient entries; syncing an empty allowlist (suppression fails closed while enabled)."
    );
  }

  return {
    entries: [
      {
        name: "NEETOCAL_EMAIL_SUPPRESSION_ENABLED",
        value: enabled ? "true" : "false",
      },
      {
        name: "NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST",
        value: sanitizedAllowlist,
      },
    ],
    warnings,
  };
}
