/**
 * Low-severity batch/digest helpers.
 *
 * Low-severity PostHog/Axiom signals are never sent per occurrence. They are
 * grouped by a stable key and rendered as a compact digest (the repo's Tier 2
 * digest consumes warning rows from `opsAlerts`; this module is the pure
 * grouping/rendering seam for the staging alert policy).
 */

export type DigestEntry = {
  groupKey: string;
  event: string;
  count: number;
  firstSeenAt: number;
  lastSeenAt: number;
  severity: "info" | "warning";
};

export type DigestItemInput = {
  groupKey: string;
  event: string;
  occurredAt: number;
  severity?: "info" | "warning";
};

const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,160}$/;
const MAX_DIGEST_GROUPS = 50;
const MAX_DIGEST_CHARS = 1900;

function isSafeToken(value: unknown): value is string {
  return typeof value === "string" && SAFE_TOKEN.test(value.trim());
}

function clampTimestamp(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

/** Immutable batch accumulation: same groupKey increments count. */
export function addDigestItem(
  entries: readonly DigestEntry[],
  item: DigestItemInput,
  now: number
): DigestEntry[] {
  if (!isSafeToken(item.groupKey) || !isSafeToken(item.event)) {
    return [...entries];
  }
  const occurredAt = clampTimestamp(item.occurredAt, now);
  const severity = item.severity === "info" ? "info" : "warning";
  const existingIndex = entries.findIndex(
    (entry) => entry.groupKey === item.groupKey && entry.event === item.event
  );
  if (existingIndex >= 0) {
    const existing = entries[existingIndex];
    const next = [...entries];
    next[existingIndex] = {
      ...existing,
      count: existing.count + 1,
      firstSeenAt: Math.min(existing.firstSeenAt, occurredAt),
      lastSeenAt: Math.max(existing.lastSeenAt, occurredAt),
    };
    return next;
  }
  const nextEntry: DigestEntry = {
    groupKey: item.groupKey.trim(),
    event: item.event.trim(),
    count: 1,
    firstSeenAt: occurredAt,
    lastSeenAt: occurredAt,
    severity,
  };
  const next = [...entries, nextEntry];
  if (next.length > MAX_DIGEST_GROUPS) {
    next.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    return next.slice(0, MAX_DIGEST_GROUPS);
  }
  return next;
}

export function buildDigestMessage(
  entries: readonly DigestEntry[],
  meta: { day: string; environment: string; host: string }
): string {
  if (entries.length === 0) return "";
  const sorted = [...entries].sort(
    (a, b) => b.count - a.count || a.event.localeCompare(b.event)
  );
  const header = [
    `LOW-SEVERITY DIGEST · ${meta.day} · ${meta.environment} · ${meta.host}`,
    `Batched items: ${entries.reduce((sum, entry) => sum + entry.count, 0)} across ${entries.length} group(s)`,
  ];
  const lines = sorted.map(
    (entry) =>
      `- ${entry.event}: ${entry.count}× · ${new Date(entry.firstSeenAt).toISOString()} → ${new Date(entry.lastSeenAt).toISOString()}`
  );
  let content = [...header, ...lines].join("\n");
  if (content.length > MAX_DIGEST_CHARS) {
    content = `${content.slice(0, MAX_DIGEST_CHARS - 1)}…`;
  }
  return content;
}

export type DigestBatch = {
  entries: DigestEntry[];
  queued: boolean;
  message: string | null;
};

/**
 * In-memory staging batcher. It never sends; a caller/operator flushes once
 * per digest window and passes the batch to the existing digest transport.
 */
export class DigestBatcher {
  private entries: DigestEntry[] = [];
  private readonly maxChars: number;

  constructor(maxChars = MAX_DIGEST_CHARS) {
    this.maxChars = Math.max(200, maxChars);
  }

  add(item: DigestItemInput, now: number): DigestBatch {
    this.entries = addDigestItem(this.entries, item, now);
    const message = buildDigestMessage(this.entries, {
      day: new Date(now).toISOString().slice(0, 10),
      environment: "staging",
      host: "dry-run",
    });
    return {
      entries: [...this.entries],
      queued: true,
      message: message.slice(0, this.maxChars),
    };
  }

  flush(): DigestEntry[] {
    const flushed = [...this.entries];
    this.entries = [];
    return flushed;
  }

  size(): number {
    return this.entries.length;
  }
}
