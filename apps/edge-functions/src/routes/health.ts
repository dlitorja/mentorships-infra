import type { Env } from "../lib/env";
import { isPaidMasterEnabled } from "../lib/paid/flags";
import { getPaidHealthSnapshot } from "../lib/paid/reconciliation";

export async function handleHealth(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path !== "/health" && path !== "/health/") {
    return new Response("Not found", { status: 404 });
  }

  // Paid prep details are reported only when the master kill switch is on.
  // Snapshot contains booleans and clamp values only (never secrets/IDs).
  const paidPrep = isPaidMasterEnabled(env)
    ? { paidPrep: getPaidHealthSnapshot(env) }
    : {};

  return Response.json(
    {
      status: "ok",
      service: "mentorships-edge-functions",
      timestamp: new Date().toISOString(),
      ...paidPrep,
    },
    { status: 200 }
  );
}
