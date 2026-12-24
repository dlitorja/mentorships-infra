-- Worker Paid prep: privacy-safe capture/log metadata only.
-- No raw payloads, query strings, signatures, tokens, PII, or signed URLs.
-- Apply only with explicit approval after the D1 database exists and the
-- WORKER_CAPTURE_DB binding is added in the approved environment:
--   wrangler d1 migrations apply <database_name> --remote --env <approved-env>
-- (placeholder only; no live database ID/name is committed).

CREATE TABLE IF NOT EXISTS worker_captures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,              -- request | queue_retry | dead_letter | reconciliation
  route TEXT NOT NULL,             -- normalized route pattern only (never /shared/:token value)
  provider TEXT NOT NULL,
  method TEXT NOT NULL,
  event_id TEXT,                   -- allowlisted token or NULL
  body_sha256 TEXT,                -- SHA-256 hex only for webhook bodies <= 64 KiB
  status INTEGER,                  -- HTTP status (0..599) or NULL
  outcome TEXT NOT NULL,           -- ok | client_error | retryable_error | server_error
  retryable INTEGER NOT NULL,      -- 0 | 1
  duration_ms INTEGER,
  attempt INTEGER NOT NULL,        -- 1..100
  occurred_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,     -- retention bound (default 14 days, clamp 1..30)
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_worker_captures_occurred_at
  ON worker_captures (occurred_at);

CREATE INDEX IF NOT EXISTS idx_worker_captures_expires_at
  ON worker_captures (expires_at);

CREATE INDEX IF NOT EXISTS idx_worker_captures_kind
  ON worker_captures (kind);
