/**
 * Guards for alert entity identifiers.
 *
 * Alert messages must carry real IDs only. Blank, null, whitespace,
 * placeholder, or PII-shaped values (emails/URLs) are rejected before an alert
 * is built so neither Discord nor a vendor receives a blank/placeholder
 * product or workspace identifier.
 */

const PLACEHOLDER_EXACT = new Set([
  "null",
  "undefined",
  "none",
  "n/a",
  "na",
  "unknown",
  "placeholder",
  "redacted",
  "sensitive",
  "[sensitive]",
  "test",
  "example",
  "dummy",
  "00000000-0000-0000-0000-000000000000",
]);

const PLACEHOLDER_PREFIX = /^(?:placeholder|your|example|dummy|sample)[_-]/i;
const ANGLE_OR_BRACE_PLACEHOLDER = /^(?:<[^<>]+>|\{\{[^}]+\}\}|\$\{[^}]+\})$/;
const PII_SHAPED = /(?:@|:\/\/)/;
const ALERT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Returns the trimmed ID, or null when it is blank/placeholder/invalid. */
export function normalizeAlertEntityId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (PLACEHOLDER_EXACT.has(lower)) return null;
  if (PLACEHOLDER_PREFIX.test(trimmed)) return null;
  if (ANGLE_OR_BRACE_PLACEHOLDER.test(trimmed)) return null;
  if (PII_SHAPED.test(trimmed)) return null;
  if (!ALERT_ID.test(trimmed)) return null;
  return trimmed;
}

export type AlertEntityValidation =
  | {
      ok: true;
      productId: string;
      workspaceId: string | null;
    }
  | {
      ok: false;
      field: "productId" | "workspaceId";
      reason: "missing_or_invalid_product_id" | "missing_or_invalid_workspace_id";
    };

/**
 * Validates product/workspace IDs for an alert.
 *
 * Required IDs must be valid. Optional IDs are omitted when null/undefined,
 * but a provided blank/placeholder value is still rejected rather than emitted.
 */
export function validateAlertEntityIds(input: {
  productId?: unknown;
  workspaceId?: unknown;
  requireProductId?: boolean;
  requireWorkspaceId?: boolean;
}): AlertEntityValidation {
  const normalizedProduct = normalizeAlertEntityId(input.productId);
  if (normalizedProduct === null) {
    if (input.requireProductId ?? true) {
      return {
        ok: false,
        field: "productId",
        reason: "missing_or_invalid_product_id",
      };
    }
  }

  const workspaceProvided =
    input.workspaceId !== undefined && input.workspaceId !== null;
  const normalizedWorkspace = normalizeAlertEntityId(input.workspaceId);
  if (
    normalizedWorkspace === null &&
    ((input.requireWorkspaceId ?? false) || workspaceProvided)
  ) {
    return {
      ok: false,
      field: "workspaceId",
      reason: "missing_or_invalid_workspace_id",
    };
  }

  return {
    ok: true,
    productId: normalizedProduct ?? "",
    workspaceId: normalizedWorkspace,
  };
}
