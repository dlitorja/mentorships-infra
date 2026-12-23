/**
 * Axiom infra log/trace alert definitions (staging-only, no live API calls).
 *
 * Existing `scripts/axiom-monitors.mjs` covers A1–A9 app/Inngest log monitors.
 * These definitions fill the infra gaps: OTLP worker logs, trace 5xx/error
 * bursts, and explicit correlation fields in alert grouping.
 *
 * The trace field names below are a template: trace ingestion/schema is not
 * currently documented in this repo, so an operator must confirm them against
 * staging Axiom data before provisioning. No token/dataset is read in tests.
 */

import {
  resolveCorrelation,
  toAxiomCorrelationFields,
  type CorrelationContext,
} from "./correlation";

export const AXIOM_INFRA_ALERTS_ENABLED = "AXIOM_INFRA_ALERTS_ENABLED";
export const AXIOM_INFRA_LOGS_DATASET = "AXIOM_INFRA_LOGS_DATASET";
export const AXIOM_INFRA_TRACES_DATASET = "AXIOM_INFRA_TRACES_DATASET";
export const AXIOM_DEFAULT_NOTIFIER_ID = "M4xrzemJqn90Vk72qP";

const SAFE_DATASET = /^[A-Za-z0-9_.:-]{1,160}$/;
const SAFE_NOTIFIER = /^[A-Za-z0-9_.:-]{1,160}$/;

export type AxiomInfraMonitorDefinition = {
  id: string;
  name: string;
  datasetKind: "logs" | "traces";
  type: "Threshold";
  description: string;
  /**
   * Trace dataset field names are a staging-confirmation template. Log
   * definitions use the documented app/OTLP fields.
   */
  requiresSchemaConfirmation?: boolean;
  buildQuery: (dataset: string) => string;
  operator: "Above" | "Below";
  threshold: number;
  intervalMinutes: number;
  rangeMinutes: number;
};

export const AXIOM_CORRELATION_FIELDS = [
  "requestId",
  "releaseSha",
  "$app_version",
] as const;

function datasetLiteral(dataset: string): string {
  // Dataset names are constrained to safe identifier characters before this
  // is called, so they cannot escape the APL string literal.
  return `['${dataset}']`;
}

export const AXIOM_INFRA_MONITOR_DEFINITIONS: readonly AxiomInfraMonitorDefinition[] = [
  {
    id: "I1",
    name: "I1 — Infra log error burst",
    datasetKind: "logs",
    type: "Threshold",
    description:
      "Broad Axiom log error burst (app/worker/infra logs). Includes shared correlation fields in the group projection; threshold 25 errors in 5m.",
    buildQuery: (dataset) =>
      `${datasetLiteral(dataset)} | where _time > ago(5m) | where level == "error" or severity_text == "ERROR" or severity_number >= 17 | summarize errors = count(), requestIds = make_list(requestId, 5) by source, releaseSha, ['$app_version'] | where errors >= 25`,
    operator: "Above",
    threshold: 25,
    intervalMinutes: 5,
    rangeMinutes: 5,
  },
  {
    id: "I2",
    name: "I2 — Trigger worker task error spike",
    datasetKind: "logs",
    type: "Threshold",
    description:
      "OTLP worker/task errors from Trigger.dev (severity_number >= 17), grouped by task and correlation fields; request IDs are supporting details only.",
    buildQuery: (dataset) =>
      `${datasetLiteral(dataset)} | where _time > ago(10m) | where severity_number >= 17 | summarize errors = count(), requestIds = make_list(requestId, 5) by task = tostring(['attributes.custom']['ctx.task.id']), releaseSha, ['$app_version'] | where errors >= 3`,
    operator: "Above",
    threshold: 3,
    intervalMinutes: 10,
    rangeMinutes: 10,
  },
  {
    id: "I3",
    name: "I3 — Trace 5xx/error burst",
    datasetKind: "traces",
    type: "Threshold",
    requiresSchemaConfirmation: true,
    description:
      "Trace error/5xx burst by service and shared correlation fields; request IDs are supporting details only. Trace field names require staging schema confirmation before provisioning.",
    buildQuery: (dataset) =>
      `${datasetLiteral(dataset)} | where _time > ago(10m) | where status_code >= 500 or error == true or level == "error" | summarize errors = count(), requestIds = make_list(requestId, 5) by service = tostring(['service.name']), releaseSha, ['$app_version'] | where errors >= 3`,
    operator: "Above",
    threshold: 3,
    intervalMinutes: 10,
    rangeMinutes: 10,
  },
];

export type AxiomInfraAlertSettings = {
  enabled: boolean;
  logsDataset: string | null;
  tracesDataset: string | null;
  notifierId: string;
};

function cleanDataset(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_DATASET.test(trimmed)) return null;
  if (/^(?:null|undefined|unknown|placeholder|\[sensitive\])$/i.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return null;
  return trimmed;
}

function cleanNotifierId(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (SAFE_NOTIFIER.test(trimmed) && !trimmed.startsWith("<")) {
      return trimmed;
    }
  }
  return AXIOM_DEFAULT_NOTIFIER_ID;
}

export function resolveAxiomInfraAlertSettings(
  env: Record<string, string | undefined> = process.env
): AxiomInfraAlertSettings {
  return {
    enabled: env[AXIOM_INFRA_ALERTS_ENABLED] === "true",
    logsDataset:
      cleanDataset(env[AXIOM_INFRA_LOGS_DATASET]) ??
      cleanDataset(env.AXIOM_DATASET) ??
      null,
    tracesDataset: cleanDataset(env[AXIOM_INFRA_TRACES_DATASET]) ?? null,
    notifierId: cleanNotifierId(env.AXIOM_NOTIFIER_ID),
  };
}

export type AxiomInfraMonitorPayload = {
  id: string;
  name: string;
  description: string;
  type: "Threshold";
  aplQuery: string;
  operator: "Above" | "Below";
  threshold: number;
  intervalMinutes: number;
  rangeMinutes: number;
  notifierIds: string[];
  notifyByGroup: boolean;
  skipResolved: boolean;
  alertOnNoData: boolean;
  correlationFields: readonly ["requestId", "releaseSha", "$app_version"];
};

export type AxiomInfraPayloadBuildResult =
  | {
      ok: true;
      dryRun: true;
      settings: AxiomInfraAlertSettings;
      monitors: AxiomInfraMonitorPayload[];
      requiresSchemaConfirmation: string[];
    }
  | {
      ok: false;
      dryRun: true;
      reason:
        | "disabled"
        | "missing_logs_dataset"
        | "missing_traces_dataset";
      monitors: [];
    };

/**
 * Pure payload builder: no network/Axiom API calls. Missing/disabled config
 * fails closed with no payloads; `--apply` is an explicit operator action.
 */
export function buildAxiomInfraMonitorPayloads(
  settings: AxiomInfraAlertSettings
): AxiomInfraPayloadBuildResult {
  if (!settings.enabled) {
    return {
      ok: false,
      dryRun: true,
      reason: "disabled",
      monitors: [],
    };
  }
  if (!settings.logsDataset) {
    return {
      ok: false,
      dryRun: true,
      reason: "missing_logs_dataset",
      monitors: [],
    };
  }
  if (!settings.tracesDataset) {
    return {
      ok: false,
      dryRun: true,
      reason: "missing_traces_dataset",
      monitors: [],
    };
  }

  const monitors: AxiomInfraMonitorPayload[] = [];
  for (const definition of AXIOM_INFRA_MONITOR_DEFINITIONS) {
    const dataset =
      definition.datasetKind === "logs"
        ? settings.logsDataset
        : settings.tracesDataset;
    monitors.push({
      id: definition.id,
      name: definition.name,
      description: definition.description,
      type: definition.type,
      aplQuery: definition.buildQuery(dataset),
      operator: definition.operator,
      threshold: definition.threshold,
      intervalMinutes: definition.intervalMinutes,
      rangeMinutes: definition.rangeMinutes,
      notifierIds: [settings.notifierId],
      notifyByGroup: false,
      skipResolved: false,
      alertOnNoData: false,
      correlationFields: AXIOM_CORRELATION_FIELDS,
    });
  }

  return {
    ok: true,
    dryRun: true,
    settings,
    monitors,
    requiresSchemaConfirmation: AXIOM_INFRA_MONITOR_DEFINITIONS.filter(
      (definition) => definition.requiresSchemaConfirmation
    ).map((definition) => definition.id),
  };
}

export function buildAxiomInfraAlertCorrelationContext(
  input: {
    requestId?: unknown;
    releaseSha?: unknown;
    appVersion?: unknown;
  } = {},
  env: Record<string, string | undefined> = process.env
): CorrelationContext & ReturnType<typeof toAxiomCorrelationFields> {
  const correlation = resolveCorrelation(input, env);
  return {
    ...correlation,
    ...toAxiomCorrelationFields(correlation),
  };
}
