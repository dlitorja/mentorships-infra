import { getConvexAuthToken } from "@/lib/auth-helpers";
import { api } from "@/convex/_generated/api";
import { fetchQuery } from "convex/nextjs";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Activity, ShieldAlert } from "lucide-react";

/**
 * Operations health for the Admin dashboard (W6).
 *
 * Shows what fired, whether delivery worked, and which optional integrations
 * are wired. Configuration is presence-only — never a value. The last
 * rate-limit fail-open is the visibility half of D-4 (the limiter itself
 * stays fail-open).
 */
export async function OpsAlertsCard(): Promise<React.JSX.Element | null> {
  const token = await getConvexAuthToken();
  if (!token) return null;

  let summary;
  try {
    summary = await fetchQuery(api.opsAlerts.getOpsAlertSummary, {}, { token });
  } catch {
    return null;
  }

  const axiomConfigured = Boolean(
    process.env.AXIOM_TOKEN && process.env.AXIOM_DATASET
  );
  const ratelimitConfigured = Boolean(
    process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
  );
  const alertWebhookConfigured = Boolean(process.env.ALERT_WEBHOOK_URL);

  const hasAlerts = summary.total > 0;
  const misconfigured =
    !axiomConfigured || !ratelimitConfigured || !alertWebhookConfigured;

  // Stay quiet on a healthy, fully configured deployment.
  if (!hasAlerts && !misconfigured) return null;

  const lastFailOpen = summary.lastRatelimitFailOpenAt
    ? new Date(summary.lastRatelimitFailOpenAt).toLocaleString("en-US", {
        timeZone: "UTC",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }) + " UTC"
    : "never";

  const topEvents = Object.entries(summary.byEvent)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5);

  return (
    <Card
      className={
        misconfigured ? "border-amber-500/40 bg-amber-500/5" : undefined
      }
    >
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Activity className="h-5 w-5" />
          Operations
        </CardTitle>
        <CardDescription>
          Alerts from the last 24 hours and integration configuration
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2">
          <Badge variant={alertWebhookConfigured ? "secondary" : "destructive"}>
            {alertWebhookConfigured
              ? "Alert webhook configured"
              : "Alert webhook missing"}
          </Badge>
          <Badge variant={ratelimitConfigured ? "secondary" : "destructive"}>
            {ratelimitConfigured
              ? "Rate limiting configured"
              : "Rate limiting disabled"}
          </Badge>
          <Badge variant={axiomConfigured ? "secondary" : "destructive"}>
            {axiomConfigured ? "Axiom configured" : "Axiom missing"}
          </Badge>
        </div>

        <div className="text-sm">
          <span className="text-muted-foreground">
            Rate-limit fail-opens (24h):{" "}
          </span>
          <strong>
            {summary.byEvent["ratelimit.fail_open"] ?? 0}
          </strong>
          <span className="text-muted-foreground ml-2">
            · last: {lastFailOpen}
          </span>
        </div>

        {topEvents.length > 0 ? (
          <div className="space-y-1 text-sm">
            {topEvents.map(([event, count]) => (
              <div key={event} className="flex items-center justify-between gap-3">
                <span className="font-mono text-xs">{event}</span>
                <span className="text-muted-foreground">{count}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            No operational alerts in the last 24 hours.
          </p>
        )}

        {summary.recent.some((alert) => !alert.delivered) ? (
          <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
            <ShieldAlert className="mt-0.5 h-4 w-4 text-destructive" />
            <span>
              {summary.recent.filter((alert) => !alert.delivered).length} alert
              {summary.recent.filter((alert) => !alert.delivered).length === 1
                ? ""
                : "s"}{" "}
              could not be delivered. Check{" "}
              <code className="font-mono text-xs">ALERT_WEBHOOK_URL</code>.
            </span>
          </div>
        ) : null}

        {summary.recent.length > 0 ? (
          <ul className="space-y-2">
            {summary.recent.slice(0, 5).map((alert) => (
              <li
                key={alert.id}
                className="rounded-md border border-border/60 px-3 py-2 text-sm"
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="font-medium">{alert.event}</span>
                  <span className="text-xs text-muted-foreground">
                    {new Date(alert.createdAt).toLocaleString("en-US", {
                      timeZone: "UTC",
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}{" "}
                    UTC
                  </span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {alert.message}
                </p>
                {!alert.delivered ? (
                  <p className="mt-1 text-xs text-destructive">
                    delivery failed
                    {alert.deliveryError ? `: ${alert.deliveryError}` : ""}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}
