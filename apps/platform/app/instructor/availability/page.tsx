import { requireRole, getConvexAuthToken } from "@/lib/auth-helpers";
import { ProtectedLayout } from "@/components/navigation/protected-layout";
import { SchedulingSettingsForm } from "@/components/instructor/scheduling-settings-form";
import { AvailabilitySettingsForm } from "@/components/instructor/availability-settings-form";
import { InstructorAvailabilityPreview } from "@/components/instructor/instructor-availability-preview";
import { GoogleCalendarCard } from "@/components/settings/google-calendar-card";
import { NeetoCalSyncStatusCard } from "@/components/neetocal/neetocal-sync-status-card";
import {
  getNeetoCalTemplateId,
  hasNeetoCalApiConfig,
  isNeetoCalEnvEnabled,
  isNeetoCalSyncEnvEnabled,
} from "@/lib/neetocal/config";
import {
  buildNeetoCalSyncStatusCardModel,
  hasConfiguredWorkingHours,
} from "@/lib/neetocal/status";
import {
  NEETOCAL_STATUS_LOOKUP_MAX_ATTEMPTS,
  NEETOCAL_STATUS_LOOKUP_TIMEOUT_MS,
  listNeetoCalCalendarConnectionsForEmails,
} from "@/lib/neetocal/calendarConnections";
import { api } from "@/convex/_generated/api";
import { fetchQuery } from "convex/nextjs";

export default async function InstructorAvailabilityPage() {
  const user = await requireRole("instructor");
  const token = await getConvexAuthToken();
  if (!token) {
    return (
      <ProtectedLayout currentPath="/instructor/availability">
        <div className="container mx-auto p-4 md:p-8">
          <p className="text-muted-foreground">Authentication required.</p>
        </div>
      </ProtectedLayout>
    );
  }

  const instructorRecord = await fetchQuery(
    api.instructors.getInstructorByUserId,
    { userId: user.id },
    { token }
  );

  if (!instructorRecord) {
    return (
      <ProtectedLayout currentPath="/instructor/availability">
        <div className="container mx-auto p-4 md:p-8">
          <p className="text-muted-foreground">Instructor profile not found.</p>
        </div>
      </ProtectedLayout>
    );
  }

  const flags = {
    envEnabled: isNeetoCalEnvEnabled(),
    syncEnabled: isNeetoCalSyncEnvEnabled(),
    apiConfigured: hasNeetoCalApiConfig(),
    templateConfigured: Boolean(getNeetoCalTemplateId()),
  };

  // Authoritative List calendar connections lookup is read-only and only runs
  // when NeetoCal env + sync gates and API config are enabled; failure falls
  // back to stored available_calendars/projection metadata.
  let calendarConnections: Awaited<
    ReturnType<typeof listNeetoCalCalendarConnectionsForEmails>
  > | null = null;
  if (
    flags.envEnabled &&
    flags.syncEnabled &&
    flags.apiConfigured &&
    instructorRecord.email?.trim()
  ) {
    try {
      calendarConnections = await listNeetoCalCalendarConnectionsForEmails(
        [instructorRecord.email],
        {
          timeoutMs: NEETOCAL_STATUS_LOOKUP_TIMEOUT_MS,
          maxAttempts: NEETOCAL_STATUS_LOOKUP_MAX_ATTEMPTS,
        }
      );
    } catch {
      console.error(
        "NeetoCal calendar connection status lookup failed; falling back to stored calendar metadata."
      );
    }
  }

  const neetoCalStatus = buildNeetoCalSyncStatusCardModel({
    role: "instructor",
    flags,
    instructor: {
      email: instructorRecord.email,
      timeZone: instructorRecord.timeZone,
      hasWorkingHours: hasConfiguredWorkingHours(
        instructorRecord.workingHours
      ),
      blockedDateRangeCount: instructorRecord.blockedDateRanges?.length ?? 0,
      bufferMinutesBetweenSessions:
        instructorRecord.bufferMinutesBetweenSessions,
      minBookingLeadMinutes: instructorRecord.minBookingLeadMinutes,
      maxBookingAdvanceDays: instructorRecord.maxBookingAdvanceDays,
      neetoTeamMemberId: instructorRecord.neetoTeamMemberId,
      neetoMeetingSid: instructorRecord.neetoMeetingSid,
      calendarConnections,
      availableCalendarCount: instructorRecord.neetoAvailableCalendarCount,
      neetoCalendarProvider: instructorRecord.neetoCalendarProvider,
      neetoSyncState: instructorRecord.neetoSyncState,
      neetoSyncError: instructorRecord.neetoSyncError,
      neetoSyncedAt: instructorRecord.neetoSyncedAt,
    },
  });

  return (
    <ProtectedLayout currentPath="/instructor/availability">
      <div className="container mx-auto p-4 md:p-8 space-y-6">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Availability</h1>
          <p className="text-muted-foreground">
            Configure when students can book sessions with you.
          </p>
        </div>

        <SchedulingSettingsForm
          initialTimeZone={instructorRecord.timeZone ?? null}
          initialWorkingHours={instructorRecord.workingHours ?? null}
        />

        <AvailabilitySettingsForm
          initialBufferMinutes={instructorRecord.bufferMinutesBetweenSessions ?? null}
          initialMinBookingLeadMinutes={instructorRecord.minBookingLeadMinutes ?? null}
          initialMaxBookingAdvanceDays={instructorRecord.maxBookingAdvanceDays ?? null}
          initialBlockedDateRanges={instructorRecord.blockedDateRanges ?? null}
        />

        <NeetoCalSyncStatusCard model={neetoCalStatus} />

        <GoogleCalendarCard />

        <InstructorAvailabilityPreview
          instructorId={instructorRecord._id}
          instructorName={instructorRecord.name ?? undefined}
        />
      </div>
    </ProtectedLayout>
  );
}
