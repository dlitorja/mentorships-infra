import { getNeetoCalTemplateId } from "./config";
import { isNeetoCalSyncEnabled } from "./flags";
import { buildNeetoCalTemplateCutoffConfig } from "./session-change-cutoff";
import {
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

/**
 * Operator/template configuration target for the NeetoCal 12h free-change
 * cutoff. `template_id` propagates these template fields to links/meetings.
 * Not part of the API payload yet (vendor API support comes later; API
 * bypasses cutoff, so Huckleberry still enforces the gate before API calls).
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
  teamMemberInvite: TeamMemberInvitePayload;
  meetingFromTemplate: MeetingFromTemplatePayload;
  availability: NeetoAvailabilityPayload | null;
  linkSettings: NeetoLinkSettingsPayload;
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
  const slug = ((args.slug ?? "").trim() || slugify(displayName) || "instructor").slice(0, 80);

  // `template_id` is the propagation mechanism for template-owned settings
  // (including cutoff fields and disabled vendor emails). Do not inline
  // template-only fields in this create payload while API support is pending.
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
