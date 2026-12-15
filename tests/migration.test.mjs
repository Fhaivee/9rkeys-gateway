import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = new URL("..", import.meta.url).pathname;

const LEGACY_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, expires_at TEXT,
  quota_tokens INTEGER, quota_period TEXT NOT NULL DEFAULT 'lifetime'
    CHECK (quota_period IN ('lifetime','daily','monthly')),
  tps INTEGER, rpm INTEGER, allowed_models TEXT, note TEXT
);
CREATE TABLE usage_daily (
  key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE, period_key TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, period_key)
);
CREATE TABLE request_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key_id TEXT, ts TEXT NOT NULL, model TEXT,
  stream INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER, error TEXT
);
`;

test("populated legacy DB migrates transactionally, preserves data, and backs up", () => {
  const dir = mkdtempSync(join(tmpdir(), "9rkeys-migrate-"));
  const dbPath = join(dir, "gateway.db");
  const old = new DatabaseSync(dbPath);
  old.exec(LEGACY_SCHEMA);
  old.prepare(`INSERT INTO api_keys
    (id,name,key_hash,key_prefix,active,created_at,quota_tokens,quota_period,tps,rpm,allowed_models,note)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    "legacy-1", "existing key", "abc123hash", "sk-gw-old…", 1, "2026-01-01T00:00:00.000Z",
    5000, "lifetime", 10, 20, JSON.stringify(["model-a"]), "keep me");
  old.prepare(`INSERT INTO usage_daily VALUES (?,?,?,?,?,?)`).run("legacy-1", "lifetime", 7, 100, 50, 150);
  old.prepare(`INSERT INTO request_log (key_id,ts,model,stream,status,input_tokens,output_tokens,total_tokens)
               VALUES (?,?,?,?,?,?,?,?)`).run("legacy-1", "2026-01-02T00:00:00.000Z", "model-a", 0, 200, 100, 50, 150);
  old.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  old.close();

  const script = `
    import { db, listKeys, usageFor, recentLogs } from "./src/db.mjs";
    const cols = (t) => db.prepare("PRAGMA table_info("+t+")").all().map(c=>c.name);
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    console.log(JSON.stringify({
      keys: listKeys(), usage: usageFor("legacy-1","lifetime"), logs: recentLogs(5),
      apiCols: cols("api_keys"), logCols: cols("request_log"), fk,
      versions: db.prepare("SELECT version FROM schema_migrations ORDER BY version").all()
    }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8",
  });
  const result = JSON.parse(out.trim().split("\n").at(-1));

  assert.equal(result.keys.length, 1);
  assert.equal(result.keys[0].id, "legacy-1");
  assert.equal(result.keys[0].name, "existing key");
  assert.equal(result.keys[0].quota_tokens, 5000);
  assert.equal(result.keys[0].user_id, null);
  assert.equal(result.usage.total_tokens, 150);
  assert.equal(result.logs[0].total_tokens, 150);
  assert.ok(result.apiCols.includes("user_id"));
  assert.ok(result.logCols.includes("user_id"));
  assert.ok(result.logCols.includes("cycle_id"));
  assert.ok(result.logCols.includes("estimated"));
  assert.deepEqual(result.fk, []);
  assert.deepEqual(result.versions, [{ version: 2 }]);

  const backups = readdirSync(dir).filter((f) => f.includes(".pre-v2-") && f.endsWith(".bak"));
  assert.equal(backups.length, 1, "exactly one pre-migration backup");
  assert.ok(statSync(join(dir, backups[0])).size > 0);

  // Reopen/re-import is idempotent and does not create another backup.
  const again = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8",
  });
  assert.ok(again.includes('"legacy-1"'));
  const backups2 = readdirSync(dir).filter((f) => f.includes(".pre-v2-") && f.endsWith(".bak"));
  assert.equal(backups2.length, 1);
});

test("fresh DB has every v2 table and is idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "9rkeys-fresh-"));
  const dbPath = join(dir, "gateway.db");
  const script = `
    import { db } from "./src/db.mjs";
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r=>r.name);
    console.log(JSON.stringify({ names, fk: db.prepare("PRAGMA foreign_key_check").all() }));
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8",
  });
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8",
  });
  const result = JSON.parse(out.trim().split("\n").at(-1));
  for (const t of ["api_keys", "users", "plans", "plan_versions", "usage_cycles", "sessions",
    "oauth_transactions", "usage_daily", "request_log", "schema_migrations"]) {
    assert.ok(result.names.includes(t), `missing table ${t}`);
  }
  assert.deepEqual(result.fk, []);
});

test("existing v2 DB without username/password_hash migrates cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "9rkeys-v2-up-"));
  const dbPath = join(dir, "gateway.db");
  const v2 = new DatabaseSync(dbPath);
  v2.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES (2, '2026-12-01T00:00:00.000Z');
    CREATE TABLE api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, expires_at TEXT, quota_tokens INTEGER, quota_period TEXT NOT NULL DEFAULT 'lifetime', tps INTEGER, rpm INTEGER, allowed_models TEXT, note TEXT, user_id TEXT);
    CREATE TABLE usage_daily (key_id TEXT NOT NULL, period_key TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (key_id, period_key));
    CREATE TABLE request_log (id INTEGER PRIMARY KEY AUTOINCREMENT, key_id TEXT, ts TEXT NOT NULL, model TEXT, stream INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER, error TEXT, user_id TEXT, cycle_id TEXT, estimated INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE users (id TEXT PRIMARY KEY, google_sub TEXT UNIQUE, email TEXT NOT NULL COLLATE NOCASE UNIQUE, email_verified INTEGER NOT NULL DEFAULT 0, name TEXT, picture TEXT, status TEXT NOT NULL DEFAULT 'pending', is_admin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, approved_at TEXT, suspended_at TEXT, rejected_at TEXT, anchor_at TEXT, anchor_day INTEGER, cycle_timezone TEXT NOT NULL DEFAULT 'Asia/Jakarta', current_plan_id TEXT, next_plan_id TEXT, current_cycle_index INTEGER NOT NULL DEFAULT -1, last_cycle_id TEXT);
    CREATE TABLE oauth_transactions (state_hash TEXT PRIMARY KEY, tx_hash TEXT NOT NULL UNIQUE, nonce TEXT NOT NULL, pkce_verifier TEXT NOT NULL, redirect_uri TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
  `);
  v2.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  v2.close();

  const script = `
    import { db } from "./src/db.mjs";
    const cols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
    const oauthCols = db.prepare("PRAGMA table_info(oauth_transactions)").all().map(c => c.name);
    console.log(JSON.stringify({ cols, oauthCols }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT, env: { ...process.env, DB_PATH: dbPath }, encoding: "utf8",
  });
  const result = JSON.parse(out.trim().split("\n").at(-1));
  assert.ok(result.cols.includes("username"));
  assert.ok(result.cols.includes("password_hash"));
  assert.ok(result.oauthCols.includes("link_user_id"));
});
