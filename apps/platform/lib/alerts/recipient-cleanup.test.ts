import { describe, expect, it } from "vitest";
import {
  cleanupAlertTargets,
  pruneDigestEntriesForRemovedEntities,
  unsubscribeAlertRecipient,
  type AlertRecipient,
  type AlertTarget,
} from "./recipient-cleanup";
import type { DigestEntry } from "./digest";

const recipients: AlertRecipient[] = [
  { id: "recipient_1", destination: "ops-channel" },
  { id: "recipient_2" },
];

const targets: AlertTarget[] = [
  {
    id: "target_1",
    recipientId: "recipient_1",
    productId: "prod_42",
    workspaceId: "ws_42",
  },
  {
    id: "target_2",
    recipientId: "recipient_2",
    productId: "prod_43",
    workspaceId: "ws_43",
  },
  {
    id: "target_stale",
    recipientId: "recipient_already_removed",
    productId: "prod_44",
  },
];

describe("idempotent alert recipient/target cleanup", () => {
  it("removes a recipient and its targets, then reports already-removed on replay", () => {
    const first = cleanupAlertTargets({
      recipients,
      targets,
      removedRecipientIds: ["recipient_1"],
    });
    expect(first.changed).toBe(true);
    expect(first.alreadyRemoved).toBe(false);
    expect(first.recipients.map((r) => r.id)).toEqual(["recipient_2"]);
    expect(first.targets.map((t) => t.id)).toEqual(["target_2"]);
    expect(first.removedRecipientIds).toEqual(["recipient_1"]);
    expect(first.removedTargetCount).toBe(2);

    const replay = cleanupAlertTargets({
      recipients: first.recipients,
      targets: first.targets,
      removedRecipientIds: ["recipient_1"],
    });
    expect(replay.changed).toBe(false);
    expect(replay.alreadyRemoved).toBe(true);
    expect(replay.targets.map((t) => t.id)).toEqual(["target_2"]);
  });

  it("prunes targets for removed products, workspaces, entities, and missing recipients", () => {
    const result = cleanupAlertTargets({
      recipients,
      targets,
      removedProductIds: ["prod_43"],
    });
    expect(result.targets.map((t) => t.id)).toEqual(["target_1"]);

    const byWorkspace = cleanupAlertTargets({
      recipients,
      targets,
      removedWorkspaceIds: ["ws_42"],
    });
    expect(byWorkspace.targets.map((t) => t.id)).toEqual(["target_2"]);

    const byEntity = cleanupAlertTargets({
      recipients,
      targets: [
        { ...targets[0], entityId: "entity_99" },
        targets[1],
      ],
      removedEntityIds: ["entity_99"],
    });
    expect(byEntity.targets.map((t) => t.id)).toEqual(["target_2"]);
  });

  it("handles already-removed/unknown recipients without sending or throwing", () => {
    const result = unsubscribeAlertRecipient({
      recipientId: "recipient_already_removed",
      recipients,
      targets,
    });
    expect(result.recipientId).toBe("recipient_already_removed");
    expect(result.changed).toBe(true);
    expect(result.targets.map((t) => t.id)).toEqual(["target_1", "target_2"]);

    const absent = unsubscribeAlertRecipient({
      recipientId: "recipient_already_removed",
      recipients: result.recipients,
      targets: result.targets,
    });
    expect(absent.changed).toBe(false);
    expect(absent.alreadyRemoved).toBe(true);
  });

  it("rejects invalid/blank IDs without throwing", () => {
    const result = cleanupAlertTargets({
      recipients,
      targets: [targets[0], targets[1]],
      removedRecipientIds: [null, "", "   ", "placeholder_recipient"],
      removedWorkspaceIds: ["   "],
    });
    expect(result.alreadyRemoved).toBe(true);
    expect(result.skippedInvalidIds.length).toBeGreaterThanOrEqual(4);
    const blankUnsubscribe = unsubscribeAlertRecipient({
      recipientId: "   ",
      recipients,
      targets,
    });
    expect(blankUnsubscribe.alreadyRemoved).toBe(true);
    expect(blankUnsubscribe.recipientId).toBeNull();
  });

  it("prunes digest entries for removed products/workspaces idempotently", () => {
    const entries: DigestEntry[] = [
      {
        groupKey: "posthog:checkout_error:prod_42:ws_42:issue_1",
        event: "posthog.digest.checkout_error",
        count: 2,
        firstSeenAt: 1,
        lastSeenAt: 1,
        severity: "warning",
      },
      {
        groupKey: "posthog:checkout_error:prod_43:ws_43:issue_2",
        event: "posthog.digest.checkout_error",
        count: 1,
        firstSeenAt: 1,
        lastSeenAt: 1,
        severity: "warning",
      },
    ];
    const removed = pruneDigestEntriesForRemovedEntities(entries, {
      removedWorkspaceIds: ["ws_42"],
    });
    expect(removed.pruned).toBe(1);
    expect(removed.entries).toHaveLength(1);
    expect(removed.alreadyRemoved).toBe(false);

    const replay = pruneDigestEntriesForRemovedEntities(removed.entries, {
      removedWorkspaceIds: ["ws_42"],
    });
    expect(replay.pruned).toBe(0);
    expect(replay.alreadyRemoved).toBe(true);
  });
});
