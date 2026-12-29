import {
  AlertTriangle,
  CheckCircle2,
  Circle,
  Clock,
  RefreshCw,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type {
  NeetoCalReadinessStatus,
  NeetoCalSyncStatus,
  NeetoCalSyncStatusCardModel,
} from "@/lib/neetocal/status";

function badgeVariant(
  status: NeetoCalSyncStatus
): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "ready":
      return "default";
    case "failed":
      return "destructive";
    case "pending":
    case "unconfigured":
      return "secondary";
    default:
      return "outline";
  }
}

function ReadinessIcon({
  status,
}: {
  status: NeetoCalReadinessStatus;
}): React.JSX.Element {
  if (status === "pass") {
    return <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />;
  }
  if (status === "warning") {
    return <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />;
  }
  return <Circle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />;
}

export function NeetoCalSyncStatusCard({
  model,
}: {
  model: NeetoCalSyncStatusCardModel;
}): React.JSX.Element {
  const heading = model.subjectLabel
    ? `${model.subjectLabel} — ${model.title}`
    : model.title;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <RefreshCw className="h-5 w-5" />
              {heading}
            </CardTitle>
            <CardDescription className="mt-1">
              {model.description}
            </CardDescription>
          </div>
          <Badge variant={badgeVariant(model.status)}>{model.badgeLabel}</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {model.error ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            {model.error}
          </div>
        ) : null}

        <ul className="space-y-2 text-sm">
          {model.readiness.map((item) => (
            <li key={item.key} className="flex items-start gap-2">
              <ReadinessIcon status={item.status} />
              <div>
                <span
                  className={
                    item.status === "missing"
                      ? "text-muted-foreground"
                      : undefined
                  }
                >
                  {item.label}
                </span>
                {item.detail ? (
                  <p className="text-xs text-muted-foreground">{item.detail}</p>
                ) : null}
              </div>
            </li>
          ))}
        </ul>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {model.lastSyncedAt ? (
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5" />
              Last recorded sync{" "}
              {new Date(model.lastSyncedAt).toLocaleString("en-US", {
                timeZone: "UTC",
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })}{" "}
              UTC
            </span>
          ) : (
            <span>No sync recorded yet</span>
          )}
          {model.dryRunOnly ? (
            <span>
              P1 dry-run: no NeetoCal vendor writes are performed by the platform.
            </span>
          ) : null}
        </div>

        {model.role === "admin" &&
        (model.teamMemberId || model.meetingSid) ? (
          <dl className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
            {model.teamMemberId ? (
              <div>
                <dt>NeetoCal team member id</dt>
                <dd className="font-mono text-foreground/80">
                  {model.teamMemberId}
                </dd>
              </div>
            ) : null}
            {model.meetingSid ? (
              <div>
                <dt>NeetoCal meeting SID</dt>
                <dd className="font-mono text-foreground/80">
                  {model.meetingSid}
                </dd>
              </div>
            ) : null}
          </dl>
        ) : null}
      </CardContent>
    </Card>
  );
}
