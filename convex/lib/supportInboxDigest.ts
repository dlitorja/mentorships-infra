/**
 * Pure grouping and sanitized digest/alert renderers for Tech Queue #55.
 *
 * Digest lines expose only sender, subject, age, priority (plus grouped count
 * and first/last age required by the approved grouping rule). Bodies,
 * excerpts, attachments, links, and credentials never enter these inputs.
 */

import {
  SUPPORT_INBOX_DIGEST_MAX_CHARS,
  SUPPORT_INBOX_DIGEST_MAX_GROUPS,
  SUPPORT_INBOX_DAY_MS,
  SUPPORT_INBOX_PRIORITIES,
  SUPPORT_INBOX_SHADOW_DAYS,
  SUPPORT_INBOX_SHADOW_MS,
  SUPPORT_INBOX_SIGNAL_CODES,
  compareSupportInboxPriorities,
  priorityRank,
  sanitizeSupportInboxSender,
  sanitizeSupportInboxSubject,
  sanitizeSupportInboxText,
  type SupportInboxPriority,
  type SupportInboxSignalCode,
} from "./supportInboxPolicy";

export type SupportInboxMessageRow = {
  groupKey: string;
  sender: string;
  subject: string;
  priority: SupportInboxPriority;
  urgent: boolean;
  signalCode: SupportInboxSignalCode;
  receivedAt: number;
};

export type SupportInboxDigestGroup = {
  groupKey: string;
  sender: string;
  subject: string;
  priority: SupportInboxPriority;
  urgent: boolean;
  signalCode: SupportInboxSignalCode;
  count: number;
  firstReceivedAt: number;
  lastReceivedAt: number;
};

export type SupportInboxGrouping = {
  totalMessages: number;
  totalGroups: number;
  groups: SupportInboxDigestGroup[];
  omittedGroups: number;
};

function formatStamp(ms: number): string {
  const date = new Date(ms);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())} ${two(
    date.getUTCHours()
  )}:${two(date.getUTCMinutes())}Z`;
}

export function formatSupportInboxAge(now: number, timestamp: number): string {
  const ageMs = Math.max(0, now - timestamp);
  if (ageMs < 60_000) return "<1m";
  if (ageMs < 3_600_000) return `${Math.floor(ageMs / 60_000)}m`;
  if (ageMs < SUPPORT_INBOX_DAY_MS) {
    return `${Math.floor(ageMs / 3_600_000)}h`;
  }
  return `${Math.floor(ageMs / SUPPORT_INBOX_DAY_MS)}d`;
}

export function groupSupportInboxMessages(
  rows: SupportInboxMessageRow[],
  maxGroups = 500
): SupportInboxGrouping {
  const byGroup = new Map<string, SupportInboxDigestGroup>();
  const ordered = [...rows].sort((a, b) => a.receivedAt - b.receivedAt);
  for (const row of ordered) {
    const existing = byGroup.get(row.groupKey);
    if (!existing) {
      byGroup.set(row.groupKey, {
        groupKey: row.groupKey,
        sender: sanitizeSupportInboxSender(row.sender),
        subject: sanitizeSupportInboxSubject(row.subject),
        priority: row.priority,
        urgent: row.urgent,
        signalCode: row.signalCode,
        count: 1,
        firstReceivedAt: row.receivedAt,
        lastReceivedAt: row.receivedAt,
      });
      continue;
    }
    existing.count += 1;
    existing.firstReceivedAt = Math.min(
      existing.firstReceivedAt,
      row.receivedAt
    );
    if (row.receivedAt >= existing.lastReceivedAt) {
      existing.lastReceivedAt = row.receivedAt;
      existing.sender = sanitizeSupportInboxSender(row.sender);
      existing.subject = sanitizeSupportInboxSubject(row.subject);
      existing.signalCode = row.signalCode;
    }
    if (
      priorityRank(row.priority) < priorityRank(existing.priority)
    ) {
      existing.priority = row.priority;
    }
    existing.urgent = existing.urgent || row.urgent;
    if (existing.urgent && existing.priority !== "P1") {
      existing.priority = "P1";
    }
  }

  const sorted = [...byGroup.values()].sort((a, b) => {
    const byPriority = compareSupportInboxPriorities(a.priority, b.priority);
    if (byPriority !== 0) return byPriority;
    if (b.lastReceivedAt !== a.lastReceivedAt) {
      return b.lastReceivedAt - a.lastReceivedAt;
    }
    return a.groupKey.localeCompare(b.groupKey);
  });
  const limit = Math.max(1, Math.trunc(maxGroups));
  const groups = sorted.slice(0, limit);
  return {
    totalMessages: rows.length,
    totalGroups: sorted.length,
    groups,
    omittedGroups: Math.max(0, sorted.length - groups.length),
  };
}

function shadowLabel(input: {
  windowEnd: number;
  shadowStartedAt: number;
  shadowComplete: boolean;
  urgentAllowed: boolean;
  museAllowed: boolean;
}): string {
  if (input.shadowComplete) {
    return `complete (>=${SUPPORT_INBOX_SHADOW_DAYS}d digest-only shadow); urgent Discord ${
      input.urgentAllowed ? "eligible" : "not enabled"
    }; Muse digest ${input.museAllowed ? "eligible" : "not enabled"}`;
  }
  const ageMs = Math.max(0, input.windowEnd - input.shadowStartedAt);
  const ageDays = Math.floor(ageMs / SUPPORT_INBOX_DAY_MS);
  return `digest-only day ${Math.min(
    SUPPORT_INBOX_SHADOW_DAYS - 1,
    ageDays
  )}/${SUPPORT_INBOX_SHADOW_DAYS} (${
    input.windowEnd < input.shadowStartedAt + SUPPORT_INBOX_SHADOW_MS
      ? "in progress"
      : "incomplete"
  }); urgent Discord held; Muse digest held`;
}

export function buildSupportInboxDigestMessage(input: {
  day: string;
  windowStart: number;
  windowEnd: number;
  grouping: SupportInboxGrouping;
  shadowStartedAt: number;
  shadowComplete: boolean;
  urgentAllowed: boolean;
  museAllowed: boolean;
  windowComplete?: boolean;
  deployment: { environment: string; host: string };
}): string {
  const { grouping } = input;
  const windowComplete = input.windowComplete ?? true;
  const headerLines = [
    `📋 SUPPORT INBOX SHADOW DIGEST · ${input.day} · ops-only`,
    `Window: digest window (${formatStamp(input.windowStart)}–${formatStamp(
      input.windowEnd
    )})`,
    `Messages: ${grouping.totalMessages} received · ${grouping.totalGroups} groups${
      grouping.omittedGroups > 0
        ? ` · top ${grouping.groups.length} shown`
        : ""
    }`,
    ...(windowComplete
      ? []
      : [
          `Window scan: INCOMPLETE (page cap reached); digest not delivered; cutoff unchanged`,
        ]),
    `Shadow: ${shadowLabel({
      windowEnd: input.windowEnd,
      shadowStartedAt: input.shadowStartedAt,
      shadowComplete: input.shadowComplete,
      urgentAllowed: input.urgentAllowed,
      museAllowed: input.museAllowed,
    })}`,
  ];
  const footerLines = [
    "Fields: sender, subject, age, priority only; no bodies/excerpts/attachments/links.",
    "Ops-only shadow; no replies sent; no mark-read.",
    `env: ${sanitizeSupportInboxText(
      input.deployment.environment,
      80
    )} · ${sanitizeSupportInboxText(input.deployment.host, 120)}`,
  ];
  const lines = grouping.groups.slice(0, SUPPORT_INBOX_DIGEST_MAX_GROUPS).map(
    (group) =>
      `- ${group.priority} · x${group.count} · age ${formatSupportInboxAge(
        input.windowEnd,
        group.lastReceivedAt
      )} (first ${formatSupportInboxAge(
        input.windowEnd,
        group.firstReceivedAt
      )} ago, last ${formatSupportInboxAge(
        input.windowEnd,
        group.lastReceivedAt
      )} ago) · ${group.sender} · ${group.subject}`
  );
  if (lines.length === 0) lines.push("- none");
  const omitted = Math.max(
    0,
    grouping.totalGroups - lines.length
  );

  const compose = (bodyLines: string[], omittedCount: number): string => {
    const all = [...headerLines, ...bodyLines];
    if (omittedCount > 0) all.push(`- +${omittedCount} more group(s) omitted`);
    all.push(...footerLines);
    return all.join("\n");
  };

  const bodyLines: string[] = [];
  let omittedCount = omitted;
  for (const line of lines) {
    const candidate = [...bodyLines, line];
    if (
      compose(candidate, omittedCount).length >
      SUPPORT_INBOX_DIGEST_MAX_CHARS
    ) {
      omittedCount += 1;
      continue;
    }
    bodyLines.push(line);
  }
  let content = compose(bodyLines, omittedCount);
  if (content.length > SUPPORT_INBOX_DIGEST_MAX_CHARS) {
    content = `${content.slice(0, SUPPORT_INBOX_DIGEST_MAX_CHARS - 1)}…`;
  }
  return content;
}

export function buildSupportInboxUrgentAlertMessage(input: {
  group: SupportInboxDigestGroup;
  signalCode: SupportInboxSignalCode;
  now: number;
  deployment: { environment: string; host: string };
}): string {
  const { group } = input;
  const safeSignal = (SUPPORT_INBOX_SIGNAL_CODES as readonly string[]).includes(
    input.signalCode
  )
    ? input.signalCode
    : "general";
  const lines = [
    "🚨 SUPPORT INBOX URGENT · ops-only",
    `Priority: ${group.priority}`,
    `Messages: ${group.count} (grouped)`,
    `Age: ${formatSupportInboxAge(input.now, group.lastReceivedAt)} (first ${formatSupportInboxAge(
      input.now,
      group.firstReceivedAt
    )} ago, last ${formatSupportInboxAge(
      input.now,
      group.lastReceivedAt
    )} ago)`,
    `Sender: ${sanitizeSupportInboxSender(group.sender)}`,
    `Subject: ${sanitizeSupportInboxSubject(group.subject)}`,
    `Reason: ${sanitizeSupportInboxText(safeSignal, 80)}`,
    "Ops-only; no body content; no customer reply sent; no mark-read.",
    `env: ${sanitizeSupportInboxText(
      input.deployment.environment,
      80
    )} · ${sanitizeSupportInboxText(input.deployment.host, 120)}`,
  ];
  let content = lines.join("\n");
  if (content.length > SUPPORT_INBOX_DIGEST_MAX_CHARS) {
    content = `${content.slice(0, SUPPORT_INBOX_DIGEST_MAX_CHARS - 1)}…`;
  }
  return content;
}

export function supportedSupportInboxPriorities(): readonly SupportInboxPriority[] {
  return SUPPORT_INBOX_PRIORITIES;
}
