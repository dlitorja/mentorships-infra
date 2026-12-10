import { describe, expect, it } from "vitest";
import {
  AXIOM_REDACTED_PLACEHOLDER,
  resolveAxiomLogExportSettings,
} from "../../src/axiom-log-export";

function env(overrides: Record<string, string | undefined> = {}) {
  return {
    AXIOM_TOKEN: "xaat-test-token",
    AXIOM_DATASET: "mentorships-staging",
    AXIOM_INGEST_URL: "https://api.axiom.co",
    ...overrides,
  };
}

describe("resolveAxiomLogExportSettings", () => {
  it("builds the OTLP logs endpoint and carries the dataset", () => {
    expect(resolveAxiomLogExportSettings(env())).toEqual({
      url: "https://api.axiom.co/v1/logs",
      token: "xaat-test-token",
      dataset: "mentorships-staging",
    });
  });

  it("stays inert when the deployment is not configured", () => {
    expect(resolveAxiomLogExportSettings({})).toBeNull();
    expect(resolveAxiomLogExportSettings(env({ AXIOM_TOKEN: undefined }))).toBeNull();
    expect(resolveAxiomLogExportSettings(env({ AXIOM_DATASET: "   " }))).toBeNull();
  });

  it("rejects the redacted local template instead of exporting with a placeholder", () => {
    // The root `.env.local` in this repo is a redacted template. A developer
    // deploy or `trigger dev` must not ship logs with `Bearer [SENSITIVE]`.
    expect(
      resolveAxiomLogExportSettings(env({ AXIOM_TOKEN: AXIOM_REDACTED_PLACEHOLDER }))
    ).toBeNull();
    expect(
      resolveAxiomLogExportSettings(env({ AXIOM_DATASET: AXIOM_REDACTED_PLACEHOLDER }))
    ).toBeNull();
  });

  it("falls back to AXIOM_URL, then to the public Axiom domain", () => {
    expect(
      resolveAxiomLogExportSettings(env({ AXIOM_INGEST_URL: undefined, AXIOM_URL: "https://eu.edge.axiom.co" }))
    ).toEqual({
      url: "https://eu.edge.axiom.co/v1/logs",
      token: "xaat-test-token",
      dataset: "mentorships-staging",
    });

    expect(
      resolveAxiomLogExportSettings(
        env({ AXIOM_INGEST_URL: undefined, AXIOM_URL: undefined })
      )
    ).toEqual({
      url: "https://api.axiom.co/v1/logs",
      token: "xaat-test-token",
      dataset: "mentorships-staging",
    });
  });

  it("does not double the slash on a trailing-slash base URL", () => {
    expect(
      resolveAxiomLogExportSettings(env({ AXIOM_INGEST_URL: "https://api.axiom.co/" }))?.url
    ).toBe("https://api.axiom.co/v1/logs");
  });

  it("rejects a base URL that is not absolute http(s)", () => {
    expect(
      resolveAxiomLogExportSettings(env({ AXIOM_INGEST_URL: "api.axiom.co" }))
    ).toBeNull();
    expect(
      resolveAxiomLogExportSettings(env({ AXIOM_INGEST_URL: "ftp://api.axiom.co" }))
    ).toBeNull();
  });

  it("rejects credential values that would corrupt the exporter headers", () => {
    // Both values are sent as HTTP headers (Authorization, X-Axiom-Dataset).
    expect(
      resolveAxiomLogExportSettings(env({ AXIOM_TOKEN: "xaat-token\nX-Injected: 1" }))
    ).toBeNull();
    expect(
      resolveAxiomLogExportSettings(env({ AXIOM_DATASET: "staging dataset" }))
    ).toBeNull();
  });
});
