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
import NeetoCalWebhookLedgerClient from "./webhook-ledger-client";

export const dynamic = "force-dynamic";

const STATUS_PRIORITY: Record<string, number> = {
  failed: 0,
  disconnected: 1,
  pending: 2,
  unconfigured: 3,
  disabled: 4,
  ready: 5,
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
          P1 dry-run status and the webhook quarantine ledger. No vendor calls,
          session writes, or provisioning actions are performed here; requeue
          and manual-map ledger actions are admin-only, audited, and never
          create sessions or bookings.
        </p>
      </div>

      <section className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Provisioning status</h2>
          <p className="text-sm text-muted-foreground">
            {models.length} active instructor{models.length === 1 ? "" : "s"}
            {result.capped ? " (capped at 50)" : ""} · ready{" "}
            {counts.ready ?? 0} · pending {counts.pending ?? 0} · failed{" "}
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
