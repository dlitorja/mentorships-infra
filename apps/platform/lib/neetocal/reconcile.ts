import { isNeetoCalSyncEnabled } from "./flags";
import type {
  NeetoAvailabilityPayload,
  NeetoLinkSettingsPayload,
} from "./mappers";
import {
  buildInstructorProvisioningPlan,
  type InstructorProvisioningInput,
  type InstructorProvisioningPlan,
} from "./provisioning";

/**
 * P1 dry-run diff + reconcile reporting (no vendor calls, no writes).
 *
 * B2: Convex is authoritative and NeetoCal is a projection. The vendor
 * response shapes for team members / links / availability are not yet
 * captured from a live staging canary, so this module compares a *normalized
 * fixture snapshot* (already mapped from a future adapter) against the
 * deterministic provisioning plan. It never invents a raw vendor response
 * shape and never calls the vendor.
 */

export type ProvisioningSnapshot = {
  teamMemberId?: string | null;
  teamMemberEmail?: string | null;
  meetingSid?: string | null;
  meeting?: {
    templateId?: string | null;
    hosts?: string[] | null;
    slug?: string | null;
    name?: string | null;
  } | null;
  availability?: NeetoAvailabilityPayload | null;
  linkSettings?: NeetoLinkSettingsPayload | null;
};

export type ProvisioningDiffArea =
  | "team_member"
  | "meeting"
  | "availability"
  | "link_settings";

export type ProvisioningDiffChange = "create" | "update" | "unchanged";

export type ProvisioningDiffField = {
  area: ProvisioningDiffArea;
  field: string;
  desired: unknown;
  current: unknown;
  change: ProvisioningDiffChange;
};

export type InstructorProvisioningDiff = {
  instructorEmail: string;
  templateId: string;
  hasSnapshot: boolean;
  fields: ProvisioningDiffField[];
  driftFields: ProvisioningDiffField[];
  driftCount: number;
  createCount: number;
  updateCount: number;
  warnings: string[];
};

function normalizeForComparison(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForComparison(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined) continue;
      normalized[key] = normalizeForComparison(entry);
    }
    return normalized;
  }
  return value;
}

export function valuesEqualForDiff(a: unknown, b: unknown): boolean {
  return (
    JSON.stringify(normalizeForComparison(a)) ===
    JSON.stringify(normalizeForComparison(b))
  );
}

function makeDiffField(args: {
  area: ProvisioningDiffArea;
  field: string;
  desired: unknown;
  current: unknown;
  entityExists: boolean;
}): ProvisioningDiffField {
  const currentMissing = args.current === undefined || args.current === null;
  const change: ProvisioningDiffChange = currentMissing
    ? args.entityExists
      ? "update"
      : "create"
    : valuesEqualForDiff(args.desired, args.current)
      ? "unchanged"
      : "update";
  return {
    area: args.area,
    field: args.field,
    desired: args.desired,
    current: args.current ?? null,
    change,
  };
}

const LINK_SETTING_FIELDS: Array<keyof NeetoLinkSettingsPayload> = [
  "cancellation_lead_time",
  "rescheduling_lead_time",
  "duration",
  "before_buffer_time",
  "after_buffer_time",
  "lead_time",
  "is_lead_time_in_business_days",
  "schedulable_range_type",
  "number_of_schedulable_days_into_the_future",
];

/**
 * Pure field-level diff between the Convex-derived provisioning plan and a
 * normalized vendor snapshot fixture. Deterministic field order.
 */
export function computeProvisioningDiff(
  plan: InstructorProvisioningPlan,
  snapshot: ProvisioningSnapshot | null | undefined
): InstructorProvisioningDiff {
  const hasSnapshot = Boolean(snapshot);
  const fields: ProvisioningDiffField[] = [];
  const warnings: string[] = [];

  const teamMemberExists = Boolean(
    snapshot?.teamMemberEmail || snapshot?.teamMemberId
  );
  fields.push(
    makeDiffField({
      area: "team_member",
      field: "email",
      desired: plan.teamMemberInvite.emails[0] ?? plan.instructorEmail,
      current: snapshot?.teamMemberEmail ?? null,
      entityExists: teamMemberExists,
    })
  );

  const meeting = snapshot?.meeting ?? null;
  const meetingExists = Boolean(meeting || snapshot?.meetingSid);
  const meetingFields: Array<{
    field: "template_id" | "hosts" | "slug" | "name";
    desired: unknown;
    current: unknown;
  }> = [
    {
      field: "template_id",
      desired: plan.meetingFromTemplate.template_id,
      current: meeting?.templateId ?? null,
    },
    {
      field: "hosts",
      desired: plan.meetingFromTemplate.hosts,
      current: meeting?.hosts ?? null,
    },
    {
      field: "slug",
      desired: plan.meetingFromTemplate.slug,
      current: meeting?.slug ?? null,
    },
    {
      field: "name",
      desired: plan.meetingFromTemplate.name,
      current: meeting?.name ?? null,
    },
  ];
  for (const entry of meetingFields) {
    fields.push(
      makeDiffField({
        area: "meeting",
        field: entry.field,
        desired: entry.desired,
        current: entry.current,
        entityExists: meetingExists,
      })
    );
  }

  if (plan.availability) {
    const availability = snapshot?.availability ?? null;
    const availabilityExists = Boolean(availability);
    fields.push(
      makeDiffField({
        area: "availability",
        field: "time_zone",
        desired: plan.availability.time_zone ?? null,
        current: availability ? (availability.time_zone ?? null) : null,
        entityExists: availabilityExists,
      }),
      makeDiffField({
        area: "availability",
        field: "periods",
        desired: plan.availability.periods,
        current: availability ? availability.periods : null,
        entityExists: availabilityExists,
      }),
      makeDiffField({
        area: "availability",
        field: "overrides",
        desired: plan.availability.overrides ?? [],
        current: availability ? (availability.overrides ?? []) : null,
        entityExists: availabilityExists,
      })
    );
  } else {
    warnings.push(
      "Convex has no working hours/timezone configured; availability push is not planned."
    );
  }

  const linkSettingsExists = Boolean(snapshot?.linkSettings);
  for (const key of LINK_SETTING_FIELDS) {
    const desired = plan.linkSettings[key];
    if (desired === undefined) continue;
    fields.push(
      makeDiffField({
        area: "link_settings",
        field: key,
        desired,
        current: snapshot?.linkSettings ? (snapshot.linkSettings[key] ?? null) : null,
        entityExists: linkSettingsExists,
      })
    );
  }

  const driftFields = fields.filter((entry) => entry.change !== "unchanged");
  return {
    instructorEmail: plan.instructorEmail,
    templateId: plan.templateId,
    hasSnapshot,
    fields,
    driftFields,
    driftCount: driftFields.length,
    createCount: driftFields.filter((entry) => entry.change === "create").length,
    updateCount: driftFields.filter((entry) => entry.change === "update").length,
    warnings,
  };
}

export type ReconcileStatus = "in_sync" | "drift" | "needs_provisioning";

export function classifyProvisioningDiff(
  diff: InstructorProvisioningDiff
): ReconcileStatus {
  if (diff.driftCount === 0) return "in_sync";
  if (diff.createCount > 0) return "needs_provisioning";
  return "drift";
}

export type ReconcileInstructorEntry = {
  instructorId: string;
  input: InstructorProvisioningInput;
  snapshot?: ProvisioningSnapshot | null;
};

export type ReconcileInstructorResult = {
  instructorId: string;
  instructorEmail: string | null;
  status: ReconcileStatus | "blocked";
  diff: InstructorProvisioningDiff | null;
  warnings: string[];
  error: string | null;
};

export type ReconcileDryRunReport = {
  mode: "dry_run";
  executed: false;
  vendorWrites: [];
  generatedAt: number;
  totals: {
    instructors: number;
    inSync: number;
    drift: number;
    needsProvisioning: number;
    blocked: number;
  };
  results: ReconcileInstructorResult[];
};

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Invalid provisioning input";
}

/**
 * Deterministic dry-run reconcile report for a list of fixture instructors.
 * Pure: no network, no vendor calls, no session or ledger writes.
 */
export function buildReconcileDryRunReport(args: {
  instructors: ReconcileInstructorEntry[];
  generatedAt?: number;
}): ReconcileDryRunReport {
  const results: ReconcileInstructorResult[] = [];
  const totals = {
    instructors: args.instructors.length,
    inSync: 0,
    drift: 0,
    needsProvisioning: 0,
    blocked: 0,
  };

  for (const entry of args.instructors) {
    try {
      const plan = buildInstructorProvisioningPlan(entry.input);
      const diff = computeProvisioningDiff(plan, entry.snapshot);
      const status = classifyProvisioningDiff(diff);
      if (status === "in_sync") totals.inSync += 1;
      else if (status === "drift") totals.drift += 1;
      else totals.needsProvisioning += 1;
      results.push({
        instructorId: entry.instructorId,
        instructorEmail: plan.instructorEmail,
        status,
        diff,
        warnings: diff.warnings,
        error: null,
      });
    } catch (error) {
      totals.blocked += 1;
      results.push({
        instructorId: entry.instructorId,
        instructorEmail:
          typeof entry.input.instructorEmail === "string" &&
          entry.input.instructorEmail.trim()
            ? entry.input.instructorEmail.trim()
            : null,
        status: "blocked",
        diff: null,
        warnings: [],
        error: errorMessage(error),
      });
    }
  }

  return {
    mode: "dry_run",
    executed: false,
    vendorWrites: [],
    generatedAt: args.generatedAt ?? Date.now(),
    totals,
    results,
  };
}

export type ProvisioningDryRunResult =
  | {
      status: "disabled";
      executed: false;
      reason: "neetocal_sync_disabled";
    }
  | {
      status: "dry_run";
      executed: false;
      reason: "p1_provisioning_dry_run_only";
      plan: InstructorProvisioningPlan;
      diff: InstructorProvisioningDiff;
      report: ReconcileDryRunReport;
    };

/** Test-only dependency injection so the flag check can be deterministic. */
export type ProvisioningDryRunOptions = {
  isSyncEnabled?: () => Promise<boolean>;
  now?: () => number;
};

/**
 * Dry-run entry point. Requires both the PostHog sync phase flag and the
 * `NEETOCAL_SYNC_ENABLED` kill switch, and still never calls the vendor API or
 * writes anything: enablement only unlocks the plan/diff report.
 */
export async function executeInstructorProvisioningDryRun(
  input: InstructorProvisioningInput,
  snapshot?: ProvisioningSnapshot | null,
  options: ProvisioningDryRunOptions = {}
): Promise<ProvisioningDryRunResult> {
  const isEnabled = options.isSyncEnabled ?? isNeetoCalSyncEnabled;
  if (!(await isEnabled())) {
    return {
      status: "disabled",
      executed: false,
      reason: "neetocal_sync_disabled",
    };
  }

  const plan = buildInstructorProvisioningPlan(input);
  const diff = computeProvisioningDiff(plan, snapshot);
  const report = buildReconcileDryRunReport({
    instructors: [
      { instructorId: "single", input, snapshot: snapshot ?? null },
    ],
    generatedAt: options.now ? options.now() : Date.now(),
  });

  return {
    status: "dry_run",
    executed: false,
    reason: "p1_provisioning_dry_run_only",
    plan,
    diff,
    report,
  };
}
