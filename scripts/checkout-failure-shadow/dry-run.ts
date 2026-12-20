import {
  ALERT_SCHEMA,
  CLASSIFIER_VERSION,
  POLICY_VERSION,
  SHADOW_POLICY_DEFAULTS,
  runShadowWindow,
  type ShadowAlertEnvelope,
  type ShadowEvaluationResult,
} from "./classifier";
import {
  burstOutageEvents,
  classificationFixtures,
  duplicateDeliveryPair,
  repeatedCustomerEvents,
} from "./fixtures";

function envelopeSummary(envelope: ShadowAlertEnvelope): {
  envelopeId: string;
  dedupeKey: string;
  category: ShadowAlertEnvelope["category"];
  severity: ShadowAlertEnvelope["severity"];
  priority: ShadowAlertEnvelope["priority"];
  routing: ShadowAlertEnvelope["routing"];
  requiresHumanReview: boolean;
  humanReviewReasons: string[];
  deliveryMode: ShadowAlertEnvelope["deliveryMode"];
  liveSend: false;
  liveSends: 0;
  wroteAnything: false;
  recommendedAction: ShadowAlertEnvelope["recommendedAction"];
  allowedAutonomousActions: ShadowAlertEnvelope["allowedAutonomousActions"];
} {
  return {
    envelopeId: envelope.envelopeId,
    dedupeKey: envelope.dedupeKey,
    category: envelope.category,
    severity: envelope.severity,
    priority: envelope.priority,
    routing: envelope.routing,
    requiresHumanReview: envelope.requiresHumanReview,
    humanReviewReasons: envelope.humanReviewReasons,
    deliveryMode: envelope.deliveryMode,
    liveSend: envelope.liveSend,
    liveSends: envelope.liveSends,
    wroteAnything: envelope.wroteAnything,
    recommendedAction: envelope.recommendedAction,
    allowedAutonomousActions: envelope.allowedAutonomousActions,
  };
}

function allDryRunInvariantsHold(result: ShadowEvaluationResult): boolean {
  return (
    result.stats.liveSends === 0 &&
    result.stats.wroteAnything === false &&
    result.envelopes.every(
      (envelope) =>
        envelope.schema === ALERT_SCHEMA &&
        envelope.deliveryMode === "dry_run" &&
        envelope.liveSend === false &&
        envelope.liveSends === 0 &&
        envelope.wroteAnything === false &&
        envelope.recommendedAction === "human_triage_only" &&
        envelope.allowedAutonomousActions.length === 0 &&
        envelope.privacy.containsRawPii === false &&
        envelope.privacy.hashedIdentifiers === true &&
        envelope.privacy.rawCustomerFieldsIncluded.length === 0
    )
  );
}

function main(): void {
  const classification = runShadowWindow(
    classificationFixtures.map((fixture) => fixture.event)
  );
  const duplicate = runShadowWindow(duplicateDeliveryPair);
  const burst = runShadowWindow(burstOutageEvents);
  const repeated = runShadowWindow(repeatedCustomerEvents);
  const runs = [classification, duplicate, burst, repeated];
  const allInvariantsHold = runs.every(allDryRunInvariantsHold);

  const output = {
    mode: "synthetic-checkout-failure-shadow-dry-run",
    classifierVersion: CLASSIFIER_VERSION,
    policyVersion: POLICY_VERSION,
    alertSchema: ALERT_SCHEMA,
    constraints: {
      deliveryMode: "dry_run",
      liveRead: false,
      liveSend: false,
      liveSends: 0,
      wroteAnything: false,
      networkCalls: 0,
      autoSends: 0,
    },
    assumptions: {
      policyDefaults: SHADOW_POLICY_DEFAULTS,
      note: "Hypotheses/config awaiting #53 policy confirmation; no FX or vendor/model calls.",
    },
    counts: {
      classificationFixtures: classificationFixtures.length,
      classificationEnvelopes: classification.envelopes.length,
      classificationRejected: classification.rejected.length,
      classificationSuppressed: classification.suppressed.length,
      duplicateSuppressed: duplicate.suppressed.length,
      duplicateEnvelopes: duplicate.envelopes.length,
      burstEnvelopes: burst.envelopes.length,
      repeatedEnvelopes: repeated.envelopes.length,
      totalEnvelopes: runs.reduce(
        (sum, result) => sum + result.envelopes.length,
        0
      ),
    },
    invariants: {
      allDryRunInvariantsHold: allInvariantsHold,
      liveSends: runs.reduce((sum, result) => sum + result.stats.liveSends, 0),
      wroteAnything: runs.some((result) => result.stats.wroteAnything),
      allHumanTriageOnly: runs.every((result) =>
        result.envelopes.every(
          (envelope) => envelope.recommendedAction === "human_triage_only"
        )
      ),
    },
    envelopes: [
      ...classification.envelopes,
      ...duplicate.envelopes,
      ...burst.envelopes,
      ...repeated.envelopes,
    ].map(envelopeSummary),
  };

  if (!allInvariantsHold) {
    throw new Error("checkout-failure shadow dry-run invariant failure");
  }
  console.log(JSON.stringify(output, null, 2));
}

main();
