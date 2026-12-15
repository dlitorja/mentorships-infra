import { describe, expect, it } from "vitest";
import { collectWorkspaceScopedB2Env } from "../../src/trigger-scoped-b2-env";

describe("collectWorkspaceScopedB2Env", () => {
  it("emits both halves when both are valid", () => {
    const out = collectWorkspaceScopedB2Env({
      WORKSPACE_STORAGE_B2_KEY_ID: "ws-key",
      WORKSPACE_STORAGE_B2_APPLICATION_KEY: "ws-secret",
    });
    expect(out.entries).toEqual([
      { name: "WORKSPACE_STORAGE_B2_KEY_ID", value: "ws-key" },
      { name: "WORKSPACE_STORAGE_B2_APPLICATION_KEY", value: "ws-secret" },
    ]);
    expect(out.warnings).toEqual([]);
  });

  it("emits neither half when the other is missing", () => {
    const out = collectWorkspaceScopedB2Env({
      WORKSPACE_STORAGE_B2_KEY_ID: "ws-key",
    });
    expect(out.entries).toEqual([]);
    expect(out.warnings.join(" ")).toContain("both values must be valid");
  });

  it("emits neither half when one is a placeholder", () => {
    const out = collectWorkspaceScopedB2Env({
      WORKSPACE_STORAGE_B2_KEY_ID: "ws-key",
      WORKSPACE_STORAGE_B2_APPLICATION_KEY: "<COPY_FROM_BITWARDEN>",
    });
    expect(out.entries).toEqual([]);
    expect(out.warnings.join(" ")).toContain("template placeholder");
    expect(out.warnings.join(" ")).toContain("both values must be valid");
  });

  it("emits neither half when redacted", () => {
    const out = collectWorkspaceScopedB2Env({
      WORKSPACE_STORAGE_B2_KEY_ID: "[SENSITIVE]",
      WORKSPACE_STORAGE_B2_APPLICATION_KEY: "ws-secret",
    });
    expect(out.entries).toEqual([]);
  });
});
