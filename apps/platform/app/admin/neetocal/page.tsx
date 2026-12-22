import { Webhook } from "lucide-react";
import { requireRole, getConvexAuthToken } from "@/lib/auth-helpers";
import { api } from "@/convex/_generated/api";
import { fetchQuery } from "convex/nextjs";
import { NeetoCalSyncStatusCard } from "@/components/neetocal/neetocal-sync-status-card";
import {
  getNeetoCalTemplateId,
  hasNeetoCalApiConfig,
  isNeetoCalEnvEnabled,
  isNeetoCalSyncEnvEnabled,
} from "@/lib/neetocal/config";
import {
  buildNeetoCalSyncStatusCardModel,
  type NeetoCalSyncStatusCardModel,
} from "@/lib/neetocal/status";
import {
  NEETOCAL_STATUS_LOOKUP_MAX_ATTEMPTS,
  NEETOCAL_STATUS_LOOKUP_TIMEOUT_MS,
  listNeetoCalCalendarConnectionsForEmails,
} from "@/lib/neetocal/calendarConnections";
import NeetoCalWebhookLedgerClient from "./webhook-ledger-client";

export const dynamic = "force-dynamic";

const STATUS_PRIORITY: Record<string, number> = {
  failed: 0,
  needs_reconnecting: 1,
  disconnected: 2,
  pending: 3,
  unconfigured: 4,
  disabled: 5,
  ready: 6,
};

export default async function NeetoCalAdminPage(): Promise<React.JSX.Element> {
  await requireRole("admin");
  const token = await getConvexAuthToken();
  const result = await fetchQuery(
    api.neetocal.listInstructorSyncStatusForAdmin,
    { limit: 50 },
    { token: token ?? undefined }
  );

  const flags = {
    envEnabled: isNeetoCalEnvEnabled(),
    syncEnabled: isNeetoCalSyncEnvEnabled(),
    apiConfigured: hasNeetoCalApiConfig(),
    templateConfigured: Boolean(getNeetoCalTemplateId()),
  };

  // Authoritative List calendar connections lookup is read-only and only runs
  // when the NeetoCal env + sync gates and API config are all enabled. Any
  // failure falls back to stored available_calendars/projection metadata.
  let calendarConnections: Awaited<
    ReturnType<typeof listNeetoCalCalendarConnectionsForEmails>
  > | null = null;
  if (flags.envEnabled && flags.syncEnabled && flags.apiConfigured) {
    const emails = result.instructors
      .map((instructor) => instructor.email?.trim())
      .filter(
        (email): email is string =>
          Boolean(email) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email!)
      );
    if (emails.length > 0) {
      try {
        calendarConnections = await listNeetoCalCalendarConnectionsForEmails(
          emails,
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
  }

  const entries: Array<{ id: string; model: NeetoCalSyncStatusCardModel }> =
    result.instructors
      .map((instructor) => {
        const subjectLabel =
          instructor.email ?? instructor.name ?? "Unnamed instructor";
        const model = buildNeetoCalSyncStatusCardModel({
          role: "admin",
          flags,
          subjectLabel,
          instructor: {
            email: instructor.email,
            timeZone: instructor.timeZone,
            hasWorkingHours: instructor.hasWorkingHours,
            blockedDateRangeCount: instructor.blockedDateRangeCount,
            bufferMinutesBetweenSessions:
              instructor.bufferMinutesBetweenSessions,
            minBookingLeadMinutes: instructor.minBookingLeadMinutes,
            maxBookingAdvanceDays: instructor.maxBookingAdvanceDays,
            neetoTeamMemberId: instructor.neetoTeamMemberId,
            neetoMeetingSid: instructor.neetoMeetingSid,
            calendarConnections,
            availableCalendarCount: instructor.neetoAvailableCalendarCount,
            neetoCalendarProvider: instructor.neetoCalendarProvider,
            neetoSyncState: instructor.neetoSyncState,
            neetoSyncError: instructor.neetoSyncError,
            neetoSyncedAt: instructor.neetoSyncedAt,
          },
        });
        return { id: instructor.id, model };
      })
      .sort((a, b) => {
        const priority =
          (STATUS_PRIORITY[a.model.status] ?? 99) -
          (STATUS_PRIORITY[b.model.status] ?? 99);
        if (priority !== 0) return priority;
        return (a.model.subjectLabel ?? "").localeCompare(
          b.model.subjectLabel ?? ""
        );
      });

  const models = entries.map((entry) => entry.model);
  const counts = models.reduce<Record<string, number>>((acc, model) => {
    acc[model.status] = (acc[model.status] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <div className="space-y-8">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          <Webhook className="h-6 w-6" />
          NeetoCal
        </h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          P1 dry-run status and the webhook quarantine ledger. When the NeetoCal
          env + sync gates and API config are enabled, this page makes a
          read-only List calendar connections status request (short timeout,
          no writes). It never provisions vendor resources, writes sessions or
          bookings, or sends emails; requeue and manual-map ledger actions are
          admin-only, audited, and never create sessions or bookings.
        </p>
      </div>

      <section className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Provisioning status</h2>
          <p className="text-sm text-muted-foreground">
            {models.length} active instructor{models.length === 1 ? "" : "s"}
            {result.capped ? " (capped at 50)" : ""} · ready{" "}
            {counts.ready ?? 0} · pending {counts.pending ?? 0} · needs
            reconnecting {counts.needs_reconnecting ?? 0} · failed{" "}
            {counts.failed ?? 0} · disconnected{" "}
            {counts.disconnected ?? 0}
          </p>
        </div>
        {models.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No active instructors found.
          </p>
        ) : (
          <>
            <div className="grid gap-4 lg:grid-cols-2">
              {entries.slice(0, 12).map((entry) => (
                <NeetoCalSyncStatusCard key={entry.id} model={entry.model} />
              ))}
            </div>
            {entries.length > 12 ? (
              <p className="text-xs text-muted-foreground">
                Showing the first 12 instructors by status priority.
              </p>
            ) : null}
          </>
        )}
      </section>

      <section>
        <NeetoCalWebhookLedgerClient />
      </section>
    </div>
  );
}
