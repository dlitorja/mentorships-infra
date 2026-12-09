/**
 * Emit one `cron.heartbeat` from an Inngest cron. Observability only: this
 * helper never throws, so a failed Axiom write cannot fail the cron.
 */
export async function emitInngestCronHeartbeat(args: {
  cron: string;
  expectedEveryMinutes: number;
}): Promise<void> {
  const token = process.env.AXIOM_TOKEN;
  const dataset = process.env.AXIOM_DATASET;
  const baseUrl = process.env.AXIOM_INGEST_URL;
  if (!token || !dataset || !baseUrl) return;

  const timestamp = new Date().toISOString();
  try {
    const response = await fetch(
      `${baseUrl.replace(/\/$/, "")}/v1/ingest/${encodeURIComponent(dataset)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify([
          {
            _time: timestamp,
            timestamp,
            event: "cron.heartbeat",
            source: "inngest.cron",
            level: "info",
            message: `cron.heartbeat:${args.cron}`,
            context: {
              cron: args.cron,
              runtime: "inngest",
              expectedEveryMinutes: args.expectedEveryMinutes,
              status: "started",
            },
          },
        ]),
        signal: AbortSignal.timeout(3000),
      }
    );
    if (!response.ok) return;
  } catch {
    // Heartbeats must never break the cron.
  }
}
