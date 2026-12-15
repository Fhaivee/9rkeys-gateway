-- 9rkeys-gateway schema (SQLite, v2 multi-tenant)
-- Legacy keys (api_keys.user_id IS NULL) keep the original per-key quota/TPS/RPM
-- behaviour. Keys owned by a user draw from the account's immutable usage_cycles
-- snapshot and share one allowance across every key under that account.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ── migration ledger ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

-- ── api_keys (legacy table, extended in place) ──────────────────────────────
-- We never store the plaintext key: only its SHA-256 hash plus a display prefix.
CREATE TABLE IF NOT EXISTS api_keys (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  key_prefix    TEXT NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  expires_at    TEXT,
  quota_tokens  INTEGER,
  quota_period  TEXT NOT NULL DEFAULT 'lifetime'
                CHECK (quota_period IN ('lifetime','daily','monthly')),
  tps           INTEGER,
  rpm           INTEGER,
  allowed_models TEXT,
  note          TEXT
);

CREATE TABLE IF NOT EXISTS usage_daily (
  key_id            TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  period_key        TEXT NOT NULL,
  requests          INTEGER NOT NULL DEFAULT 0,
  input_tokens      INTEGER NOT NULL DEFAULT 0,
  output_tokens     INTEGER NOT NULL DEFAULT 0,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, period_key)
);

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

-- ── users ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id                 TEXT PRIMARY KEY,
  google_sub         TEXT UNIQUE,
  username           TEXT,
  password_hash      TEXT,
  email              TEXT NOT NULL COLLATE NOCASE UNIQUE,
  email_verified     INTEGER NOT NULL DEFAULT 0,
  name               TEXT,
  picture            TEXT,
  status             TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','active','suspended','rejected','expired')),
  is_admin           INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  approved_at        TEXT,
  suspended_at       TEXT,
  rejected_at        TEXT,
  anchor_at          TEXT,
  anchor_day         INTEGER CHECK (anchor_day BETWEEN 1 AND 31),
  cycle_timezone     TEXT NOT NULL DEFAULT 'Asia/Jakarta',
  current_plan_id    TEXT,
  next_plan_id       TEXT,
  current_cycle_index INTEGER NOT NULL DEFAULT -1,
  last_cycle_id      TEXT
);

-- ── plans + immutable plan versions ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS plans (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL UNIQUE,
  active          INTEGER NOT NULL DEFAULT 1,
  current_version INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_versions (
  plan_id                 TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  version                 INTEGER NOT NULL,
  monthly_token_allowance INTEGER NOT NULL CHECK (monthly_token_allowance >= 0),
  allowed_models          TEXT,
  rpm                     INTEGER CHECK (rpm IS NULL OR rpm > 0),
  created_at              TEXT NOT NULL,
  PRIMARY KEY (plan_id, version)
);

-- ── usage_cycles — immutable plan snapshot + mutable counters per cycle ──────
CREATE TABLE IF NOT EXISTS usage_cycles (
  id                     TEXT PRIMARY KEY,
  user_id                TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cycle_index            INTEGER NOT NULL,
  period_start           TEXT NOT NULL,
  period_end             TEXT NOT NULL,
  plan_id                TEXT NOT NULL REFERENCES plans(id),
  plan_version           INTEGER NOT NULL,
  monthly_token_allowance INTEGER NOT NULL,
  allowed_models         TEXT,
  rpm                    INTEGER,
  input_tokens           INTEGER NOT NULL DEFAULT 0,
  output_tokens          INTEGER NOT NULL DEFAULT 0,
  total_tokens           INTEGER NOT NULL DEFAULT 0,
  requests               INTEGER NOT NULL DEFAULT 0,
  estimated_tokens       INTEGER NOT NULL DEFAULT 0,
  created_at             TEXT NOT NULL,
  UNIQUE (user_id, cycle_index),
  CHECK (period_end > period_start)
);

CREATE INDEX IF NOT EXISTS idx_cycles_user ON usage_cycles(user_id, cycle_index DESC);

-- ── opaque customer sessions (only SHA-256 hashes are stored) ───────────────
CREATE TABLE IF NOT EXISTS sessions (
  token_hash   TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, expires_at DESC);

-- ── one-time OAuth transactions (state + nonce + PKCE, server-side) ─────────
CREATE TABLE IF NOT EXISTS oauth_transactions (
  state_hash     TEXT PRIMARY KEY,
  tx_hash        TEXT NOT NULL UNIQUE,
  nonce          TEXT NOT NULL,
  pkce_verifier  TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  link_user_id   TEXT REFERENCES users(id) ON DELETE CASCADE,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL
);

-- ── model aliases (client alias -> upstream 9router model ID) ───────────────
CREATE TABLE IF NOT EXISTS model_aliases (
  alias      TEXT PRIMARY KEY,
  target     TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ── indexes that reference the v2 columns ───────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_keys_hash ON api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status, created_at DESC);

-- ── plan change history (audit trail per account) ───────────────────────────
CREATE TABLE IF NOT EXISTS plan_history (
  id                      TEXT PRIMARY KEY,
  user_id                 TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cycle_index             INTEGER,
  plan_id                 TEXT NOT NULL REFERENCES plans(id),
  plan_name               TEXT NOT NULL,
  plan_version            INTEGER NOT NULL,
  monthly_token_allowance INTEGER NOT NULL,
  rpm                     INTEGER,
  reason                  TEXT NOT NULL,
  created_at              TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plan_history_user ON plan_history(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_log_ts  ON request_log(ts DESC);
CREATE INDEX IF NOT EXISTS idx_log_key ON request_log(key_id, ts DESC);
