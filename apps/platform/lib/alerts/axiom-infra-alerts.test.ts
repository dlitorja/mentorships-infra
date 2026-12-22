import { describe, expect, it } from "vitest";
import {
  AXIOM_INFRA_MONITOR_DEFINITIONS,
  buildAxiomInfraAlertCorrelationContext,
  buildAxiomInfraMonitorPayloads,
  resolveAxiomInfraAlertSettings,
} from "./axiom-infra-alerts";

describe("Axiom infra log/trace alerts", () => {
  it("is disabled by default with no payloads", () => {
    const settings = resolveAxiomInfraAlertSettings({});
    expect(settings.enabled).toBe(false);
    expect(buildAxiomInfraMonitorPayloads(settings)).toEqual({
      ok: false,
      dryRun: true,
      reason: "disabled",
      monitors: [],
    });
  });

  it("requires valid log and trace datasets (rejecting placeholders)", () => {
    expect(
      resolveAxiomInfraAlertSettings({
        AXIOM_INFRA_ALERTS_ENABLED: "true",
        AXIOM_INFRA_LOGS_DATASET: "<dataset>",
        AXIOM_INFRA_TRACES_DATASET: "placeholder",
      })
    ).toMatchObject({ enabled: true, logsDataset: null, tracesDataset: null });

    const enabled = resolveAxiomInfraAlertSettings({
      AXIOM_INFRA_ALERTS_ENABLED: "true",
      AXIOM_INFRA_LOGS_DATASET: "mentorships-staging",
      AXIOM_INFRA_TRACES_DATASET: "mentorships-staging-traces",
    });
    expect(buildAxiomInfraMonitorPayloads(enabled)).toMatchObject({
      ok: true,
      dryRun: true,
      requiresSchemaConfirmation: ["I3"],
    });
  });

  it("builds log and trace monitor payloads with shared correlation fields", () => {
    const settings = resolveAxiomInfraAlertSettings({
      AXIOM_INFRA_ALERTS_ENABLED: "true",
      AXIOM_DATASET: "mentorships-staging",
      AXIOM_INFRA_TRACES_DATASET: "mentorships-staging-traces",
    });
    const result = buildAxiomInfraMonitorPayloads(settings);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.monitors).toHaveLength(
      AXIOM_INFRA_MONITOR_DEFINITIONS.length
    );
    expect(result.monitors.map((monitor) => monitor.id)).toEqual([
      "I1",
      "I2",
      "I3",
    ]);
    for (const monitor of result.monitors) {
      expect(monitor.aplQuery).toContain("requestIds = make_list(requestId, 5)");
      expect(monitor.aplQuery).toContain("releaseSha");
      expect(monitor.aplQuery).toContain("$app_version");
      expect(monitor.aplQuery).not.toMatch(
        /summarize errors = count\(\) by [^|]*\brequestId\b/
      );
      expect(monitor.notifierIds).toEqual(["M4xrzemJqn90Vk72qP"]);
      expect(JSON.stringify(monitor)).not.toMatch(/xa[ta]_|Bearer|token/i);
    }
    expect(result.monitors[0].aplQuery).toContain(
      "by source, releaseSha, ['$app_version']"
    );
    expect(result.monitors[1].aplQuery).toContain(
      "releaseSha, ['$app_version'] | where errors >= 3"
    );
    expect(result.monitors[0].aplQuery).toContain("mentorships-staging");
    expect(result.monitors[2].aplQuery).toContain(
      "mentorships-staging-traces"
    );
  });

  it("attaches shared correlation fields to infra alert context", () => {
    const correlation = buildAxiomInfraAlertCorrelationContext(
      { requestId: "req-infra", releaseSha: "sha-infra" },
      { NEXT_PUBLIC_APP_VERSION: "2.0.0" }
    );
    expect(correlation).toMatchObject({
      requestId: "req-infra",
      releaseSha: "sha-infra",
      appVersion: "2.0.0",
      $app_version: "2.0.0",
    });
  });
});
