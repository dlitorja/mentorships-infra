import { beforeEach, describe, expect, it, vi } from "vitest";

const { requireRoleMock } = vi.hoisted(() => ({ requireRoleMock: vi.fn() }));
const { sendOpsAlertMock } = vi.hoisted(() => ({ sendOpsAlertMock: vi.fn() }));

vi.mock("@/lib/auth-helpers", () => ({
  requireRoleForApi: requireRoleMock,
}));
vi.mock("@/lib/ops-alerts", () => ({
  sendOpsAlert: sendOpsAlertMock,
}));

import { POST } from "./route";

describe("POST /api/admin/ops-alerts/test", () => {
  beforeEach(() => {
    requireRoleMock.mockReset();
    requireRoleMock.mockResolvedValue({ id: "user_admin", role: "admin" });
    sendOpsAlertMock.mockReset();
    sendOpsAlertMock.mockResolvedValue({ sent: true });
  });

  it("sends a uniquely-keyed info alert and reports delivery", async () => {
    const res = await POST();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ sent: true });
    expect(sendOpsAlertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "info",
        event: "ops.test_alert",
        dedupeKey: expect.stringMatching(/^ops\.test_alert:\d+$/),
      })
    );
  });

  it("reports a delivery failure without throwing", async () => {
    sendOpsAlertMock.mockResolvedValue({
      sent: false,
      reason: "not_configured",
    });

    const res = await POST();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ sent: false, reason: "not_configured" });
  });

  it("forbids a non-admin", async () => {
    requireRoleMock.mockRejectedValue(new Error("Forbidden"));

    const res = await POST();

    expect(res.status).toBe(403);
    expect(sendOpsAlertMock).not.toHaveBeenCalled();
  });
});
