import { createHash } from "node:crypto";
import { getNeetoCalTemplateId } from "./config";
import { isNeetoCalSyncEnabled } from "./flags";
import { buildNeetoCalTemplateCutoffConfig } from "./session-change-cutoff";
import {
  NEETOCAL_LINK_SETTING_DEFAULTS,
  mapInstructorToAvailabilityPayload,
  mapSchedulingSettingsToLinkSettings,
  type BlockedDateRange,
  type NeetoAvailabilityPayload,
  type NeetoLinkSettingsPayload,
  type SchedulingSettings,
  type WorkingHours,
} from "./mappers";

/**
 * P1 provisioning/sync scaffold.
 *
 * Builds deterministic plans for team-member/link provisioning and availability
 * projection without making vendor writes. P0 T1/T2/T4 remain blocked on a
 * throwaway instructor email and Google/iCloud calendar connections, so this
 * module never guesses an email, calendar, or credential, and the execution
 * entry point is intentionally dry-run only.
 */

export class NeetoCalProvisioningInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NeetoCalProvisioningInputError";
  }
}

export type TeamMemberInvitePayload = {
  emails: string[];
};

export type MeetingFromTemplatePayload = {
  template_id: string;
  hosts: string[];
  slug: string;
  name: string;
};

export type NeetoCalTemplateDefaults = {
  cancellation_lead_time: number;
  rescheduling_lead_time: number;
  duration: number;
  after_buffer_time: number;
  lead_time: number;
  schedulable_range_type: "number_of_days_into_the_future";
  number_of_schedulable_days_into_the_future: number;
};

/**
 * Vendor-confirmed template defaults (Sagar Anadkat, 2026-12-21; API cutoff
 * update 2026-12-22). Apply the same values to the meeting template because
 * template_id propagates to new links, including `cancellation_lead_time` and
 * `rescheduling_lead_time` = 720. Even though PATCH `/meeting-templates/{id}`
 * accepts these fields now, Huckleberry still enforces the 12h cutoff before
 * vendor cancel/reschedule calls because API cancellations bypass cutoff.
 */
export const NEETOCAL_TEMPLATE_DEFAULTS: NeetoCalTemplateDefaults =
  Object.freeze({
    cancellation_lead_time:
      NEETOCAL_LINK_SETTING_DEFAULTS.cancellation_lead_time,
    rescheduling_lead_time:
      NEETOCAL_LINK_SETTING_DEFAULTS.rescheduling_lead_time,
    duration: NEETOCAL_LINK_SETTING_DEFAULTS.duration,
    after_buffer_time: NEETOCAL_LINK_SETTING_DEFAULTS.after_buffer_time,
    lead_time: NEETOCAL_LINK_SETTING_DEFAULTS.lead_time,
    schedulable_range_type:
      NEETOCAL_LINK_SETTING_DEFAULTS.schedulable_range_type,
    number_of_schedulable_days_into_the_future:
      NEETOCAL_LINK_SETTING_DEFAULTS.number_of_schedulable_days_into_the_future,
  });

/**
 * Typed PATCH `/meeting-templates/{id}` cutoff configuration for the NeetoCal
 * 12h free-change cutoff (720 minutes each). `template_id` propagates these
 * template fields to links/meetings. API support is available now, but API
 * cancellations bypass cutoff, so Huckleberry still enforces the gate before
 * any vendor call.
 */
export function buildTemplateCutoffConfiguration(args: {
  templateId?: string | null;
}): ReturnType<typeof buildNeetoCalTemplateCutoffConfig> {
  return buildNeetoCalTemplateCutoffConfig(requireTemplateId(args.templateId));
}

export type InstructorProvisioningInput = {
  /** Explicitly supplied by an operator once the TBD staging instructor exists. */
  instructorEmail?: string | null;
  templateId?: string | null;
  displayName?: string | null;
  slug?: string | null;
  timeZone?: string | null;
  workingHours?: WorkingHours | null;
  blockedDateRanges?: BlockedDateRange[] | null;
  schedulingSettings?: SchedulingSettings | null;
};

export type InstructorProvisioningPlan = {
  instructorEmail: string;
  templateId: string;
  templateDefaults: NeetoCalTemplateDefaults;
  teamMemberInvite: TeamMemberInvitePayload;
  meetingFromTemplate: MeetingFromTemplatePayload;
  availability: NeetoAvailabilityPayload | null;
  linkSettings: NeetoLinkSettingsPayload;
};

export type NeetoCalExistingProvisioningLookup = {
  teamMemberEmails?: readonly string[] | null;
  meetingSlugs?: readonly string[] | null;
  availabilityEmails?: readonly string[] | null;
};

export type ProvisioningRetryPlan = {
  teamMember: "create" | "exists_noop";
  meeting: "create" | "exists_noop";
  availability: "create" | "exists_noop" | "not_planned";
  templateDefaults: "apply_on_template";
};

function requireExplicitEmail(raw: string | null | undefined): string {
  const email = (raw ?? "").trim();
  if (!email) {
    throw new NeetoCalProvisioningInputError(
      "An explicit instructor email is required for NeetoCal provisioning; the staging instructor is TBD."
    );
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new NeetoCalProvisioningInputError("Instructor email is not a valid email address");
  }
  return email;
}

function requireTemplateId(raw: string | null | undefined): string {
  const templateId = (raw ?? getNeetoCalTemplateId() ?? "").trim();
  if (!templateId) {
    throw new NeetoCalProvisioningInputError(
      "A NeetoCal meeting template id is required (NEETOCAL_TEMPLATE_ID or NEETOCAL_TEMPLATE)."
    );
  }
  return templateId;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/**
 * Deterministic, URL-safe instructor slug used to avoid duplicate meetings on
 * retries. NeetoCal provisioning has no idempotency keys, so the slug must be
 * stable across attempts (derived from the explicit slug or instructor email).
 */
export function buildDeterministicInstructorSlug(args: {
  email: string;
  explicitSlug?: string | null;
  displayName?: string | null;
}): string {
  const email = requireExplicitEmail(args.email);
  const explicit = (args.explicitSlug ?? "").trim();
  if (explicit) {
    const slug = slugify(explicit);
    if (!slug) {
      throw new NeetoCalProvisioningInputError(
        "Instructor slug must contain at least one letter or digit"
      );
    }
    return slug;
  }

  const normalizedEmail = email.toLowerCase();
  const fromEmail = slugify(normalizedEmail);
  if (fromEmail) {
    // Preserve a unique instructor key: slugify() collapses '.', '+' and '-'
    // so append a deterministic email hash to avoid cross-instructor slug
    // collisions (e.g. john.smith@ vs john-smith@).
    const emailHash = createHash("sha256")
      .update(normalizedEmail, "utf8")
      .digest("hex")
      .slice(0, 8);
    const base = fromEmail.slice(0, 71).replace(/-+$/g, "") || "instructor";
    return `${base}-${emailHash}`;
  }
  const slug = slugify(args.displayName ?? "");
  if (!slug) {
    throw new NeetoCalProvisioningInputError(
      "Could not derive a deterministic instructor slug"
    );
  }
  return slug;
}

export function buildTeamMemberInvitePayload(email: string): TeamMemberInvitePayload {
  return { emails: [requireExplicitEmail(email)] };
}

export function buildMeetingFromTemplatePayload(args: {
  hostEmail: string;
  templateId?: string | null;
  displayName?: string | null;
  slug?: string | null;
}): MeetingFromTemplatePayload {
  const hostEmail = requireExplicitEmail(args.hostEmail);
  const templateId = requireTemplateId(args.templateId);
  const displayName = (args.displayName ?? "").trim() || hostEmail.split("@")[0] || "Instructor";
  const slug = buildDeterministicInstructorSlug({
    email: hostEmail,
    explicitSlug: args.slug,
    displayName,
  });

  // `template_id` is the propagation mechanism for template-owned settings.
  // Cutoff fields are applied through PATCH /meeting-templates/{id} and
  // PATCH /meetings/{sid} helpers; do not inline template settings here.
  return {
    template_id: templateId,
    hosts: [hostEmail],
    slug,
    name: displayName,
  };
}

/**
 * Pure provisioning plan builder. Uses the existing P0-validated mappers and
 * requires explicit operator inputs for all TBD values.
 */
export function buildInstructorProvisioningPlan(
  input: InstructorProvisioningInput
): InstructorProvisioningPlan {
  const email = requireExplicitEmail(input.instructorEmail);
  const templateId = requireTemplateId(input.templateId);
  const linkSettings = mapSchedulingSettingsToLinkSettings({
    timeZone: input.timeZone ?? input.schedulingSettings?.timeZone ?? null,
    workingHours: input.workingHours ?? input.schedulingSettings?.workingHours ?? null,
    duration: input.schedulingSettings?.duration,
    bufferMinutesBetweenSessions:
      input.schedulingSettings?.bufferMinutesBetweenSessions,
    minBookingLeadMinutes: input.schedulingSettings?.minBookingLeadMinutes,
    maxBookingAdvanceDays: input.schedulingSettings?.maxBookingAdvanceDays,
    blockedDateRanges:
      input.blockedDateRanges ?? input.schedulingSettings?.blockedDateRanges ?? null,
  });

  const hasSchedule =
    Boolean(input.workingHours && Object.keys(input.workingHours).length > 0) ||
    Boolean(input.blockedDateRanges && input.blockedDateRanges.length > 0) ||
    Boolean(input.timeZone) ||
    Boolean(input.schedulingSettings?.timeZone);

  return {
    instructorEmail: email,
    templateId,
    templateDefaults: NEETOCAL_TEMPLATE_DEFAULTS,
    teamMemberInvite: buildTeamMemberInvitePayload(email),
    meetingFromTemplate: buildMeetingFromTemplatePayload({
      hostEmail: email,
      templateId,
      displayName: input.displayName,
      slug: input.slug,
    }),
    availability: hasSchedule
      ? mapInstructorToAvailabilityPayload({
          email,
          name: "Working hours",
          timeZone: input.timeZone ?? input.schedulingSettings?.timeZone ?? null,
          workingHours: input.workingHours ?? input.schedulingSettings?.workingHours ?? null,
          blockedDateRanges:
            input.blockedDateRanges ?? input.schedulingSettings?.blockedDateRanges ?? null,
        })
      : null,
    linkSettings,
  };
}

export type ProvisioningScaffoldResult =
  | {
      status: "disabled";
      executed: false;
      reason: "neetocal_sync_disabled";
    }
  | {
      status: "scaffold_only";
      executed: false;
      reason: "p1_provisioning_execution_stubbed";
      plan: InstructorProvisioningPlan;
    };

/**
 * Pure pre-retry duplicate check. NeetoCal provisioning has no idempotency
 * keys, so a retry must inspect existing team member / meeting slug /
 * availability records and skip creates that already exist instead of
 * re-POSTing duplicates.
 */
export function buildProvisioningRetryPlan(args: {
  plan: InstructorProvisioningPlan;
  existing: NeetoCalExistingProvisioningLookup;
}): ProvisioningRetryPlan {
  const teamMemberEmails = new Set(
    (args.existing.teamMemberEmails ?? [])
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean)
  );
  const meetingSlugs = new Set(
    (args.existing.meetingSlugs ?? [])
      .map((slug) => slug.trim())
      .filter(Boolean)
  );
  const availabilityEmails = new Set(
    (args.existing.availabilityEmails ?? [])
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean)
  );

  return {
    teamMember: teamMemberEmails.has(args.plan.instructorEmail.toLowerCase())
      ? "exists_noop"
      : "create",
    meeting: meetingSlugs.has(args.plan.meetingFromTemplate.slug)
      ? "exists_noop"
      : "create",
    availability: !args.plan.availability
      ? "not_planned"
      : availabilityEmails.has(args.plan.instructorEmail.toLowerCase())
        ? "exists_noop"
        : "create",
    templateDefaults: "apply_on_template",
  };
}

/**
 * Stubbed P1 execution entry point. Never calls the vendor API, even if the
 * sync flag and kill switch are somehow enabled: live provisioning stays gated
 * on an explicit staging canary instructor and a later implementation PR.
 */
export async function executeInstructorProvisioningScaffold(
  input: InstructorProvisioningInput
): Promise<ProvisioningScaffoldResult> {
  if (!(await isNeetoCalSyncEnabled())) {
    return {
      status: "disabled",
      executed: false,
      reason: "neetocal_sync_disabled",
    };
  }

  return {
    status: "scaffold_only",
    executed: false,
    reason: "p1_provisioning_execution_stubbed",
    plan: buildInstructorProvisioningPlan(input),
  };
}
