// db.mjs — SQLite access via node:sqlite (built in, no npm deps).
//
// v2 adds users, plans, immutable plan versions, usage_cycles, opaque sessions
// and OAuth transactions. Legacy keys (api_keys.user_id IS NULL) keep their
// original per-key accounting. The migration is idempotent and transactional;
// a populated legacy database is backed up with VACUUM INTO before it changes.

import { DatabaseSync } from "node:sqlite";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, randomBytes, createHash } from "node:crypto";

import { cycleIndexAt, cycleRange, localParts, zoneOffsetSeconds } from "./cycle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || join(HERE, "..", "data", "gateway.db");
const DB_EXISTED = DB_PATH !== ":memory:" && existsSync(DB_PATH);

export const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA busy_timeout = 5000");
db.exec("PRAGMA foreign_keys = ON");

const tableExists = (name) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const hadLegacyKeys = tableExists("api_keys");
const hadMigrationLedger = tableExists("schema_migrations");

if (DB_EXISTED && hadLegacyKeys && !hadMigrationLedger && process.env.SKIP_DB_BACKUP !== "1") {
  // Consistent snapshot, WAL included. Never mutate a populated legacy DB
  // without a rollback point.
  const backup = `${DB_PATH}.pre-v2-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
  try {
    db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
    console.log(`[db] pre-migration backup: ${backup}`);
  } catch (err) {
    console.error(`[db] could not create migration backup: ${err.message}`);
    throw err;
  }
}

db.exec(readFileSync(join(HERE, "..", "schema.sql"), "utf8"));

// ── migrations ──────────────────────────────────────────────────────────────
const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
const addColumn = (table, name, ddl) => {
  if (!columns(table).includes(name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    console.log(`[db] migrated: added ${table}.${name}`);
  }
};

function migrate() {
  db.exec("BEGIN IMMEDIATE");
  try {
    // The two legacy tables are extended in place; every other v2 table is new
    // and already created by schema.sql (CREATE TABLE IF NOT EXISTS).
    addColumn("api_keys", "allowed_models", "allowed_models TEXT");
    addColumn("api_keys", "user_id", "user_id TEXT REFERENCES users(id) ON DELETE CASCADE");
    addColumn("request_log", "user_id", "user_id TEXT");
    addColumn("request_log", "cycle_id", "cycle_id TEXT");
    addColumn("request_log", "estimated", "estimated INTEGER NOT NULL DEFAULT 0");
    addColumn("users", "username", "username TEXT");
    addColumn("users", "password_hash", "password_hash TEXT");
    addColumn("oauth_transactions", "link_user_id", "link_user_id TEXT REFERENCES users(id) ON DELETE CASCADE");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username COLLATE NOCASE) WHERE username IS NOT NULL");
    db.exec("CREATE INDEX IF NOT EXISTS idx_keys_user ON api_keys(user_id, created_at DESC)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_log_user ON request_log(user_id, ts DESC)");
    db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?,?)")
      .run(2, new Date().toISOString());
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* */ }
    throw err;
  }
}
migrate();
console.log("[db] schema ready (v2)");

const q = (sql) => db.prepare(sql);

export const transaction = (fn) => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* */ }
    throw err;
  }
};

const parseModelsJson = (raw) => {
  if (!raw) return null;
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) && arr.length ? arr : null;
  } catch { return null; }
};

// ── keys ────────────────────────────────────────────────────────────────────
export const getKeyByHash = (hash) => q("SELECT * FROM api_keys WHERE key_hash = ?").get(hash);
export const listKeys = () => q("SELECT * FROM api_keys ORDER BY created_at DESC").all();
export const getKeyById = (id) => q("SELECT * FROM api_keys WHERE id = ?").get(id);
export const listUserKeys = (userId) =>
  q("SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC").all(userId);
export const insertKey = (k) => q(`
  INSERT INTO api_keys (id,name,key_hash,key_prefix,active,created_at,expires_at,quota_tokens,quota_period,tps,rpm,allowed_models,note,user_id)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  k.id, k.name, k.key_hash, k.key_prefix, k.active ? 1 : 0, k.created_at,
  k.expires_at ?? null, k.quota_tokens ?? null, k.quota_period, k.tps ?? null, k.rpm ?? null,
  k.allowed_models ?? null, k.note ?? null, k.user_id ?? null);
export const updateKey = (id, f) => q(`
  UPDATE api_keys SET name=?, active=?, expires_at=?, quota_tokens=?, quota_period=?, tps=?, rpm=?, allowed_models=?, note=?
  WHERE id=?`).run(f.name, f.active ? 1 : 0, f.expires_at ?? null, f.quota_tokens ?? null,
  f.quota_period, f.tps ?? null, f.rpm ?? null, f.allowed_models ?? null, f.note ?? null, id);
export const revokeUserKey = (id, userId) =>
  q("UPDATE api_keys SET active=0 WHERE id=? AND user_id=?").run(id, userId);

export function rotateUserKey(oldKeyId, userId, { id, key_hash, key_prefix, created_at }) {
  return transaction(() => {
    const oldKey = q("SELECT * FROM api_keys WHERE id=? AND user_id=? AND active=1").get(oldKeyId, userId);
    if (!oldKey) return null;
    const out = q("UPDATE api_keys SET active=0 WHERE id=? AND user_id=? AND active=1").run(oldKeyId, userId);
    if (!out.changes) return null;
    let nextQuota = oldKey.quota_tokens ?? null;
    if (nextQuota != null) {
      const u = usageFor(oldKey.id, periodKey(oldKey.quota_period || "lifetime"));
      nextQuota = Math.max(1, nextQuota - (u.total_tokens || 0));
    }
    const nk = {
      id, name: oldKey.name,
      key_hash, key_prefix, active: true, created_at,
      expires_at: oldKey.expires_at ?? null,
      quota_tokens: nextQuota,
      quota_period: oldKey.quota_period || "lifetime",
      tps: oldKey.tps ?? null, rpm: oldKey.rpm ?? null,
      note: oldKey.note ?? null, allowed_models: oldKey.allowed_models ?? null,
      user_id: userId,
    };
    insertKey(nk);
    return nk;
  });
}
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
  INSERT INTO request_log (key_id,user_id,cycle_id,ts,model,stream,status,input_tokens,output_tokens,total_tokens,estimated,latency_ms,error)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  r.key_id ?? null, r.user_id ?? null, r.cycle_id ?? null, r.ts, r.model ?? null,
  r.stream ? 1 : 0, r.status, r.input_tokens ?? 0, r.output_tokens ?? 0,
  r.total_tokens ?? 0, r.estimated ? 1 : 0, r.latency_ms ?? null, r.error ?? null);

export const recentLogs = (limit = 50, userId = null) => userId
  ? q(`SELECT l.*, k.name AS key_name, u.email AS user_email FROM request_log l
       LEFT JOIN api_keys k ON k.id = l.key_id LEFT JOIN users u ON u.id = l.user_id
       WHERE l.user_id = ? ORDER BY l.id DESC LIMIT ?`).all(userId, limit)
  : q(`SELECT l.*, k.name AS key_name, u.email AS user_email FROM request_log l
       LEFT JOIN api_keys k ON k.id = l.key_id LEFT JOIN users u ON u.id = l.user_id
       ORDER BY l.id DESC LIMIT ?`).all(limit);

export const dailySeries = (days = 14, userId = null) => {
  const since = `-${days} days`;
  const rows = userId
    ? q(`
      SELECT substr(ts,1,10) AS day, sum(total_tokens) AS tokens, count(*) AS requests,
             sum(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
      FROM request_log
      WHERE user_id = ? AND ts >= strftime('%Y-%m-%dT%H:%M:%fZ','now', ?)
      GROUP BY day ORDER BY day`).all(userId, since)
    : q(`
      SELECT substr(ts,1,10) AS day, sum(total_tokens) AS tokens, count(*) AS requests,
             sum(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
      FROM request_log
      WHERE ts >= strftime('%Y-%m-%dT%H:%M:%fZ','now', ?)
      GROUP BY day ORDER BY day`).all(since);
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
    out.push(byDay.get(d) || { day: d, tokens: 0, requests: 0, errors: 0 });
  }
  return out;
};

export const modelBreakdown = (userId, limit = 20) => q(`
  SELECT COALESCE(NULLIF(model, ''), 'unknown') AS model,
         count(*) AS requests,
         sum(total_tokens) AS tokens,
         sum(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
  FROM request_log
  WHERE user_id = ?
  GROUP BY COALESCE(NULLIF(model, ''), 'unknown')
  ORDER BY tokens DESC
  LIMIT ?`).all(userId, limit);

// allowed_models is stored as a JSON array string (or NULL). Absent means
// unrestricted; malformed or empty means deny-all (fail closed).
export const allowedSet = (row) => {
  const raw = row?.allowed_models;
  if (raw == null || raw === "") return null;
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((x) => typeof x === "string" && x));
  } catch { return new Set(); }
};
export const modelsArray = (row) => parseModelsJson(row?.allowed_models);

// ── users ───────────────────────────────────────────────────────────────────
export const getUserById = (id) => q("SELECT * FROM users WHERE id = ?").get(id);
export const getUserBySub = (sub) => q("SELECT * FROM users WHERE google_sub = ?").get(sub);
export const getUserByEmail = (email) => q("SELECT * FROM users WHERE email = ?").get(email);
export const getUserByUsername = (username) => q("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
export const listUsers = (status = null) => status
  ? q("SELECT * FROM users WHERE status = ? ORDER BY created_at DESC").all(status)
  : q("SELECT * FROM users ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC").all();

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;

export function normalizeUsername(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  if (!USERNAME_RE.test(clean)) {
    throw Object.assign(
      new Error("Username harus 3-32 karakter (huruf kecil, angka, titik, _ atau -)."),
      { status: 400 },
    );
  }
  return clean;
}

export function createPasswordUser({ username, passwordHash, name = null, now = new Date().toISOString() }) {
  const clean = normalizeUsername(username);
  if (!passwordHash || typeof passwordHash !== "string") {
    throw Object.assign(new Error("Password hash required."), { status: 400 });
  }
  const cleanName = name ? String(name).trim().slice(0, 80) : null;
  return transaction(() => {
    if (getUserByUsername(clean) || getUserByEmail(clean)) {
      throw Object.assign(new Error("Username ini udah dipake."), { status: 409 });
    }
    const id = randomUUID();
    q(`INSERT INTO users
        (id,google_sub,username,password_hash,email,email_verified,name,picture,status,is_admin,created_at,updated_at,cycle_timezone)
        VALUES (?,NULL,?,?,?,0,?,NULL,'pending',0,?,?,?)`)
      .run(id, clean, passwordHash, clean, cleanName || clean, now, now,
        process.env.CYCLE_TIMEZONE || "Asia/Jakarta");
    return getUserById(id);
  });
}

export function setUserPasswordCredentials(userId, { username = null, passwordHash = null, now = new Date().toISOString() }) {
  return transaction(() => {
    const u = getUserById(userId);
    if (!u) throw Object.assign(new Error("Akun gak ketemu."), { status: 404 });
    let nextUsername = u.username;
    let nextEmail = u.email;
    if (username !== null && username !== undefined && String(username).trim() !== "") {
      const clean = normalizeUsername(username);
      const byUser = getUserByUsername(clean);
      const byEmail = getUserByEmail(clean);
      if ((byUser && byUser.id !== userId) || (byEmail && byEmail.id !== userId)) {
        throw Object.assign(new Error("Username ini udah dipake."), { status: 409 });
      }
      nextUsername = clean;
      if (!u.google_sub) nextEmail = clean;
    }
    if (!nextUsername) {
      throw Object.assign(new Error("Username wajib diisi."), { status: 400 });
    }
    const nextHash = passwordHash || u.password_hash;
    if (!nextHash) {
      throw Object.assign(new Error("Password wajib diisi."), { status: 400 });
    }
    q("UPDATE users SET username=?, email=?, password_hash=?, updated_at=? WHERE id=?")
      .run(nextUsername, nextEmail, nextHash, now, userId);
    return getUserById(userId);
  });
}

export function linkGoogleToUser(userId, { sub, email, emailVerified, name, picture, now = new Date().toISOString() }) {
  return transaction(() => {
    const u = getUserById(userId);
    if (!u) throw Object.assign(new Error("Akun gak ketemu."), { status: 404 });
    if (u.google_sub && u.google_sub !== sub) {
      throw Object.assign(new Error("Akun ini udah nyambung ke Google lain."), { status: 409, code: "GOOGLE_LINK_CONFLICT" });
    }
    const bySub = getUserBySub(sub);
    if (bySub && bySub.id !== userId) {
      throw Object.assign(new Error("Akun Google ini udah nyambung ke akun lain."), { status: 409, code: "GOOGLE_LINK_CONFLICT" });
    }
    const byEmail = getUserByEmail(email);
    if (byEmail && byEmail.id !== userId) {
      throw Object.assign(new Error("Email Google ini udah nyambung ke akun lain."), { status: 409, code: "EMAIL_CONFLICT" });
    }
    const nextName = (!u.name || u.name === u.username) ? (name ?? u.name) : u.name;
    q("UPDATE users SET google_sub=?, email=?, email_verified=?, name=?, picture=?, updated_at=? WHERE id=?")
      .run(sub, email, emailVerified ? 1 : 0, nextName ?? null, picture ?? u.picture ?? null, now, userId);
    return getUserById(userId);
  });
}

export function upsertGoogleUser({ sub, email, emailVerified, name, picture, now = new Date().toISOString() }) {
  const existing = getUserBySub(sub);
  if (existing) {
    q(`UPDATE users SET email=?, email_verified=?, name=?, picture=?, updated_at=? WHERE id=?`)
      .run(email, emailVerified ? 1 : 0, name ?? null, picture ?? null, now, existing.id);
    return getUserById(existing.id);
  }
  const emailRow = getUserByEmail(email);
  if (emailRow) {
    // Never silently attach a different Google subject to an existing account.
    throw Object.assign(new Error("email already belongs to another sign-in"), { code: "EMAIL_CONFLICT" });
  }
  const id = randomUUID();
  q(`INSERT INTO users
      (id,google_sub,email,email_verified,name,picture,status,is_admin,created_at,updated_at,cycle_timezone)
      VALUES (?,?,?,?,?,?,'pending',0,?,?,?)`)
    .run(id, sub, email, emailVerified ? 1 : 0, name ?? null, picture ?? null, now, now,
      process.env.CYCLE_TIMEZONE || "Asia/Jakarta");
  return getUserById(id);
}

export const setUserStatus = (id, status, now = new Date().toISOString()) => {
  const field = status === "suspended" ? "suspended_at" : status === "rejected" ? "rejected_at" : null;
  if (field) {
    q(`UPDATE users SET status=?, ${field}=?, updated_at=? WHERE id=?`).run(status, now, now, id);
  } else {
    q("UPDATE users SET status=?, updated_at=? WHERE id=?").run(status, now, id);
  }
  return getUserById(id);
};

// ── plans ───────────────────────────────────────────────────────────────────
export const getPlan = (id) => q("SELECT * FROM plans WHERE id = ?").get(id);
export const getPlanByName = (name) => q("SELECT * FROM plans WHERE name = ?").get(name);
export const getPlanVersion = (planId, version) =>
  q("SELECT * FROM plan_versions WHERE plan_id=? AND version=?").get(planId, version);
export const getCurrentPlanVersion = (planId) => {
  const p = getPlan(planId);
  return p ? getPlanVersion(planId, p.current_version) : null;
};
export const listPlans = () => q(`
  SELECT p.*, v.monthly_token_allowance, v.allowed_models, v.rpm, v.created_at AS version_created_at
  FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version
  ORDER BY p.created_at DESC`).all();

export function createPlan({ name, allowance, allowedModels, rpm, now = new Date().toISOString() }) {
  if (!name || !String(name).trim()) throw Object.assign(new Error("plan name required"), { status: 400 });
  if (!Number.isInteger(allowance) || allowance < 0) throw Object.assign(new Error("monthly_token_allowance must be a non-negative integer"), { status: 400 });
  if (rpm != null && (!Number.isInteger(rpm) || rpm <= 0)) throw Object.assign(new Error("rpm must be a positive integer or null"), { status: 400 });
  if (getPlanByName(String(name).trim())) throw Object.assign(new Error("plan name already exists"), { status: 409 });
  const id = randomUUID();
  return transaction(() => {
    q("INSERT INTO plans(id,name,active,current_version,created_at,updated_at) VALUES (?,?,1,1,?,?)")
      .run(id, String(name).trim(), now, now);
    q("INSERT INTO plan_versions(plan_id,version,monthly_token_allowance,allowed_models,rpm,created_at) VALUES (?,1,?,?,?,?)")
      .run(id, allowance, allowedModels ? JSON.stringify(allowedModels) : null, rpm ?? null, now);
    return listPlans().find((p) => p.id === id);
  });
}

export function updatePlan(id, fields, now = new Date().toISOString()) {
  const plan = getPlan(id);
  if (!plan) throw Object.assign(new Error("plan not found"), { status: 404 });
  if (fields.name != null) {
    const clean = String(fields.name).trim();
    if (!clean) throw Object.assign(new Error("plan name required"), { status: 400 });
    const other = getPlanByName(clean);
    if (other && other.id !== id) throw Object.assign(new Error("plan name already exists"), { status: 409 });
  }
  return transaction(() => {
    if (fields.name != null || fields.active != null) {
      q("UPDATE plans SET name=COALESCE(?,name), active=COALESCE(?,active), updated_at=? WHERE id=?")
        .run(fields.name != null ? String(fields.name).trim() : null,
          fields.active == null ? null : (fields.active ? 1 : 0), now, id);
    }
    const termChange = fields.allowance !== undefined || fields.allowedModels !== undefined || fields.rpm !== undefined;
    if (termChange) {
      const current = getCurrentPlanVersion(id);
      const allowance = fields.allowance === undefined ? current.monthly_token_allowance : fields.allowance;
      if (!Number.isInteger(allowance) || allowance < 0) throw Object.assign(new Error("monthly_token_allowance must be a non-negative integer"), { status: 400 });
      const rpm = fields.rpm === undefined ? current.rpm : fields.rpm;
      if (rpm != null && (!Number.isInteger(rpm) || rpm <= 0)) throw Object.assign(new Error("rpm must be a positive integer or null"), { status: 400 });
      const models = fields.allowedModels === undefined
        ? current.allowed_models
        : (fields.allowedModels && fields.allowedModels.length ? JSON.stringify(fields.allowedModels) : null);
      const version = plan.current_version + 1;
      q("INSERT INTO plan_versions(plan_id,version,monthly_token_allowance,allowed_models,rpm,created_at) VALUES (?,?,?,?,?,?)")
        .run(id, version, allowance, models ?? null, rpm ?? null, now);
      q("UPDATE plans SET current_version=?, updated_at=? WHERE id=?").run(version, now, id);
    }
    return listPlans().find((p) => p.id === id);
  });
}

// ── cycles ──────────────────────────────────────────────────────────────────
export const getCycleById = (id) => q("SELECT * FROM usage_cycles WHERE id = ?").get(id);
export const getLatestCycle = (userId) =>
  q("SELECT * FROM usage_cycles WHERE user_id=? ORDER BY cycle_index DESC LIMIT 1").get(userId);
export const listUserCycles = (userId, limit = 24) =>
  q("SELECT * FROM usage_cycles WHERE user_id=? ORDER BY cycle_index DESC LIMIT ?").all(userId, limit);

function insertPlanHistory({ userId, cycleIndex = null, plan, planVersion, reason, nowIso }) {
  q(`INSERT INTO plan_history
      (id,user_id,cycle_index,plan_id,plan_name,plan_version,monthly_token_allowance,rpm,reason,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(randomUUID(), userId, cycleIndex, plan.id, plan.name, planVersion.version,
      planVersion.monthly_token_allowance, planVersion.rpm ?? null, reason, nowIso);
}

export function listPlanHistory(userId, limit = 30) {
  const rows = q("SELECT * FROM plan_history WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(userId, limit);
  if (rows.length) return rows;
  return listUserCycles(userId, limit).map((c) => {
    const plan = getPlan(c.plan_id);
    return {
      id: `cycle-${c.id}`,
      user_id: userId,
      cycle_index: c.cycle_index,
      plan_id: c.plan_id,
      plan_name: plan?.name || "plan",
      plan_version: c.plan_version,
      monthly_token_allowance: c.monthly_token_allowance,
      rpm: c.rpm ?? null,
      reason: "cycle",
      created_at: c.created_at,
    };
  });
}

function insertCycle(user, index, planVersion, nowIso) {
  const tz = user.cycle_timezone || "Asia/Jakarta";
  const { start, end } = cycleRange(user.anchor_at, index, tz);
  const id = randomUUID();
  q(`INSERT INTO usage_cycles
      (id,user_id,cycle_index,period_start,period_end,plan_id,plan_version,
       monthly_token_allowance,allowed_models,rpm,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, user.id, index, start.toISOString(), end.toISOString(),
      planVersion.plan_id, planVersion.version, planVersion.monthly_token_allowance,
      planVersion.allowed_models ?? null, planVersion.rpm ?? null, nowIso);
  return getCycleById(id);
}

export function approveUser(userId, planId, now = new Date()) {
  return transaction(() => {
    const user = getUserById(userId);
    if (!user) throw Object.assign(new Error("user not found"), { status: 404 });
    if (!["pending", "rejected"].includes(user.status)) {
      throw Object.assign(new Error("only pending or rejected accounts can be approved"), { status: 409 });
    }
    const plan = getPlan(planId);
    const pv = getCurrentPlanVersion(planId);
    if (!plan || !pv || !plan.active) throw Object.assign(new Error("active plan not found"), { status: 400 });
    const tz = process.env.CYCLE_TIMEZONE || "Asia/Jakarta";
    zoneOffsetSeconds(tz);
    const iso = now.toISOString();
    const day = localParts(now, tz).day;
    q(`UPDATE users SET status='active', approved_at=?, updated_at=?, anchor_at=?, anchor_day=?,
        cycle_timezone=?, current_plan_id=?, next_plan_id=NULL, current_cycle_index=0,
        suspended_at=NULL, rejected_at=NULL WHERE id=?`)
      .run(iso, iso, iso, day, tz, planId, userId);
    const updated = getUserById(userId);
    const cycle = insertCycle(updated, 0, pv, iso);
    q("UPDATE users SET last_cycle_id=? WHERE id=?").run(cycle.id, userId);
    insertPlanHistory({ userId, cycleIndex: 0, plan, planVersion: pv, reason: "approved", nowIso: iso });
    return { user: getUserById(userId), cycle };
  });
}

// Lazy rollover. Returns the current cycle, creating it if the anniversary
// boundary has passed. A scheduled next_plan_id is applied at that boundary and
// only affects the new cycle; the previous snapshot is never rewritten.
export function ensureCurrentCycle(user, now = new Date()) {
  if (!user?.anchor_at) return null;
  const tz = user.cycle_timezone || "Asia/Jakarta";
  const expected = cycleIndexAt(user.anchor_at, now, tz);
  if (expected < 0) return null;
  const latest = getLatestCycle(user.id);
  if (!latest) return null;
  if (expected <= latest.cycle_index) {
    if (user.current_cycle_index !== latest.cycle_index || user.last_cycle_id !== latest.id) {
      q("UPDATE users SET current_cycle_index=?, last_cycle_id=? WHERE id=?")
        .run(latest.cycle_index, latest.id, user.id);
    }
    return latest;
  }

  return transaction(() => {
    // Re-read inside the write transaction so two concurrent requests cannot
    // both create the same cycle.
    const fresh = getUserById(user.id);
    const again = getLatestCycle(user.id);
    const want = cycleIndexAt(fresh.anchor_at, now, tz);
    if (again && want <= again.cycle_index) return again;

    let planId = fresh.current_plan_id;
    if (fresh.next_plan_id) {
      const next = getPlan(fresh.next_plan_id);
      if (next && next.active) planId = fresh.next_plan_id;
    }
    const plan = getPlan(planId);
    const pv = getCurrentPlanVersion(planId);
    if (!plan || !pv) throw Object.assign(new Error("current plan has no version"), { status: 409 });
    const nowIso = now.toISOString();
    const cycle = insertCycle(fresh, want, pv, nowIso);
    q(`UPDATE users SET current_plan_id=?, next_plan_id=NULL, current_cycle_index=?, last_cycle_id=?, updated_at=?
       WHERE id=?`).run(planId, want, cycle.id, nowIso, fresh.id);
    insertPlanHistory({ userId: fresh.id, cycleIndex: want, plan, planVersion: pv, reason: "rollover", nowIso });
    return cycle;
  });
}

export function schedulePlan(userId, planId, now = new Date().toISOString()) {
  const user = getUserById(userId);
  if (!user) throw Object.assign(new Error("user not found"), { status: 404 });
  const plan = getPlan(planId);
  if (!plan || !plan.active) throw Object.assign(new Error("active plan not found"), { status: 400 });
  const pv = getCurrentPlanVersion(planId);
  if (!pv) throw Object.assign(new Error("plan version not found"), { status: 400 });
  if (user.status !== "active") throw Object.assign(new Error("only active accounts can change plan"), { status: 409 });
  return transaction(() => {
    q("UPDATE users SET next_plan_id=?, updated_at=? WHERE id=?").run(planId, now, userId);
    insertPlanHistory({ userId, cycleIndex: user.current_cycle_index, plan, planVersion: pv, reason: "scheduled", nowIso: now });
    return getUserById(userId);
  });
}

export function changePlanNow(userId, planId, { resetUsage = false, now = new Date() } = {}) {
  const user = getUserById(userId);
  if (!user) throw Object.assign(new Error("user not found"), { status: 404 });
  if (user.status !== "active") throw Object.assign(new Error("only active accounts can change plan"), { status: 409 });
  const plan = getPlan(planId);
  const pv = getCurrentPlanVersion(planId);
  if (!plan || !pv || !plan.active) throw Object.assign(new Error("active plan not found"), { status: 400 });

  const latest = ensureCurrentCycle(user, now);
  if (!latest) throw Object.assign(new Error("account has no active cycle"), { status: 409 });

  const nowIso = now.toISOString();
  return transaction(() => {
    const hasHist = q("SELECT 1 FROM plan_history WHERE user_id=? LIMIT 1").get(userId);
    if (!hasHist) {
      const prevPlan = getPlan(latest.plan_id);
      if (prevPlan) {
        insertPlanHistory({
          userId, cycleIndex: latest.cycle_index, plan: prevPlan,
          planVersion: { version: latest.plan_version, monthly_token_allowance: latest.monthly_token_allowance, rpm: latest.rpm },
          reason: "approved", nowIso: latest.created_at,
        });
      }
    }
    if (resetUsage) {
      q(`UPDATE usage_cycles
         SET plan_id=?, plan_version=?, monthly_token_allowance=?, allowed_models=?, rpm=?,
             input_tokens=0, output_tokens=0, total_tokens=0, requests=0, estimated_tokens=0
         WHERE id=?`)
        .run(pv.plan_id, pv.version, pv.monthly_token_allowance, pv.allowed_models ?? null, pv.rpm ?? null, latest.id);
    } else {
      q(`UPDATE usage_cycles
         SET plan_id=?, plan_version=?, monthly_token_allowance=?, allowed_models=?, rpm=?
         WHERE id=?`)
        .run(pv.plan_id, pv.version, pv.monthly_token_allowance, pv.allowed_models ?? null, pv.rpm ?? null, latest.id);
    }
    q("UPDATE users SET current_plan_id=?, next_plan_id=NULL, updated_at=? WHERE id=?")
      .run(planId, nowIso, userId);
    insertPlanHistory({
      userId, cycleIndex: latest.cycle_index, plan, planVersion: pv,
      reason: resetUsage ? "immediate_reset" : "immediate", nowIso,
    });
    return { user: getUserById(userId), cycle: getCycleById(latest.id) };
  });
}

// ── settlement (one SQLite transaction per completed request) ────────────────
export function settleUsage({ key, userId = null, cycleId = null, usage = null, status, model = null,
                              stream = false, latency_ms = null, error = null, estimated = false }) {
  const prompt = usage?.prompt_tokens ?? usage?.input_tokens ?? 0;
  const completion = usage?.completion_tokens ?? usage?.output_tokens ?? 0;
  const total = usage?.total_tokens ?? (prompt + completion);
  const ts = new Date().toISOString();

  transaction(() => {
    if (userId && cycleId) {
      q(`UPDATE usage_cycles SET requests=requests+1, input_tokens=input_tokens+?,
           output_tokens=output_tokens+?, total_tokens=total_tokens+?,
           estimated_tokens=estimated_tokens+? WHERE id=?`)
        .run(prompt, completion, total, estimated ? total : 0, cycleId);
    }
    if (key) addUsage(key.id, periodKey(key.quota_period), { requests: 1, input_tokens: prompt, output_tokens: completion, total_tokens: total });
    logRequest({ key_id: key?.id ?? null, user_id: userId, cycle_id: cycleId, ts, model,
      stream, status, input_tokens: prompt, output_tokens: completion, total_tokens: total,
      estimated, latency_ms, error });
  });

  return { input_tokens: prompt, output_tokens: completion, total_tokens: total, estimated };
}

// ── sessions / OAuth ────────────────────────────────────────────────────────
export const hashToken = (token) => createHash("sha256").update(token).digest("hex");

export function createSession(userId, ttlMs = 7 * 24 * 3600_000) {
  const token = randomBytes(32).toString("base64url");
  const csrf = randomBytes(24).toString("base64url");
  const now = new Date();
  q("INSERT INTO sessions(token_hash,user_id,csrf_token,created_at,expires_at,last_seen_at) VALUES (?,?,?,?,?,?)")
    .run(hashToken(token), userId, csrf, now.toISOString(), new Date(now.getTime() + ttlMs).toISOString(), now.toISOString());
  return { token, csrf, expiresAt: new Date(now.getTime() + ttlMs) };
}

const SESSION_TOUCH_MS = Number(process.env.SESSION_TOUCH_MS || 5 * 60_000);

export function getSession(token) {
  if (!token) return null;
  const hash = hashToken(token);
  const s = q("SELECT * FROM sessions WHERE token_hash=?").get(hash);
  if (!s || s.revoked_at) return null;
  if (Date.parse(s.expires_at) <= Date.now()) return null;
  const user = getUserById(s.user_id);
  if (!user) return null;
  const last = Date.parse(s.last_seen_at || 0);
  if (!last || Date.now() - last >= SESSION_TOUCH_MS) {
    const now = new Date().toISOString();
    q("UPDATE sessions SET last_seen_at=? WHERE token_hash=?").run(now, hash);
    s.last_seen_at = now;
  }
  return { session: s, user };
}

export const revokeSession = (token) =>
  q("UPDATE sessions SET revoked_at=? WHERE token_hash=?").run(new Date().toISOString(), hashToken(token));

export const revokeUserSessions = (userId) =>
  q("UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL")
    .run(new Date().toISOString(), userId).changes || 0;

export function adminUpdateUser(userId, { name, username, passwordHash = null, now = new Date().toISOString() }) {
  return transaction(() => {
    const u = getUserById(userId);
    if (!u) throw Object.assign(new Error("Akun gak ketemu."), { status: 404 });
    let nextName = u.name;
    if (name !== undefined) {
      const trimmed = name === null ? "" : String(name).trim();
      nextName = trimmed ? trimmed.slice(0, 80) : null;
    }
    let nextUsername = u.username;
    let nextEmail = u.email;
    if (username !== undefined && username !== null && String(username).trim() !== "") {
      const clean = normalizeUsername(username);
      const byUser = getUserByUsername(clean);
      const byEmail = getUserByEmail(clean);
      if ((byUser && byUser.id !== userId) || (byEmail && byEmail.id !== userId)) {
        throw Object.assign(new Error("Username ini udah dipake."), { status: 409 });
      }
      nextUsername = clean;
      if (!u.google_sub) nextEmail = clean;
    }
    if (passwordHash && !nextUsername) {
      throw Object.assign(new Error("Username wajib diisi kalau mau set password lokal."), { status: 400 });
    }
    const nextHash = passwordHash || u.password_hash;
    q("UPDATE users SET name=?, username=?, email=?, password_hash=?, updated_at=? WHERE id=?")
      .run(nextName, nextUsername, nextEmail, nextHash, now, userId);
    return getUserById(userId);
  });
}

export function createOAuthTransaction({ stateHash, txHash, nonce, verifier, redirectUri, linkUserId = null, ttlMs = 600_000 }) {
  const now = new Date();
  q(`INSERT INTO oauth_transactions(state_hash,tx_hash,nonce,pkce_verifier,redirect_uri,link_user_id,created_at,expires_at)
     VALUES (?,?,?,?,?,?,?,?)`)
    .run(stateHash, txHash, nonce, verifier, redirectUri, linkUserId, now.toISOString(),
      new Date(now.getTime() + ttlMs).toISOString());
}

// One-time consume: the row is deleted even when expired, so a state cannot be
// replayed. The caller compares the transaction cookie with tx_hash in constant time.
export function takeOAuthTransaction(stateHash) {
  return transaction(() => {
    const row = q("SELECT * FROM oauth_transactions WHERE state_hash=?").get(stateHash);
    if (!row) return null;
    q("DELETE FROM oauth_transactions WHERE state_hash=?").run(stateHash);
    return { ...row, expired: Date.parse(row.expires_at) <= Date.now() };
  });
}

export const pruneOAuthTransactions = () =>
  q("DELETE FROM oauth_transactions WHERE expires_at < ?").run(new Date().toISOString()).changes || 0;

// ── model aliases ───────────────────────────────────────────────────────────
export const listModelAliases = () =>
  q("SELECT alias, target, updated_at FROM model_aliases ORDER BY alias ASC").all();

export const getModelAlias = (alias) =>
  q("SELECT alias, target, updated_at FROM model_aliases WHERE alias=?").get(alias);

export function upsertModelAlias(rawAlias, rawTarget) {
  const alias = String(rawAlias || "").trim();
  const target = String(rawTarget || "").trim();
  if (!alias || alias.length > 200) {
    throw Object.assign(new Error("alias must be 1..200 characters"), { status: 400 });
  }
  if (!target || target.length > 200) {
    throw Object.assign(new Error("target model must be 1..200 characters"), { status: 400 });
  }
  if (alias === target) {
    throw Object.assign(new Error("alias and target cannot be identical"), { status: 400 });
  }
  if (getModelAlias(target)) {
    throw Object.assign(new Error(`target "${target}" is already an alias (chaining is not allowed)`), { status: 400 });
  }
  const pointingHere = q("SELECT alias FROM model_aliases WHERE target=? AND alias!=?").get(alias, alias);
  if (pointingHere) {
    throw Object.assign(new Error(`"${alias}" is already used as a target by alias "${pointingHere.alias}"`), { status: 400 });
  }
  const now = new Date().toISOString();
  q(`INSERT INTO model_aliases(alias, target, updated_at) VALUES (?,?,?)
     ON CONFLICT(alias) DO UPDATE SET target=excluded.target, updated_at=excluded.updated_at`)
    .run(alias, target, now);
  return getModelAlias(alias);
}

export function updateModelAlias(oldAlias, rawNewAlias, rawTarget) {
  const prev = String(oldAlias || "").trim();
  const next = String(rawNewAlias ?? prev).trim();
  const target = String(rawTarget || "").trim();
  if (!prev) throw Object.assign(new Error("alias is required"), { status: 400 });
  if (!getModelAlias(prev)) throw Object.assign(new Error("alias not found"), { status: 404 });
  if (!next || next.length > 200) {
    throw Object.assign(new Error("alias must be 1..200 characters"), { status: 400 });
  }
  if (!target || target.length > 200) {
    throw Object.assign(new Error("target model must be 1..200 characters"), { status: 400 });
  }
  if (next === target) {
    throw Object.assign(new Error("alias and target cannot be identical"), { status: 400 });
  }
  if (getModelAlias(target)) {
    throw Object.assign(new Error(`target "${target}" is already an alias (chaining is not allowed)`), { status: 400 });
  }
  const pointingHere = q("SELECT alias FROM model_aliases WHERE target=? AND alias!=?").get(next, prev);
  if (pointingHere) {
    throw Object.assign(new Error(`"${next}" is already used as a target by alias "${pointingHere.alias}"`), { status: 400 });
  }
  if (next !== prev && getModelAlias(next)) {
    throw Object.assign(new Error(`alias "${next}" already exists`), { status: 409 });
  }
  const now = new Date().toISOString();
  transaction(() => {
    if (next !== prev) q("DELETE FROM model_aliases WHERE alias=?").run(prev);
    q(`INSERT INTO model_aliases(alias, target, updated_at) VALUES (?,?,?)
       ON CONFLICT(alias) DO UPDATE SET target=excluded.target, updated_at=excluded.updated_at`)
      .run(next, target, now);
  });
  return getModelAlias(next);
}

export const deleteModelAlias = (alias) =>
  (q("DELETE FROM model_aliases WHERE alias=?").run(String(alias || "").trim()).changes || 0) > 0;

export function resolveModelAlias(model) {
  if (typeof model !== "string") return { requested: model, target: model, aliased: false };
  const row = getModelAlias(model);
  if (!row) return { requested: model, target: model, aliased: false };
  return { requested: model, target: row.target, aliased: true };
}

export const topUpCycle = (cycleId, addTokens) => {
  const n = Number(addTokens);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw Object.assign(new Error("addTokens must be a positive integer"), { status: 400 });
  }
  q("UPDATE usage_cycles SET monthly_token_allowance = monthly_token_allowance + ? WHERE id = ?").run(n, cycleId);
  return q("SELECT * FROM usage_cycles WHERE id = ?").get(cycleId);
};

export const statusSummary24h = () => {
  const row = q(`
    SELECT count(*) AS requests,
           sum(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
           avg(CASE WHEN latency_ms IS NOT NULL THEN latency_ms END) AS avg_latency_ms
    FROM request_log
    WHERE ts >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')`).get() || {};
  const requests = Number(row.requests || 0);
  const errors = Number(row.errors || 0);
  return {
    requests,
    errors,
    avg_latency_ms: row.avg_latency_ms != null ? Math.round(row.avg_latency_ms) : null,
    error_rate_pct: requests > 0 ? Math.round((errors / requests) * 1000) / 10 : 0,
  };
};

// ── retention ───────────────────────────────────────────────────────────────
export const pruneLog = (days = 90) => {
  const r = q(`DELETE FROM request_log WHERE ts < strftime('%Y-%m-%dT%H:%M:%fZ','now', ?)`).run(`-${days} days`);
  return r.changes || 0;
};
