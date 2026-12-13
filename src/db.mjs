// db.mjs — SQLite access via node:sqlite (built in, no npm deps)
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const db = new DatabaseSync(process.env.DB_PATH || join(HERE, "..", "data", "gateway.db"));

db.exec(readFileSync(join(HERE, "..", "schema.sql"), "utf8"));

// ── migrations ──────────────────────────────────────────────────────────────
// schema.sql uses CREATE TABLE IF NOT EXISTS, so an existing DB never gains new
// columns from it. Add them here, idempotently, before anything reads them.
const columns = () => db.prepare("PRAGMA table_info(api_keys)").all().map((c) => c.name);
const migrate = (name, ddl) => {
  if (!columns().includes(name)) {
    db.exec(`ALTER TABLE api_keys ADD COLUMN ${ddl}`);
    console.log(`[db] migrated: added api_keys.${name}`);
  }
};
migrate("allowed_models", "allowed_models TEXT");
console.log("[db] schema ready");

const q = (sql) => db.prepare(sql);

// ── keys ────────────────────────────────────────────────────────────────────
export const getKeyByHash = (hash) => q("SELECT * FROM api_keys WHERE key_hash = ?").get(hash);
export const listKeys = () => q("SELECT * FROM api_keys ORDER BY created_at DESC").all();
export const getKeyById = (id) => q("SELECT * FROM api_keys WHERE id = ?").get(id);
export const insertKey = (k) => q(`
  INSERT INTO api_keys (id,name,key_hash,key_prefix,active,created_at,expires_at,quota_tokens,quota_period,tps,rpm,allowed_models,note)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  k.id, k.name, k.key_hash, k.key_prefix, k.active ? 1 : 0, k.created_at,
  k.expires_at ?? null, k.quota_tokens ?? null, k.quota_period, k.tps ?? null, k.rpm ?? null,
  k.allowed_models ?? null, k.note ?? null);
export const updateKey = (id, f) => q(`
  UPDATE api_keys SET name=?, active=?, expires_at=?, quota_tokens=?, quota_period=?, tps=?, rpm=?, allowed_models=?, note=?
  WHERE id=?`).run(f.name, f.active ? 1 : 0, f.expires_at ?? null, f.quota_tokens ?? null,
  f.quota_period, f.tps ?? null, f.rpm ?? null, f.allowed_models ?? null, f.note ?? null, id);
export const deleteKey = (id) => q("DELETE FROM api_keys WHERE id = ?").run(id);

// ── usage ───────────────────────────────────────────────────────────────────
export const periodKey = (period, now = new Date()) => {
  if (period === "daily") return now.toISOString().slice(0, 10);
  if (period === "monthly") return now.toISOString().slice(0, 7);
  return "lifetime";
};

export const usageFor = (keyId, pk) =>
  q("SELECT * FROM usage_daily WHERE key_id=? AND period_key=?").get(keyId, pk) ||
  { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0 };

export const addUsage = (keyId, pk, u) => q(`
  INSERT INTO usage_daily (key_id,period_key,requests,input_tokens,output_tokens,total_tokens)
  VALUES (?,?,?,?,?,?)
  ON CONFLICT(key_id,period_key) DO UPDATE SET
    requests      = requests + excluded.requests,
    input_tokens  = input_tokens + excluded.input_tokens,
    output_tokens = output_tokens + excluded.output_tokens,
    total_tokens  = total_tokens + excluded.total_tokens`
).run(keyId, pk, u.requests, u.input_tokens, u.output_tokens, u.total_tokens);

export const logRequest = (r) => q(`
  INSERT INTO request_log (key_id,ts,model,stream,status,input_tokens,output_tokens,total_tokens,latency_ms,error)
  VALUES (?,?,?,?,?,?,?,?,?,?)`).run(r.key_id ?? null, r.ts, r.model ?? null, r.stream ? 1 : 0,
  r.status, r.input_tokens ?? 0, r.output_tokens ?? 0, r.total_tokens ?? 0, r.latency_ms ?? null, r.error ?? null);

export const recentLogs = (limit = 50) =>
  q(`SELECT l.*, k.name AS key_name FROM request_log l
     LEFT JOIN api_keys k ON k.id = l.key_id ORDER BY l.id DESC LIMIT ?`).all(limit);

export const dailySeries = (days = 14) => {
  const rows = q(`
    SELECT substr(ts,1,10) AS day, sum(total_tokens) AS tokens, count(*) AS requests,
           sum(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
    FROM request_log
    WHERE ts >= datetime('now', ?)
    GROUP BY day ORDER BY day`).all(`-${days} days`);
  // backfill empty days so the chart always has `days` buckets
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
    out.push(byDay.get(d) || { day: d, tokens: 0, requests: 0, errors: 0 });
  }
  return out;
};

// allowed_models is stored as a JSON array string (or NULL). Callers get a Set or null.
export const allowedSet = (key) => {
  if (!key?.allowed_models) return null;
  try {
    const arr = JSON.parse(key.allowed_models);
    return Array.isArray(arr) && arr.length ? new Set(arr) : null;
  } catch { return null; }
};

// ── retention ───────────────────────────────────────────────────────────────
// request_log is append-only and would grow forever. Keep 90 days.
export const pruneLog = (days = 90) => {
  const r = q(`DELETE FROM request_log WHERE ts < datetime('now', ?)`).run(`-${days} days`);
  return r.changes || 0;
};
