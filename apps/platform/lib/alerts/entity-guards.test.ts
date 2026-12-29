import { describe, expect, it } from "vitest";
import {
  normalizeAlertEntityId,
  validateAlertEntityIds,
} from "./entity-guards";

describe("alert entity id guards", () => {
  it.each([
    null,
    undefined,
    "",
    "   ",
    "null",
    "undefined",
    "placeholder",
    "placeholder_ws",
    "your_product_id",
    "<workspace-id>",
    "[SENSITIVE]",
    "user@example.com",
    "https://example.com/ws",
    "00000000-0000-0000-0000-000000000000",
  ])("rejects blank/null/placeholder/PII value %p", (value) => {
    expect(normalizeAlertEntityId(value)).toBeNull();
  });

  it("trims and keeps real IDs", () => {
    expect(normalizeAlertEntityId("  prod_42  ")).toBe("prod_42");
    expect(normalizeAlertEntityId("ws_abc-123")).toBe("ws_abc-123");
  });

  it("requires valid product and workspace ids for scoped alerts", () => {
    expect(
      validateAlertEntityIds({
        productId: "prod_42",
        workspaceId: "ws_42",
        requireWorkspaceId: true,
      })
    ).toEqual({ ok: true, productId: "prod_42", workspaceId: "ws_42" });

    for (const bad of [null, undefined, "", "   ", "null", "placeholder_ws"]) {
      expect(
        validateAlertEntityIds({
          productId: "prod_42",
          workspaceId: bad,
          requireWorkspaceId: true,
        })
      ).toEqual({
        ok: false,
        field: "workspaceId",
        reason: "missing_or_invalid_workspace_id",
      });
    }
  });

  it("drops blank or placeholder product id", () => {
    for (const bad of [null, undefined, "", "  ", "placeholder_prod", "n/a"]) {
      expect(
        validateAlertEntityIds({ productId: bad, workspaceId: "ws_42" })
      ).toEqual({
        ok: false,
        field: "productId",
        reason: "missing_or_invalid_product_id",
      });
    }
  });

  it("allows omitted optional workspace but rejects a provided invalid value", () => {
    expect(
      validateAlertEntityIds({ productId: "prod_42", workspaceId: undefined })
    ).toEqual({ ok: true, productId: "prod_42", workspaceId: null });
    expect(
      validateAlertEntityIds({ productId: "prod_42", workspaceId: "  " })
    ).toEqual({
      ok: false,
      field: "workspaceId",
      reason: "missing_or_invalid_workspace_id",
    });
  });
});
