import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "tests/unit/test-utils";
import { SessionCountControls } from "./session-count-controls";

/**
 * A pack can reach `remainingSessions > totalSessions` when a grant path
 * (the admin "Sessions +" control) raised the balance without growing the
 * pack. The workspace dialog can repair it by saving a value within the
 * pack size, but the page-load snapshot stays over capacity — the PATCH
 * route cannot restore it — so Reset used to remain disabled even after a
 * successful repair. These tests pin the repair-then-reset flow.
 */
const mocks = vi.hoisted(() => {
  type Counts = { _id: string; totalSessions: number; remainingSessions: number };
  return {
    pack: null as Counts | null,
    refetch: vi.fn(async () => ({ data: undefined })),
    updateSessionPack: vi.fn(),
  };
});

vi.mock("@/lib/queries/convex/use-session-packs", () => ({
  useSessionPack: () => ({
    data: mocks.pack,
    isLoading: false,
    refetch: mocks.refetch,
  }),
}));

vi.mock("@/lib/queries/api-client", () => ({
  updateSessionPack: mocks.updateSessionPack,
}));

function setPack(totalSessions: number, remainingSessions: number) {
  mocks.pack = { _id: "pack_1", totalSessions, remainingSessions };
}

function renderControls() {
  const queryClient = createTestQueryClient();
  const ui = () => (
    <QueryClientProvider client={queryClient}>
      <SessionCountControls sessionPackId={"pack_1" as never} />
    </QueryClientProvider>
  );
  const view = render(ui());
  // Re-render the SAME component instance so the subscription-push effects
  // run; passing a bare element would drop the provider and remount.
  return { rerender: () => view.rerender(ui()) };
}

function resetButton() {
  return screen.getByRole("button", { name: /^Reset session count/ });
}

async function repairTo(count: number) {
  fireEvent.click(screen.getByRole("button", { name: "Edit session count" }));
  const input = screen.getByLabelText("Remaining sessions");
  fireEvent.change(input, { target: { value: String(count) } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(mocks.updateSessionPack).toHaveBeenCalled());
  // Wait for the PATCH to resolve and the dialog to close. Rerendering the
  // subscription before `setOptimisticCount` runs would take the "external
  // update" path and mask the own-PATCH-echo bug this test pins.
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
}

beforeEach(() => {
  mocks.pack = null;
  mocks.refetch.mockClear();
  mocks.updateSessionPack.mockReset();
  mocks.updateSessionPack.mockResolvedValue({
    ok: true,
    status: 200,
    json: { success: true, sessionPack: { id: "pack_1", totalSessions: 4, remainingSessions: 4 } },
  });
});

describe("SessionCountControls reset after repairing an over-capacity pack", () => {
  it("enables Reset after the repair lands, then again after a later valid edit", async () => {
    setPack(4, 5);
    const { rerender } = renderControls();

    // Over capacity: Reset cannot restore the snapshot, so it is disabled.
    expect(resetButton()).toBeDisabled();

    await repairTo(4);

    // Subscription echo of the successful repair (4/4). Before the fix the
    // page-load snapshot stayed at 4/5, so the over-capacity label persisted
    // and Reset could never be used again.
    setPack(4, 4);
    rerender();

    await waitFor(() =>
      expect(resetButton().getAttribute("aria-label")).toBe(
        "Reset session count to 4 sessions remaining",
      ),
    );
    // Reset is a no-op at the repaired value (nothing to undo yet).
    expect(resetButton()).toBeDisabled();

    // A later valid edit still has the repaired baseline to reset to.
    mocks.updateSessionPack.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: { success: true, sessionPack: { id: "pack_1", totalSessions: 4, remainingSessions: 3 } },
    });
    await repairTo(3);

    setPack(4, 3);
    rerender();

    await waitFor(() => expect(resetButton()).toBeEnabled());
    expect(resetButton().getAttribute("aria-label")).toBe(
      "Reset session count to 4 sessions remaining",
    );
  });

  it("keeps Reset disabled when the pack is still over capacity", async () => {
    setPack(4, 5);
    renderControls();

    expect(resetButton()).toBeDisabled();
    expect(resetButton().getAttribute("aria-label")).toBe(
      "Reset session count unavailable — this pack has more sessions remaining than its pack size",
    );
  });
});
