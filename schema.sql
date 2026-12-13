-- 9rkeys-gateway schema (SQLite)
-- One DB, three tables. Quota is enforced from usage_daily; the request log is
-- for the dashboard and is pruned by a retention job, never by the hot path.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ── api_keys ────────────────────────────────────────────────────────────────
-- We never store the plaintext key: only its SHA-256 hash plus a display prefix.
-- The plaintext is shown to the admin exactly once, at creation.
CREATE TABLE IF NOT EXISTS api_keys (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  key_prefix    TEXT NOT NULL,              -- "sk-gw-a1b2…" for the UI
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  expires_at    TEXT,                       -- NULL = never expires
  quota_tokens  INTEGER,                    -- NULL = unlimited
  quota_period  TEXT NOT NULL DEFAULT 'lifetime'
                CHECK (quota_period IN ('lifetime','daily','monthly')),
  tps           INTEGER,                    -- tokens/sec, NULL = unlimited
  rpm           INTEGER,                    -- requests/min, NULL = unlimited
  allowed_models TEXT,                      -- JSON array, NULL/empty = all models the
                                            -- master key allows (layer 2 on top of it)
  note          TEXT
);

CREATE INDEX IF NOT EXISTS idx_keys_hash ON api_keys(key_hash);

-- ── usage_daily ─────────────────────────────────────────────────────────────
-- One row per (key, period bucket). period_key is 'lifetime', 'YYYY-MM-DD'
-- (daily) or 'YYYY-MM' (monthly), so a single upsert serves every period type
-- and quota checks stay a single indexed read.
CREATE TABLE IF NOT EXISTS usage_daily (
  key_id            TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  period_key        TEXT NOT NULL,
  requests          INTEGER NOT NULL DEFAULT 0,
  input_tokens      INTEGER NOT NULL DEFAULT 0,
  output_tokens     INTEGER NOT NULL DEFAULT 0,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, period_key)
);

-- ── request_log ─────────────────────────────────────────────────────────────
-- Append-only, for the dashboard's "recent requests" panel.
CREATE TABLE IF NOT EXISTS request_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id        TEXT,
  ts            TEXT NOT NULL,
  model         TEXT,
  stream        INTEGER NOT NULL DEFAULT 0,
  status        INTEGER NOT NULL,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens  INTEGER NOT NULL DEFAULT 0,
  latency_ms    INTEGER,
  error         TEXT
);

CREATE INDEX IF NOT EXISTS idx_log_ts  ON request_log(ts DESC);
CREATE INDEX IF NOT EXISTS idx_log_key ON request_log(key_id, ts DESC);
