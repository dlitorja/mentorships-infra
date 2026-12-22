/**
 * Idempotent alert-recipient/target cleanup.
 *
 * The repo's alert delivery is a shared Discord webhook (`ALERT_WEBHOOK_URL`)
 * plus durable `opsAlerts` rows; there is no per-user ops-alert subscription
 * table yet. This module is the pure cleanup seam for staging alert targets:
 * removing an already-removed recipient, product, workspace, or entity is a
 * safe no-op, and orphaned targets are pruned without sends/unsubscribes.
 */

import { normalizeAlertEntityId } from "./entity-guards";
import type { DigestEntry } from "./digest";

export type AlertRecipient = {
  id: string;
  destination?: string;
  active?: boolean;
};

export type AlertTarget = {
  id: string;
  recipientId: string;
  productId?: string;
  workspaceId?: string;
  entityId?: string;
};

export type AlertCleanupInput = {
  recipients?: readonly AlertRecipient[];
  targets?: readonly AlertTarget[];
  removedRecipientIds?: readonly unknown[];
  removedProductIds?: readonly unknown[];
  removedWorkspaceIds?: readonly unknown[];
  removedEntityIds?: readonly unknown[];
};

export type AlertCleanupResult = {
  recipients: AlertRecipient[];
  targets: AlertTarget[];
  changed: boolean;
  alreadyRemoved: boolean;
  removedRecipientIds: string[];
  removedTargetCount: number;
  skippedInvalidIds: string[];
};

function normalizeIdSet(values: readonly unknown[] | undefined): {
  ids: Set<string>;
  skipped: string[];
} {
  const ids = new Set<string>();
  const skipped: string[] = [];
  for (const value of values ?? []) {
    const normalized = normalizeAlertEntityId(value);
    if (normalized) ids.add(normalized);
    else skipped.push(typeof value === "string" ? value : typeof value);
  }
  return { ids, skipped };
}

function normalizeTargetId(value: unknown): string | null {
  return normalizeAlertEntityId(value);
}

/**
 * Removes recipients and any targets referencing a removed recipient,
 * product, workspace, entity, or already-missing recipient. Running it twice
 * returns `changed: false` / `alreadyRemoved: true` on the second call.
 */
export function cleanupAlertTargets(input: AlertCleanupInput): AlertCleanupResult {
  const removedRecipients = normalizeIdSet(input.removedRecipientIds);
  const removedProducts = normalizeIdSet(input.removedProductIds);
  const removedWorkspaces = normalizeIdSet(input.removedWorkspaceIds);
  const removedEntities = normalizeIdSet(input.removedEntityIds);
  const skippedInvalidIds = [
    ...removedRecipients.skipped,
    ...removedProducts.skipped,
    ...removedWorkspaces.skipped,
    ...removedEntities.skipped,
  ];

  const originalRecipients = [...(input.recipients ?? [])];
  const originalTargets = [...(input.targets ?? [])];

  const recipients = originalRecipients.filter((recipient) => {
    const id = normalizeAlertEntityId(recipient.id);
    if (!id) return false;
    if (recipient.active === false) return false;
    return !removedRecipients.ids.has(id);
  });
  const remainingRecipientIds = new Set(
    recipients
      .map((recipient) => normalizeAlertEntityId(recipient.id))
      .filter((id): id is string => id !== null)
  );

  const targets = originalTargets.filter((target) => {
    const targetId = normalizeTargetId(target.id);
    const recipientId = normalizeTargetId(target.recipientId);
    const productId = normalizeTargetId(target.productId);
    const workspaceId = normalizeTargetId(target.workspaceId);
    const entityId = normalizeTargetId(target.entityId);
    if (!targetId || !recipientId) return false;
    if (!remainingRecipientIds.has(recipientId)) return false;
    if (productId && removedProducts.ids.has(productId)) return false;
    if (workspaceId && removedWorkspaces.ids.has(workspaceId)) return false;
    if (entityId && removedEntities.ids.has(entityId)) return false;
    return true;
  });

  const changed =
    recipients.length !== originalRecipients.length ||
    targets.length !== originalTargets.length;
  const removedRecipientIds = originalRecipients
    .map((recipient) => normalizeAlertEntityId(recipient.id))
    .filter(
      (id): id is string => id !== null && !remainingRecipientIds.has(id)
    );

  return {
    recipients,
    targets,
    changed,
    alreadyRemoved: !changed,
    removedRecipientIds,
    removedTargetCount: originalTargets.length - targets.length,
    skippedInvalidIds,
  };
}

/** Single-recipient unsubscribe is idempotent even when already absent. */
export function unsubscribeAlertRecipient(input: {
  recipientId: unknown;
  recipients?: readonly AlertRecipient[];
  targets?: readonly AlertTarget[];
}): AlertCleanupResult & { recipientId: string | null; alreadyRemoved: boolean } {
  const recipientId = normalizeAlertEntityId(input.recipientId);
  if (!recipientId) {
    return {
      recipients: [...(input.recipients ?? [])],
      targets: [...(input.targets ?? [])],
      changed: false,
      alreadyRemoved: true,
      removedRecipientIds: [],
      removedTargetCount: 0,
      skippedInvalidIds: [String(input.recipientId)],
      recipientId: null,
    };
  }
  const result = cleanupAlertTargets({
    recipients: input.recipients,
    targets: input.targets,
    removedRecipientIds: [recipientId],
  });
  return { ...result, recipientId };
}

/** Drop pending digest entries whose product/workspace has been removed. */
export function pruneDigestEntriesForRemovedEntities(
  entries: readonly DigestEntry[],
  removed: {
    removedProductIds?: readonly unknown[];
    removedWorkspaceIds?: readonly unknown[];
  }
): { entries: DigestEntry[]; pruned: number; alreadyRemoved: boolean } {
  const products = normalizeIdSet(removed.removedProductIds).ids;
  const workspaces = normalizeIdSet(removed.removedWorkspaceIds).ids;
  const next = entries.filter((entry) => {
    const parts = entry.groupKey.split(":");
    const hasRemovedProduct = parts.some((part) => products.has(part));
    const hasRemovedWorkspace = parts.some((part) => workspaces.has(part));
    return !hasRemovedProduct && !hasRemovedWorkspace;
  });
  const pruned = entries.length - next.length;
  return { entries: next, pruned, alreadyRemoved: pruned === 0 };
}
