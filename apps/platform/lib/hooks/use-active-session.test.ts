import { describe, expect, it } from "vitest";
import { convexQuery } from "@convex-dev/react-query";
import type { Id } from "@/convex/_generated/dataModel";

import { api } from "@/convex/_generated/api";
import { currentOrUpcomingSessionArgs } from "./use-active-session";

const WORKSPACE_ID = "workspaces_123" as Id<"workspaces">;

describe("currentOrUpcomingSessionArgs", () => {
  it("returns skip for null/undefined so ConvexQueryClient never subscribes", () => {
    expect(currentOrUpcomingSessionArgs(null)).toBe("skip");
    expect(currentOrUpcomingSessionArgs(undefined)).toBe("skip");
  });

  it("passes a real workspace id through", () => {
    expect(currentOrUpcomingSessionArgs(WORKSPACE_ID)).toEqual({
      workspaceId: WORKSPACE_ID,
    });
  });

  it("convexQuery with skip marks the query disabled and never sends null", () => {
    const options = convexQuery(
      api.sessions.getCurrentOrUpcomingSessionForWorkspace,
      currentOrUpcomingSessionArgs(null)
    );
    expect(options.enabled).toBe(false);
    expect(options.queryKey[2]).toBe("skip");
    expect(JSON.stringify(options.queryKey)).not.toContain('"workspaceId":null');
  });
});
