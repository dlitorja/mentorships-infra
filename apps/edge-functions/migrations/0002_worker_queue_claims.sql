-- Worker Paid prep: atomic claims for Queues retry/dedupe state.
-- Replaces non-atomic KV get-then-put dedupe with D1 unique-key rows.
-- Applied only after explicit approval against the staging D1 database
-- provisioned by an authorized operator; no live IDs are committed.
--
-- status = 'inflight' rows carry a short lease_expires_at (ms) so crashed or
-- interrupted deliveries can be reclaimed. status = 'completed' rows carry a
-- 24h TTL after which a new claim may reclaim the key. Only bounded token keys
-- are stored (hashes/idempotency keys), never raw payloads, PII, or signatures.

CREATE TABLE IF NOT EXISTS worker_queue_claims (
  claim_key TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('inflight', 'completed')),
  lease_expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_worker_queue_claims_lease
  ON worker_queue_claims (lease_expires_at);
