// server.mjs — 9rkeys-gateway. OpenAI-compatible proxy in front of 9router,
// admin dashboard, Google customer portal and shared per-account quotas.
//
//   node src/server.mjs
//
// Hot path: /v1/* → key/account gate → synchronous reservation → proxy → settle.
// Admin:    /admin/*    (legacy admin cookie, separate authority)
// Customer: /api/*      (opaque Google session cookie)

import { createServer } from "node:http";
import { readFileSync, statSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import {
  getKeyByHash, getKeyById, listKeys, listUserKeys, insertKey, updateKey,
  deleteKey, revokeUserKey, rotateUserKey, usageFor, periodKey, recentLogs, dailySeries, modelBreakdown,
  allowedSet, modelsArray, pruneLog, pruneOAuthTransactions,
  getUserById, getUserByUsername, listUsers, setUserStatus, upsertGoogleUser,
  normalizeUsername, createPasswordUser, setUserPasswordCredentials, linkGoogleToUser, adminUpdateUser,
  getPlan, listPlans, createPlan, updatePlan,
  approveUser, ensureCurrentCycle, schedulePlan, changePlanNow, topUpCycle, statusSummary24h, listUserCycles, getLatestCycle, listPlanHistory,
  createSession, getSession, revokeSession, revokeUserSessions, hashToken,
  createOAuthTransaction, takeOAuthTransaction,
  listModelAliases, upsertModelAlias, updateModelAlias, deleteModelAlias, resolveModelAlias,
} from "./db.mjs";
import { buckets, windows, WindowCounter } from "./ratelimit.mjs";
import { proxyRequest, reserved as importedReserved, reserve, release, liveBus, snapshotLive, sanitizeLiveFor } from "./proxy.mjs";
import { estimateRequest } from "./estimate.mjs";
import { clientIp, parseTrustedProxies } from "./net.mjs";
import { createAlertManager } from "./alerts.mjs";
import * as auth from "./auth.mjs";

const alerts = createAlertManager();

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 9100);
mkdirSync(join(HERE, "..", "data"), { recursive: true });

const MAX_BODY = Number(process.env.MAX_BODY_BYTES || 32 * 1024 * 1024);
const PUBLIC_DIR = join(HERE, "..", "public");

const INJECT_SYSTEM = (process.env.INJECT_SYSTEM_PROMPT || "on").toLowerCase() !== "off";
const MINIMAL_SYSTEM_PROMPT = process.env.MINIMAL_SYSTEM_PROMPT || "You are a helpful assistant.";

function injectSystemMessage(parsed) {
  if (!INJECT_SYSTEM || !parsed || typeof parsed !== "object") return { obj: parsed, changed: false };
  const msgs = Array.isArray(parsed.messages) ? parsed.messages : null;
  if (!msgs || msgs.some((m) => m && (m.role === "system" || m.role === "developer"))) {
    return { obj: parsed, changed: false };
  }
  return {
    obj: { ...parsed, messages: [{ role: "system", content: MINIMAL_SYSTEM_PROMPT }, ...msgs] },
    changed: true,
  };
}

const staticCache = new Map();
function serveStatic(req, res, file, contentType, cacheControl = "no-cache") {
  const path = join(PUBLIC_DIR, file);
  let st;
  try { st = statSync(path); } catch { return json(res, 404, { error: "not found" }); }
  const cached = staticCache.get(file);
  let entry = cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size ? cached : null;
  if (!entry) {
    const body = readFileSync(path);
    entry = { body, mtimeMs: st.mtimeMs, size: st.size, etag: `W/"${st.size}-${Math.trunc(st.mtimeMs)}"` };
    staticCache.set(file, entry);
  }
  const baseHeaders = { "content-type": contentType, etag: entry.etag, "cache-control": cacheControl };
  if (req.headers["if-none-match"] === entry.etag) {
    res.writeHead(304, baseHeaders);
    return res.end();
  }
  res.writeHead(200, { ...baseHeaders, "content-length": entry.body.length });
  return res.end(entry.body);
}

const MASTER_ALLOWED = new Set(
  (process.env.MASTER_ALLOWED_MODELS || "").split(",").map((m) => m.trim()).filter(Boolean),
);
const MASTER_SET = MASTER_ALLOWED.size ? MASTER_ALLOWED : null;
const QUOTA_RESERVE_FLOOR = Number(process.env.QUOTA_RESERVE_FLOOR || 500);
const safeInt = (name, fallback, min = 1) => {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be a safe integer >= ${min}`);
  return n;
};
const DEFAULT_OUTPUT_TOKEN_BOUND = safeInt("DEFAULT_OUTPUT_TOKEN_BOUND", 8192);
const MAX_OUTPUT_TOKEN_BOUND = safeInt("MAX_OUTPUT_TOKEN_BOUND", 131072);
if (MAX_OUTPUT_TOKEN_BOUND < DEFAULT_OUTPUT_TOKEN_BOUND) {
  throw new Error("MAX_OUTPUT_TOKEN_BOUND must be >= DEFAULT_OUTPUT_TOKEN_BOUND");
}
const ADMIN_LOGIN_RPM = safeInt("ADMIN_LOGIN_RPM", 10);
const DEFAULT_RPM = safeInt("DEFAULT_RPM", 60);
const TRUSTED_PROXIES = parseTrustedProxies();
const loginWindows = new WindowCounter({ maxEntries: 5000 });
const DUMMY_USER_HASH_PROMISE = auth.hashPassword("dummy-timing-guard-password");
const SUPPORTED_MODEL_ROUTES = new Set([
  "/v1/chat/completions", "/v1/completions", "/v1/responses", "/v1/embeddings",
]);

const avgCost = new Map();
const learnCost = (owner, total) => {
  if (!total) return;
  if (!avgCost.has(owner) && avgCost.size >= 10_000) avgCost.delete(avgCost.keys().next().value);
  const prev = avgCost.get(owner) || 0;
  avgCost.set(owner, prev ? Math.round(prev * 0.7 + total * 0.3) : total);
};

function intersectModels(a, b) {
  if (!a) return b ? new Set(b) : null;
  if (!b) return new Set(a);
  return new Set([...a].filter((m) => b.has(m)));
}
const inMasterCeiling = (m) => {
  if (!MASTER_SET) return true;
  if (MASTER_SET.has(m)) return true;
  const r = resolveModelAlias(m);
  return !!(r.aliased && MASTER_SET.has(r.target));
};
function applyMasterCeiling(setOrNull) {
  if (!MASTER_SET) return setOrNull;
  if (!setOrNull) return new Set(MASTER_SET);
  return new Set([...setOrNull].filter(inMasterCeiling));
}
const planModels = (cycle) => allowedSet(cycle);
const keyModels = (key) => allowedSet(key);
function accountAllowed(cycle, key) {
  return applyMasterCeiling(intersectModels(planModels(cycle), keyModels(key)));
}
function legacyAllowed(key) {
  return applyMasterCeiling(keyModels(key));
}
function modelsForCycle(cycle) {
  return applyMasterCeiling(planModels(cycle));
}

const UPSTREAM_MODELS_TIMEOUT_MS = Number(process.env.UPSTREAM_MODELS_TIMEOUT_MS || 15_000);
const UPSTREAM_MODELS_CACHE_MS = Number(process.env.UPSTREAM_MODELS_CACHE_MS ?? 60_000);
let upstreamModelsCache = { models: null, rawData: null, expiresAt: 0, inflight: null };

async function fetchUpstreamModels({ force = false, staleOk = false } = {}) {
  const now = Date.now();
  if (!force && UPSTREAM_MODELS_CACHE_MS > 0 && upstreamModelsCache.models) {
    if (now < upstreamModelsCache.expiresAt) return upstreamModelsCache.models;
    if (staleOk) {
      if (!upstreamModelsCache.inflight) fetchUpstreamModels({ force: true }).catch(() => {});
      return upstreamModelsCache.models;
    }
  }
  if (upstreamModelsCache.inflight) return upstreamModelsCache.inflight;
  upstreamModelsCache.inflight = (async () => {
    try {
      const up = await fetch((process.env.UPSTREAM_URL || "http://127.0.0.1:20128").replace(/\/$/, "") + "/v1/models", {
        headers: { authorization: `Bearer ${process.env.NINE_ROUTER_KEY || ""}` },
        signal: AbortSignal.timeout(UPSTREAM_MODELS_TIMEOUT_MS),
      });
      if (!up.ok) return upstreamModelsCache.models || [];
      const j = await up.json();
      if (!Array.isArray(j?.data)) return upstreamModelsCache.models || [];
      const list = [...new Set(j.data.map((m) => String(m?.id || "").trim()).filter(Boolean))].sort();
      if (UPSTREAM_MODELS_CACHE_MS > 0) {
        upstreamModelsCache.models = list;
        upstreamModelsCache.rawData = j.data;
        upstreamModelsCache.expiresAt = Date.now() + UPSTREAM_MODELS_CACHE_MS;
      }
      return list;
    } catch {
      return upstreamModelsCache.models || [];
    } finally {
      upstreamModelsCache.inflight = null;
    }
  })();
  return upstreamModelsCache.inflight;
}

const visibleAliasesFor = (allowedSetOrNull) =>
  listModelAliases().filter((a) =>
    (!MASTER_SET || MASTER_SET.has(a.target)) &&
    (!allowedSetOrNull || allowedSetOrNull.has(a.target) || allowedSetOrNull.has(a.alias)),
  );

// ── helpers ─────────────────────────────────────────────────────────────────
const json = (res, status, obj, extra = {}) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), ...extra });
  res.end(body);
};
const oaiError = (res, status, message, type = "invalid_request_error", extra = {}) =>
  json(res, status, { error: { message, type, param: null, code: null } }, extra);

const normModels = (v) => {
  if (v == null) return null;
  const arr = Array.isArray(v) ? v : String(v).split(",");
  const clean = [...new Set(arr.map((x) => String(x).trim()).filter(Boolean))];
  return clean.length ? JSON.stringify(clean) : null;
};
const normModelsArray = (v) => {
  if (v == null) return null;
  const arr = Array.isArray(v) ? v : String(v).split(",");
  const clean = [...new Set(arr.map((x) => String(x).trim()).filter(Boolean))];
  return clean.length ? clean : null;
};
const assertMasterTargetAllowed = (target) => {
  if (!target || !MASTER_ALLOWED.size) return;
  if (!MASTER_ALLOWED.has(target)) {
    throw Object.assign(new Error(`models outside MASTER_ALLOWED_MODELS: ${target}`), { status: 400 });
  }
};
const assertPlanModelsAllowed = (models) => {
  if (!models || !MASTER_ALLOWED.size) return;
  const outside = models.filter((m) => {
    if (MASTER_ALLOWED.has(m)) return false;
    const r = resolveModelAlias(m);
    return !(r.aliased && MASTER_ALLOWED.has(r.target));
  });
  if (outside.length) {
    throw Object.assign(new Error(`models outside MASTER_ALLOWED_MODELS: ${outside.join(", ")}`), { status: 400 });
  }
};

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = []; let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size > MAX_BODY) { reject(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); return; }
    chunks.push(c);
  });
  req.on("end", () => resolve(Buffer.concat(chunks)));
  req.on("error", reject);
});
async function readJson(req) {
  const body = await readBody(req);
  if (!body.length) return {};
  try {
    const j = JSON.parse(body.toString("utf8"));
    return j && typeof j === "object" ? j : {};
  } catch { throw Object.assign(new Error("invalid JSON body"), { status: 400 }); }
}

const safeKey = (k) => ({
  id: k.id, name: k.name, prefix: k.key_prefix, active: !!k.active,
  created_at: k.created_at, expires_at: k.expires_at,
  quota_tokens: k.quota_tokens, quota_period: k.quota_period,
  tps: k.tps, rpm: k.rpm, note: k.note,
  allowed_models: modelsArray(k), user_id: k.user_id ?? null,
});
const safeUserKey = (k) => {
  const u = usageFor(k.id, periodKey(k.quota_period));
  return { ...safeKey(k), used_tokens: u.total_tokens, requests: u.requests };
};
const safeUser = (u) => ({
  id: u.id, email: u.email, username: u.username ?? null, name: u.name, picture: u.picture,
  has_google: Boolean(u.google_sub),
  has_password: Boolean(u.password_hash),
  auth_type: (u.google_sub && u.password_hash) ? "synced" : (u.google_sub ? "google" : (u.password_hash ? "password" : "unknown")),
  status: u.status,
  is_admin: !!u.is_admin,
  created_at: u.created_at, approved_at: u.approved_at, anchor_at: u.anchor_at,
  anchor_day: u.anchor_day, cycle_timezone: u.cycle_timezone,
  current_plan_id: u.current_plan_id, next_plan_id: u.next_plan_id,
  next_plan_name: u.next_plan_id ? (getPlan(u.next_plan_id)?.name ?? null) : null,
});
const planView = (p) => ({
  id: p.id, name: p.name, active: !!p.active, current_version: p.current_version,
  monthly_token_allowance: p.monthly_token_allowance,
  allowed_models: modelsArray(p), rpm: p.rpm,
  created_at: p.created_at, updated_at: p.updated_at,
});
const cycleView = (c) => ({
  id: c.id, cycle_index: c.cycle_index, period_start: c.period_start, period_end: c.period_end,
  plan_id: c.plan_id, plan_name: getPlan(c.plan_id)?.name ?? null, plan_version: c.plan_version,
  monthly_token_allowance: c.monthly_token_allowance,
  allowed_models: modelsArray(c), rpm: c.rpm,
  input_tokens: c.input_tokens, output_tokens: c.output_tokens,
  total_tokens: c.total_tokens, requests: c.requests,
  estimated_tokens: c.estimated_tokens,
  remaining: Math.max(0, c.monthly_token_allowance - c.total_tokens),
});
const statusCopy = (status) => ({
  pending: "Account pending admin approval.",
  suspended: "This account is suspended.",
  rejected: "This account was rejected.",
  expired: "This account has expired.",
}[status] || null);

// ── gateway auth + gates ────────────────────────────────────────────────────
// Cheap authentication only. The quota reservation is deliberately made later,
// after the body is read and the output bound is known.
async function authorize(req) {
  const h = req.headers.authorization || "";
  const raw = h.startsWith("Bearer ") ? h.slice(7).trim() : (req.headers["x-api-key"] || "").trim();
  if (!raw) return { error: { status: 401, message: "Missing API key. Pass it as 'Authorization: Bearer ***'" } };

  const key = getKeyByHash(auth.hashKey(raw));
  if (!key) return { error: { status: 401, message: "Invalid API key." } };
  if (!key.active) return { error: { status: 403, message: "This API key is disabled." } };
  if (key.expires_at && Date.parse(key.expires_at) < Date.now())
    return { error: { status: 403, message: "This API key has expired." } };

  if (key.user_id) {
    const user = getUserById(key.user_id);
    if (!user) return { error: { status: 403, message: "This key has no active account." } };
    const blocked = statusCopy(user.status);
    if (blocked) return { error: { status: 403, message: blocked } };
  }
  return { key };
}

// Re-read status/cycle after the async body read, before validating models.
function prepareGate(key) {
  const fresh = getKeyById(key.id);
  if (!fresh) return { error: { status: 401, message: "Invalid API key." } };
  if (!fresh.active) return { error: { status: 403, message: "This API key is disabled." } };
  if (fresh.expires_at && Date.parse(fresh.expires_at) < Date.now())
    return { error: { status: 403, message: "This API key has expired." } };

  if (!fresh.user_id) {
    return { key: fresh, kind: "legacy", owner: `legacy:${fresh.id}`, allow: legacyAllowed(fresh) };
  }
  const user = getUserById(fresh.user_id);
  if (!user) return { error: { status: 403, message: "This key has no active account." } };
  const blocked = statusCopy(user.status);
  if (blocked) return { error: { status: 403, message: blocked } };
  const cycle = ensureCurrentCycle(user);
  if (!cycle) return { error: { status: 403, message: "This account has no active billing cycle." } };
  const owner = `acct:${user.id}:${cycle.id}`;
  return { key: fresh, user, cycle, kind: "account", owner, userId: user.id, cycleId: cycle.id,
    allow: accountAllowed(cycle, fresh) };
}

// Synchronous check-and-reserve. `estimate` already contains a conservative
// input bound plus the requested (or default-bounded) output.
function admit(prepared, estimate) {
  const key = prepared.key;
  const owner = prepared.owner;
  const est = Math.max(QUOTA_RESERVE_FLOOR, avgCost.get(owner) || 0, estimate.holdTokens);

  if (prepared.kind === "legacy") {
    const rpm = windows.hit(owner, key.rpm);
    if (!rpm.ok) return { error: { status: 429, message: `Rate limit reached: ${key.rpm} requests/minute.`,
      headers: { "retry-after": String(rpm.retryAfter), "x-ratelimit-limit": String(key.rpm), "x-ratelimit-remaining": "0" } } };
    if (key.tps && !buckets.take(key.id, key.tps, 1).ok) {
      return { error: { status: 429, message: `Rate limit reached: ${key.tps} tokens/second.`,
        headers: { "retry-after": "1", "x-ratelimit-remaining": "0" } } };
    }
    if (key.quota_tokens != null) {
      const u = usageFor(key.id, periodKey(key.quota_period));
      const hold = Math.max(0, importedReserved(owner));
      if (u.total_tokens + hold >= key.quota_tokens) {
        return { error: { status: 429,
          message: `Token quota exhausted: ${u.total_tokens}/${key.quota_tokens} tokens used (${key.quota_period}).`,
          headers: { "x-quota-limit": String(key.quota_tokens), "x-quota-used": String(u.total_tokens) } } };
      }
      if (u.total_tokens + hold + est > key.quota_tokens) {
        return { error: { status: 429,
          message: `Token quota would be exceeded by this request (${u.total_tokens + hold + est}/${key.quota_tokens} projected).`,
          headers: { "x-quota-limit": String(key.quota_tokens), "x-quota-used": String(u.total_tokens) } } };
      }
      reserve(owner, est);
    }
    return { ...prepared, key, reservedTokens: key.quota_tokens != null ? est : 0, inputTokens: estimate.inputTokens, tpsPreTaken: key.tps ? 1 : 0 };
  }

  const cycle = prepared.cycle;
  const rpm = windows.hit(`acct:${prepared.userId}`, cycle.rpm);
  if (!rpm.ok) return { error: { status: 429,
    message: `Account rate limit reached: ${cycle.rpm} requests/minute.`,
    headers: { "retry-after": String(rpm.retryAfter), "x-ratelimit-limit": String(cycle.rpm), "x-ratelimit-remaining": "0" } } };
  if (key.tps && !buckets.take(key.id, key.tps, 1).ok) {
    return { error: { status: 429, message: `Rate limit reached: ${key.tps} tokens/second.`,
      headers: { "retry-after": "1", "x-ratelimit-remaining": "0" } } };
  }

  if (key.quota_tokens != null) {
    // shortcut: account per-key cap checks settled usage without a separate per-key hold map; add one if concurrent bursts overshoot tight caps.
    const ku = usageFor(key.id, periodKey(key.quota_period));
    if (ku.total_tokens >= key.quota_tokens) {
      return { error: { status: 429,
        message: `API key token cap exhausted: ${ku.total_tokens}/${key.quota_tokens} tokens used.`,
        headers: { "x-quota-limit": String(key.quota_tokens), "x-quota-used": String(ku.total_tokens) } } };
    }
    if (ku.total_tokens + est > key.quota_tokens) {
      return { error: { status: 429,
        message: `API key token cap would be exceeded by this request (${ku.total_tokens + est}/${key.quota_tokens} projected).`,
        headers: { "x-quota-limit": String(key.quota_tokens), "x-quota-used": String(ku.total_tokens) } } };
    }
  }

  const used = cycle.total_tokens;
  const allowance = cycle.monthly_token_allowance;
  const hold = Math.max(0, importedReserved(owner));
  if (used + hold >= allowance) {
    return { error: { status: 429,
      message: `Account token allowance exhausted: ${used}/${allowance} tokens used this cycle.`,
      headers: { "x-quota-limit": String(allowance), "x-quota-used": String(used),
        "x-cycle-reset": cycle.period_end } } };
  }
  if (used + hold + est > allowance) {
    return { error: { status: 429,
      message: `Account token allowance would be exceeded by this request (${used + hold + est}/${allowance} projected).`,
      headers: { "x-quota-limit": String(allowance), "x-quota-used": String(used),
        "x-cycle-reset": cycle.period_end } } };
  }
  reserve(owner, est);
  return { ...prepared, key, cycle, reservedTokens: est, inputTokens: estimate.inputTokens, tpsPreTaken: key.tps ? 1 : 0 };
}

// ── account views ───────────────────────────────────────────────────────────
function accountView(user, { roll = false } = {}) {
  let cycle = getLatestCycle(user.id);
  if (roll && user.status === "active") {
    cycle = ensureCurrentCycle(user) || cycle;
    user = getUserById(user.id) || user;
  }
  if (!cycle) return { user: safeUser(user), cycle: null, plan: null, allowed_models: null, aliases: [], remaining: null };
  const plan = getPlan(cycle.plan_id);
  const models = modelsForCycle(cycle);
  return {
    user: safeUser(user), cycle: cycleView(cycle),
    plan: plan ? { id: plan.id, name: plan.name, version: cycle.plan_version } : null,
    allowed_models: models ? [...models] : null,
    aliases: visibleAliasesFor(models),
    remaining: Math.max(0, cycle.monthly_token_allowance - cycle.total_tokens),
  };
}

function adminKeyRows() {
  return listKeys().map((k) => {
    const u = usageFor(k.id, periodKey(k.quota_period));
    const user = k.user_id ? getUserById(k.user_id) : null;
    return {
      ...safeKey(k), user_email: user?.email ?? null,
      used_tokens: u.total_tokens, used_input: u.input_tokens, used_output: u.output_tokens,
      used_requests: u.requests,
      pct: k.quota_tokens ? Math.min(100, Math.round((u.total_tokens / k.quota_tokens) * 100)) : null,
    };
  });
}

// ── admin authority ─────────────────────────────────────────────────────────
// Two independent authorities: the legacy password session, and a Google
// account whose pinned user row (immutable id/google_sub, never the email) is
// flagged is_admin. The Google path re-reads the user row on every request, so
// removing the role or suspending the account revokes access immediately.
const ADMIN_DENIED_STATUS = new Set(["suspended", "rejected", "expired"]);
const ADMIN_GOOGLE_TTL_MS = Number(process.env.ADMIN_GOOGLE_TTL_MS || 12 * 3600_000);
function validGoogleAdminSession(token) {
  if (!token) return null;
  const s = getSession(token);
  if (!s?.user || s.user.is_admin !== 1) return null;
  const createdAt = Date.parse(s.session.created_at);
  if (!Number.isFinite(createdAt) || Date.now() >= createdAt + ADMIN_GOOGLE_TTL_MS) return null;
  if (ADMIN_DENIED_STATUS.has(s.user.status)) return null;
  return { kind: "google", csrf: s.session.csrf_token, session: s.session, user: s.user, token };
}
function adminAuthority(req) {
  const legacy = auth.readSession(req.headers.cookie);
  if (legacy) return { kind: "legacy", csrf: legacy.csrf, session: legacy };
  return validGoogleAdminSession(auth.adminUserTokenFrom(req)) || validGoogleAdminSession(auth.userTokenFrom(req));
}

// ── admin API ───────────────────────────────────────────────────────────────
async function adminApi(req, res, url, session) {
  const p = url.pathname;
  const method = req.method;

  if (method !== "GET" && method !== "HEAD" && !auth.mutationAllowed(req, session.csrf)) {
    return json(res, 403, { error: "invalid CSRF token or origin" });
  }

  const payload = (method === "POST" || method === "PATCH" || method === "PUT") ? await readJson(req) : {};

  if (p === "/admin/api/session" && method === "GET") return json(res, 200, { ok: true, csrf: session.csrf });
  if (p === "/admin/api/events" && method === "GET") return streamLiveEvents(req, res, { admin: true });
  if (p === "/admin/api/meta") {
    const upstream_models = await fetchUpstreamModels({ force: url.searchParams.get("refresh") === "1" });
    const aliases = listModelAliases();
    const alias_models = aliases
      .filter((a) => !MASTER_ALLOWED.size || MASTER_ALLOWED.has(a.target))
      .map((a) => a.alias);
    const liveAllowed = upstream_models.length
      ? (MASTER_ALLOWED.size ? upstream_models.filter((m) => MASTER_ALLOWED.has(m)) : upstream_models)
      : [...MASTER_ALLOWED];
    const selectable_models = [...new Set([...liveAllowed, ...alias_models])].sort();
    return json(res, 200, {
      master_allowed: [...MASTER_ALLOWED],
      upstream_models,
      selectable_models,
      aliases,
      default_rpm: DEFAULT_RPM,
    });
  }

  if (p === "/admin/api/aliases" && method === "GET") return json(res, 200, listModelAliases());
  if (p === "/admin/api/aliases" && method === "POST") {
    const alias = String(payload.alias || "").trim();
    const target = String(payload.target || "").trim();
    if (target) assertMasterTargetAllowed(target);
    const upstreamModels = await fetchUpstreamModels();
    if (upstreamModels.includes(alias)) {
      return json(res, 400, { error: "alias name conflicts with an existing upstream model" });
    }
    const saved = upsertModelAlias(alias, target);
    return json(res, 201, saved);
  }
  const am = p.match(/^\/admin\/api\/aliases\/(.+)$/);
  if (am && (method === "PATCH" || method === "DELETE")) {
    let alias;
    try { alias = decodeURIComponent(am[1]); } catch { return json(res, 400, { error: "invalid alias encoding" }); }
    if (method === "PATCH") {
      const nextAlias = String(payload.alias ?? alias).trim();
      const target = String(payload.target || "").trim();
      if (target) assertMasterTargetAllowed(target);
      const upstreamModels = await fetchUpstreamModels();
      if (upstreamModels.includes(nextAlias)) {
        return json(res, 400, { error: "alias name conflicts with an existing upstream model" });
      }
      const saved = updateModelAlias(alias, nextAlias, target);
      return json(res, 200, saved);
    }
    if (!deleteModelAlias(alias)) return json(res, 404, { error: "alias not found" });
    return json(res, 200, { ok: true });
  }

  const VALID_PERIODS = new Set(["lifetime", "daily", "monthly"]);
  const posIntOrNull = (v, name) => {
    if (v === null || v === undefined) return null;
    if (!Number.isSafeInteger(v) || v < 1) {
      throw Object.assign(new Error(`${name} must be a positive integer or null`), { status: 400 });
    }
    return v;
  };

  if (p === "/admin/api/keys" && method === "GET") return json(res, 200, adminKeyRows());

  if (p === "/admin/api/keys" && method === "POST") {
    const { raw, hash, prefix } = auth.mintKey();
    const owner = payload.user_id ? getUserById(payload.user_id) : null;
    if (payload.user_id && !owner) return json(res, 400, { error: "user not found" });
    const period = payload.quota_period === undefined ? "lifetime" : payload.quota_period;
    if (!VALID_PERIODS.has(period)) return json(res, 400, { error: "invalid quota_period" });
    const quotaTokens = owner ? null : posIntOrNull(payload.quota_tokens, "quota_tokens");
    const tps = posIntOrNull(payload.tps, "tps");
    const rpm = owner ? null : (payload.rpm === undefined ? DEFAULT_RPM : posIntOrNull(payload.rpm, "rpm"));
    const models = normModelsArray(payload.allowed_models);
    assertPlanModelsAllowed(models);
    const k = {
      id: randomUUID(), name: String(payload.name || "unnamed").slice(0, 120),
      key_hash: hash, key_prefix: prefix, active: true, created_at: new Date().toISOString(),
      expires_at: payload.expires_at || null,
      quota_tokens: quotaTokens,
      quota_period: period,
      tps, rpm,
      note: payload.note ?? null,
      allowed_models: models ? JSON.stringify(models) : null,
      user_id: owner?.id ?? null,
    };
    insertKey(k);
    return json(res, 201, { id: k.id, name: k.name, key: raw, prefix });
  }

  const km = p.match(/^\/admin\/api\/keys\/([\w-]+)$/);
  if (km) {
    const id = km[1];
    const existing = getKeyById(id);
    if (!existing) return json(res, 404, { error: "key not found" });
    if (method === "PATCH") {
      if (existing.user_id && (payload.quota_tokens !== undefined || payload.quota_period !== undefined || payload.rpm !== undefined)) {
        return json(res, 400, { error: "customer keys share account plan limits and cannot set per-key quota or rpm" });
      }
      const period = payload.quota_period === undefined ? existing.quota_period : payload.quota_period;
      if (!VALID_PERIODS.has(period)) return json(res, 400, { error: "invalid quota_period" });
      const quotaTokens = payload.quota_tokens === undefined ? existing.quota_tokens : posIntOrNull(payload.quota_tokens, "quota_tokens");
      const tps = payload.tps === undefined ? existing.tps : posIntOrNull(payload.tps, "tps");
      const rpm = payload.rpm === undefined ? existing.rpm : posIntOrNull(payload.rpm, "rpm");
      const models = payload.allowed_models === undefined ? undefined : normModelsArray(payload.allowed_models);
      if (models !== undefined) assertPlanModelsAllowed(models);
      updateKey(id, {
        name: payload.name ?? existing.name,
        active: payload.active ?? !!existing.active,
        expires_at: payload.expires_at === undefined ? existing.expires_at : payload.expires_at,
        quota_tokens: quotaTokens,
        quota_period: period,
        tps,
        rpm,
        allowed_models: models === undefined ? existing.allowed_models : (models ? JSON.stringify(models) : null),
        note: payload.note === undefined ? existing.note : payload.note,
      });
      buckets.drop(id); windows.drop(id);
      return json(res, 200, { ok: true });
    }
    if (method === "DELETE") {
      deleteKey(id); buckets.drop(id); windows.drop(id);
      return json(res, 200, { ok: true });
    }
  }

  if (p === "/admin/api/plans" && method === "GET") return json(res, 200, listPlans().map(planView));
  if (p === "/admin/api/plans" && method === "POST") {
    const models = normModelsArray(payload.allowed_models);
    assertPlanModelsAllowed(models);
    const plan = createPlan({
      name: payload.name, allowance: payload.monthly_token_allowance,
      allowedModels: models, rpm: payload.rpm === undefined ? DEFAULT_RPM : payload.rpm,
    });
    return json(res, 201, planView(plan));
  }
  const pm = p.match(/^\/admin\/api\/plans\/([\w-]+)$/);
  if (pm && (method === "PATCH" || method === "DELETE")) {
    const plan = getPlan(pm[1]);
    if (!plan) return json(res, 404, { error: "plan not found" });
    if (method === "DELETE") {
      updatePlan(plan.id, { active: false });
      return json(res, 200, { ok: true });
    }
    const models = payload.allowed_models === undefined ? undefined : normModelsArray(payload.allowed_models);
    if (models !== undefined) assertPlanModelsAllowed(models);
    const updated = updatePlan(plan.id, {
      name: payload.name,
      active: payload.active,
      allowance: payload.monthly_token_allowance,
      allowedModels: models,
      rpm: payload.rpm,
    });
    return json(res, 200, planView(updated));
  }

  if (p === "/admin/api/users" && method === "GET") {
    const users = listUsers(url.searchParams.get("status") || null);
    return json(res, 200, users.map((u) => accountView(u, { roll: u.status === "active" })));
  }

  const um = p.match(/^\/admin\/api\/users\/([\w-]+)$/);
  if (um && method === "GET") {
    const user = getUserById(um[1]);
    if (!user) return json(res, 404, { error: "user not found" });
    return json(res, 200, {
      ...accountView(user, { roll: user.status === "active" }),
      cycles: listUserCycles(user.id, 24).map(cycleView),
      plan_history: listPlanHistory(user.id, 30),
      keys: listUserKeys(user.id).map(safeKey),
    });
  }
  if (um && method === "PATCH") {
    const user = getUserById(um[1]);
    if (!user) return json(res, 404, { error: "user not found" });
    let passwordHash = null;
    if (typeof payload.password === "string" && payload.password.length > 0) {
      if (payload.password.length < 8 || payload.password.length > 200) {
        return json(res, 400, { error: "Password harus 8 sampai 200 karakter." });
      }
      passwordHash = await auth.hashPassword(payload.password);
    }
    const updated = adminUpdateUser(user.id, {
      name: payload.name,
      username: payload.username,
      passwordHash,
    });
    if (passwordHash || payload.revoke_sessions === true) {
      revokeUserSessions(user.id);
    }
    return json(res, 200, { ok: true, ...accountView(updated, { roll: updated.status === "active" }) });
  }

  const ua = p.match(/^\/admin\/api\/users\/([\w-]+)\/(approve|reject|suspend|unsuspend|expire|plan|topup|logout)$/);
  if (ua && method === "POST") {
    const user = getUserById(ua[1]);
    if (!user) return json(res, 404, { error: "user not found" });
    const action = ua[2];
    if (action === "approve") {
      if (!payload.plan_id) return json(res, 400, { error: "plan_id required" });
      const out = approveUser(user.id, payload.plan_id);
      return json(res, 200, { ok: true, ...accountView(out.user) });
    }
    if (action === "reject") {
      setUserStatus(user.id, "rejected");
      return json(res, 200, { ok: true });
    }
    if (action === "suspend") {
      setUserStatus(user.id, "suspended");
      return json(res, 200, { ok: true });
    }
    if (action === "unsuspend") {
      if (!user.anchor_at || !user.current_plan_id) return json(res, 409, { error: "account has no approved cycle to resume" });
      setUserStatus(user.id, "active");
      return json(res, 200, { ok: true });
    }
    if (action === "expire") {
      setUserStatus(user.id, "expired");
      return json(res, 200, { ok: true });
    }
    if (action === "plan") {
      if (!payload.plan_id) return json(res, 400, { error: "plan_id required" });
      if (payload.immediate === true) {
        const out = changePlanNow(user.id, payload.plan_id, { resetUsage: payload.reset_usage === true });
        windows.drop(`acct:${user.id}`);
        return json(res, 200, { ok: true, immediate: true, ...accountView(out.user) });
      }
      const updated = schedulePlan(user.id, payload.plan_id);
      return json(res, 200, { ok: true, immediate: false, next_plan_id: updated.next_plan_id });
    }
    if (action === "topup") {
      const addTokens = Number(payload.tokens);
      if (!Number.isSafeInteger(addTokens) || addTokens < 1 || addTokens > 1_000_000_000) {
        return json(res, 400, { error: "Bonus token harus angka bulat positif." });
      }
      if (user.status !== "active") return json(res, 409, { error: "account is not active" });
      const cycle = ensureCurrentCycle(user);
      if (!cycle) return json(res, 409, { error: "account has no active cycle" });
      topUpCycle(cycle.id, addTokens);
      return json(res, 200, { ok: true, added_tokens: addTokens, ...accountView(user) });
    }
    if (action === "logout") {
      const revoked = revokeUserSessions(user.id);
      return json(res, 200, { ok: true, revoked });
    }
  }

  const uk = p.match(/^\/admin\/api\/users\/([\w-]+)\/keys$/);
  if (uk && method === "GET") {
    const user = getUserById(uk[1]);
    if (!user) return json(res, 404, { error: "user not found" });
    return json(res, 200, listUserKeys(user.id).map(safeKey));
  }
  if (uk && method === "POST") {
    const user = getUserById(uk[1]);
    if (!user) return json(res, 404, { error: "user not found" });
    if (user.status !== "active") return json(res, 409, { error: "account is not active" });
    const { raw, hash, prefix } = auth.mintKey();
    const k = {
      id: randomUUID(), name: String(payload.name || "customer-key").slice(0, 120),
      key_hash: hash, key_prefix: prefix, active: true, created_at: new Date().toISOString(),
      expires_at: null, quota_tokens: null, quota_period: "lifetime",
      tps: null, rpm: null, note: null, allowed_models: null, user_id: user.id,
    };
    insertKey(k);
    return json(res, 201, { id: k.id, name: k.name, key: raw, prefix });
  }

  const ukm = p.match(/^\/admin\/api\/users\/([\w-]+)\/keys\/([\w-]+)$/);
  if (ukm && method === "DELETE") {
    const out = revokeUserKey(ukm[2], ukm[1]);
    if (!out.changes) return json(res, 404, { error: "key not found for this user" });
    buckets.drop(ukm[2]); windows.drop(ukm[2]);
    return json(res, 200, { ok: true });
  }

  if (p === "/admin/api/overview" && method === "GET") {
    const keys = listKeys();
    const series = dailySeries(14);
    const today = new Date().toISOString().slice(0, 10);
    const accounts = listUsers().map((u) => accountView(u, { roll: u.status === "active" }));
    const risk = accounts
      .filter((a) => a.cycle && a.cycle.monthly_token_allowance > 0)
      .map((a) => ({ ...a, pct: Math.min(100, Math.round((a.cycle.total_tokens / a.cycle.monthly_token_allowance) * 100)) }))
      .sort((a, b) => b.pct - a.pct).slice(0, 3);
    return json(res, 200, {
      keys: keys.length,
      active: keys.filter((k) => k.active).length,
      users: accounts.length,
      active_users: accounts.filter((a) => a.user.status === "active").length,
      pending_users: accounts.filter((a) => a.user.status === "pending").length,
      tokens_today: series.find((s) => s.day === today)?.tokens || 0,
      requests_today: series.find((s) => s.day === today)?.requests || 0,
      errors_today: series.find((s) => s.day === today)?.errors || 0,
      series, logs: recentLogs(40), risk,
    });
  }

  return json(res, 404, { error: "not found" });
}

// ── customer API ────────────────────────────────────────────────────────────
function customer(req) {
  const token = auth.userTokenFrom(req);
  if (!token) return null;
  return getSession(token);
}

async function customerApi(req, res, url, s) {
  const p = url.pathname;
  const method = req.method;
  if (method !== "GET" && method !== "HEAD" && !auth.mutationAllowed(req, s.session.csrf_token)) {
    return json(res, 403, { error: "invalid CSRF token or origin" });
  }

  if (p === "/api/me" && method === "GET") {
    const view = accountView(s.user, { roll: s.user.status === "active" });
    return json(res, 200, {
      ...view,
      has_admin_session: Boolean(adminAuthority(req)),
      csrf: s.session.csrf_token,
      keys: listUserKeys(s.user.id).map(safeUserKey),
    });
  }
  if (p === "/api/keys" && method === "GET") return json(res, 200, listUserKeys(s.user.id).map(safeUserKey));

  const parseKeyLimits = (payload, current = {}) => {
    let quotaTokens = current.quota_tokens ?? null;
    if (payload.quota_tokens !== undefined) {
      if (payload.quota_tokens === null || payload.quota_tokens === "") {
        quotaTokens = null;
      } else {
        const qn = Number(payload.quota_tokens);
        if (!Number.isSafeInteger(qn) || qn < 1) return { error: "Batas token harus angka bulat positif." };
        quotaTokens = qn;
      }
    }
    let expiresAt = current.expires_at ?? null;
    if (payload.expires_in_days !== undefined) {
      if (payload.expires_in_days === null || payload.expires_in_days === "") {
        expiresAt = null;
      } else {
        const days = Number(payload.expires_in_days);
        if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
          return { error: "Masa aktif harus 1 sampai 3650 hari." };
        }
        expiresAt = new Date(Date.now() + days * 86400_000).toISOString();
      }
    } else if (payload.expires_at !== undefined) {
      if (payload.expires_at === null || String(payload.expires_at).trim() === "") {
        expiresAt = null;
      } else {
        const rawExp = String(payload.expires_at).trim();
        const iso = /^\d{4}-\d{2}-\d{2}$/.test(rawExp) ? `${rawExp}T23:59:59.999Z` : rawExp;
        const ms = Date.parse(iso);
        if (!Number.isFinite(ms)) return { error: "Tanggal kedaluwarsa tidak valid." };
        expiresAt = new Date(ms).toISOString();
      }
    }
    return { quotaTokens, expiresAt };
  };

  if (p === "/api/keys" && method === "POST") {
    if (s.user.status !== "active") return json(res, 403, { error: statusCopy(s.user.status) || "account is not active" });
    const payload = await readJson(req);
    const limits = parseKeyLimits(payload);
    if (limits.error) return json(res, 400, { error: limits.error });
    const { raw, hash, prefix } = auth.mintKey();
    const k = {
      id: randomUUID(), name: String(payload.name || "my-key").slice(0, 120),
      key_hash: hash, key_prefix: prefix, active: true, created_at: new Date().toISOString(),
      expires_at: limits.expiresAt, quota_tokens: limits.quotaTokens, quota_period: "lifetime",
      tps: null, rpm: null, note: null, allowed_models: null, user_id: s.user.id,
    };
    insertKey(k);
    return json(res, 201, { id: k.id, name: k.name, key: raw, prefix, quota_tokens: limits.quotaTokens, expires_at: limits.expiresAt });
  }

  const krot = p.match(/^\/api\/keys\/([\w-]+)\/rotate$/);
  if (krot && method === "POST") {
    if (s.user.status !== "active") return json(res, 403, { error: statusCopy(s.user.status) || "account is not active" });
    const { raw, hash, prefix } = auth.mintKey();
    const nk = rotateUserKey(krot[1], s.user.id, {
      id: randomUUID(), key_hash: hash, key_prefix: prefix, created_at: new Date().toISOString(),
    });
    if (!nk) return json(res, 404, { error: "key not found" });
    buckets.drop(krot[1]); windows.drop(krot[1]);
    return json(res, 201, {
      id: nk.id, name: nk.name, key: raw, prefix,
      quota_tokens: nk.quota_tokens, expires_at: nk.expires_at,
      rotated_from: krot[1],
    });
  }

  const km = p.match(/^\/api\/keys\/([\w-]+)$/);
  if (km && method === "PATCH") {
    if (s.user.status !== "active") return json(res, 403, { error: statusCopy(s.user.status) || "account is not active" });
    const existing = getKeyById(km[1]);
    if (!existing || existing.user_id !== s.user.id || !existing.active) {
      return json(res, 404, { error: "key not found" });
    }
    const payload = await readJson(req);
    const limits = parseKeyLimits(payload, existing);
    if (limits.error) return json(res, 400, { error: limits.error });
    const nextName = payload.name !== undefined ? String(payload.name || "").trim().slice(0, 120) || existing.name : existing.name;
    updateKey(existing.id, {
      ...existing,
      name: nextName,
      expires_at: limits.expiresAt,
      quota_tokens: limits.quotaTokens,
    });
    return json(res, 200, safeUserKey(getKeyById(existing.id)));
  }
  if (km && method === "DELETE") {
    const out = revokeUserKey(km[1], s.user.id);
    if (!out.changes) return json(res, 404, { error: "key not found" });
    buckets.drop(km[1]); windows.drop(km[1]);
    return json(res, 200, { ok: true });
  }

  if (p === "/api/usage" && method === "GET") {
    return json(res, 200, {
      cycles: listUserCycles(s.user.id, 24).map(cycleView),
      plan_history: listPlanHistory(s.user.id, 30),
      logs: recentLogs(50, s.user.id),
      daily: dailySeries(7, s.user.id),
      models: modelBreakdown(s.user.id),
    });
  }
  if (p === "/api/events" && method === "GET") return streamLiveEvents(req, res, { userId: s.user.id, admin: false });

  if (p === "/api/account/credentials" && method === "POST") {
    const body = await readJson(req);
    const hasPwInput = typeof body.password === "string" && body.password.length > 0;
    if (!s.user.password_hash && !hasPwInput) {
      return json(res, 400, { error: "Password harus 8 sampai 200 karakter." });
    }
    if (s.user.password_hash && hasPwInput) {
      const okOld = await auth.verifyPassword(String(body.current_password || ""), s.user.password_hash);
      if (!okOld) return json(res, 403, { error: "Password lama salah." });
    }
    let passwordHash = null;
    if (hasPwInput) {
      if (body.password.length < 8 || body.password.length > 200) {
        return json(res, 400, { error: "Password harus 8 sampai 200 karakter." });
      }
      passwordHash = await auth.hashPassword(body.password);
    }
    const updated = setUserPasswordCredentials(s.user.id, {
      username: body.username !== undefined ? body.username : null,
      passwordHash,
    });
    return json(res, 200, { ok: true, user: safeUser(updated) });
  }

  if (p === "/api/account/link-google" && method === "POST") {
    if (!auth.googleConfigured()) return json(res, 503, { error: "Google sign-in belum dikonfigurasi." });
    const state = auth.randomToken(32);
    const tx = auth.randomToken(32);
    const nonce = auth.randomToken(32);
    const { verifier, challenge } = auth.pkcePair();
    const c = auth.googleConfig();
    createOAuthTransaction({
      stateHash: hashToken(state), txHash: hashToken(tx), nonce, verifier,
      redirectUri: c.redirectUri, linkUserId: s.user.id,
    });
    res.setHeader("set-cookie", auth.oauthTxCookie(tx));
    return json(res, 200, { url: auth.buildGoogleAuthUrl({ state, nonce, challenge }) });
  }

  if (p === "/api/logout" && method === "POST") {
    revokeSession(auth.userTokenFrom(req));
    res.setHeader("set-cookie", auth.clearUserCookie());
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: "not found" });
}

// ── Live SSE event stream ───────────────────────────────────────────────────
const sseClients = new Map();
function streamLiveEvents(req, res, { userId = null, admin = false } = {}) {
  const scope = admin ? "admin" : `user:${userId}`;
  const limit = admin ? 20 : 5;
  const cur = sseClients.get(scope) || 0;
  if (cur >= limit) return json(res, 429, { error: "too many live streams" });
  sseClients.set(scope, cur + 1);

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const send = (event, data) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send("init", snapshotLive({ userId, admin }));

  const onLive = (evt) => {
    if (!admin && evt.item.user_id !== userId) return;
    send(evt.type, sanitizeLiveFor(evt.item, admin));
  };
  liveBus.on("live", onLive);
  const ping = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(": ping\n\n");
  }, 25_000);
  ping.unref();

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(ping);
    liveBus.off("live", onLive);
    const n = (sseClients.get(scope) || 1) - 1;
    if (n > 0) sseClients.set(scope, n); else sseClients.delete(scope);
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
}

// ── OAuth ───────────────────────────────────────────────────────────────────
function redirect(res, location, cookies = []) {
  if (cookies.length) res.setHeader("set-cookie", cookies);
  res.writeHead(302, { location });
  res.end();
}

// ── routing ─────────────────────────────────────────────────────────────────
const server = createServer(async (req, res) => {
  try {
    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      return json(res, 400, { error: "invalid request URI" });
    }
    const p = url.pathname;
    if (p === "/admin/login" && req.method === "POST") {
      if (!auth.sameOrigin(req)) return json(res, 403, { error: "cross-site request blocked" });
      const ip = clientIp(req, TRUSTED_PROXIES);
      const rl = loginWindows.hit(`login:${ip}`, ADMIN_LOGIN_RPM);
      if (!rl.ok) {
        return json(res, 429, { error: "too many login attempts" },
          { "retry-after": String(rl.retryAfter), "x-ratelimit-limit": String(ADMIN_LOGIN_RPM) });
      }
      let c = {};
      try { c = await readJson(req); } catch { /* generic 401 */ }
      if (!(await auth.checkAdminLogin(c.user || "", c.pass || ""))) {
        const dbUser = c.user ? getUserByUsername(String(c.user).trim().toLowerCase()) : null;
        const okDb = dbUser?.password_hash
          ? await auth.verifyPassword(String(c.pass || ""), dbUser.password_hash)
          : false;
        if (!dbUser || dbUser.is_admin !== 1 || ADMIN_DENIED_STATUS.has(dbUser.status) || !okDb) {
          return json(res, 401, { error: "wrong username or password" });
        }
        const sess = createSession(dbUser.id);
        const cookies = [auth.adminUserCookie(sess.token)];
        if (!customer(req)) cookies.push(auth.userCookie(sess.token));
        res.setHeader("set-cookie", cookies);
        return json(res, 200, { ok: true, csrf: sess.csrf });
      }
      const sess = auth.issueSession();
      const cookies = [auth.sessionCookie(sess.token)];
      if (!customer(req)) {
        const admins = listUsers().filter((u) => u.is_admin === 1 && !ADMIN_DENIED_STATUS.has(u.status));
        if (admins.length === 1) {
          cookies.push(auth.userCookie(createSession(admins[0].id).token));
        }
      }
      res.setHeader("set-cookie", cookies);
      return json(res, 200, { ok: true, csrf: sess.csrf });
    }
    if (p === "/admin/logout") {
      if (req.method !== "GET" && req.method !== "POST") {
        res.setHeader("allow", "GET, POST");
        return json(res, 405, { error: "method not allowed" });
      }
      const authority = adminAuthority(req);
      if (req.method === "POST") {
        if (!authority || !auth.mutationAllowed(req, authority.csrf)) {
          return json(res, 403, { error: "invalid CSRF token or origin" });
        }
      } else if (!auth.safeGetRequest(req)) {
        return json(res, 403, { error: "cross-site logout blocked" });
      }
      // Revoke any valid presented Google session after an authorized logout,
      // including GET logout and requests with both admin and Google cookies.
      for (const token of [auth.adminUserTokenFrom(req), auth.userTokenFrom(req)]) {
        if (token && getSession(token)) revokeSession(token);
      }
      res.setHeader("set-cookie", [...auth.clearCookie(), auth.clearAdminUserCookie(), auth.clearUserCookie()]);
      res.writeHead(302, { location: "/admin" }); return res.end();
    }

    if (p === "/auth/register" && req.method === "POST") {
      if (!auth.sameOrigin(req)) return json(res, 403, { error: "cross-site request blocked" });
      const ip = clientIp(req, TRUSTED_PROXIES);
      const rl = loginWindows.hit(`register:${ip}`, ADMIN_LOGIN_RPM);
      if (!rl.ok) {
        return json(res, 429, { error: "Terlalu banyak percobaan daftar, tunggu bentar ya." },
          { "retry-after": String(rl.retryAfter), "x-ratelimit-limit": String(ADMIN_LOGIN_RPM) });
      }
      const body = await readJson(req);
      const username = normalizeUsername(body.username);
      const password = typeof body.password === "string" ? body.password : "";
      if (password.length < 8 || password.length > 200) {
        return json(res, 400, { error: "Password harus 8 sampai 200 karakter." });
      }
      const passwordHash = await auth.hashPassword(password);
      const user = createPasswordUser({ username, passwordHash, name: body.name ?? null });
      const sess = createSession(user.id);
      res.setHeader("set-cookie", auth.userCookie(sess.token));
      return json(res, 201, { ok: true, user: safeUser(user), csrf: sess.csrf });
    }

    if (p === "/auth/login" && req.method === "POST") {
      if (!auth.sameOrigin(req)) return json(res, 403, { error: "cross-site request blocked" });
      const ip = clientIp(req, TRUSTED_PROXIES);
      const rl = loginWindows.hit(`userlogin:${ip}`, ADMIN_LOGIN_RPM);
      if (!rl.ok) {
        return json(res, 429, { error: "Terlalu banyak percobaan login, tunggu bentar ya." },
          { "retry-after": String(rl.retryAfter), "x-ratelimit-limit": String(ADMIN_LOGIN_RPM) });
      }
      const body = await readJson(req);
      const username = String(body.username || "").trim().toLowerCase();
      const password = typeof body.password === "string" ? body.password : "";
      const user = username ? getUserByUsername(username) : null;
      const dummyHash = await DUMMY_USER_HASH_PROMISE;
      const verified = await auth.verifyPassword(password, user?.password_hash || dummyHash);
      if (!user || !user.password_hash || !verified) {
        return json(res, 401, { error: "Username atau password salah." });
      }
      const sess = createSession(user.id);
      const cookies = [auth.userCookie(sess.token)];
      if (user.is_admin === 1 && !ADMIN_DENIED_STATUS.has(user.status)) {
        cookies.unshift(auth.adminUserCookie(sess.token));
      }
      res.setHeader("set-cookie", cookies);
      return json(res, 200, { ok: true, user: safeUser(user), csrf: sess.csrf });
    }

    if (p === "/auth/google/start" && req.method === "GET") {
      if (!auth.googleConfigured()) return json(res, 503, { error: "Google sign-in is not configured." });
      const state = auth.randomToken(32);
      const tx = auth.randomToken(32);
      const nonce = auth.randomToken(32);
      const { verifier, challenge } = auth.pkcePair();
      const c = auth.googleConfig();
      createOAuthTransaction({
        stateHash: hashToken(state), txHash: hashToken(tx), nonce, verifier,
        redirectUri: c.redirectUri,
      });
      return redirect(res, auth.buildGoogleAuthUrl({ state, nonce, challenge }), [auth.oauthTxCookie(tx)]);
    }

    if (p === "/auth/google/callback" && req.method === "GET") {
      const oauthError = url.searchParams.get("error");
      if (oauthError) return redirect(res, "/portal?auth_error=signin_cancelled");
      const state = url.searchParams.get("state") || "";
      const code = url.searchParams.get("code") || "";
      if (!state || !code) return json(res, 400, { error: "missing OAuth state or code" });
      const row = takeOAuthTransaction(hashToken(state));
      const tx = auth.oauthTxFrom(req);
      if (!row || row.expired || !tx || !auth.safeEqual(hashToken(tx), row.tx_hash)) {
        return json(res, 400, { error: "invalid or expired OAuth transaction" });
      }
      try {
        const tokens = await auth.exchangeGoogleCode({ code, verifier: row.pkce_verifier });
        const c = auth.googleConfig();
        const claims = await auth.verifyIdTokenWithJwks(tokens.id_token, {
          issuer: c.issuer, clientId: c.clientId, nonce: row.nonce, jwksUrl: c.jwksUrl,
        });
        if (row.link_user_id) {
          const current = customer(req);
          const clearOauth = [auth.clearOauthTxCookie(), ...auth.clearOauthNextCookies()];
          if (!current || current.user.id !== row.link_user_id) {
            return redirect(res, "/portal?auth_error=link_session_mismatch", clearOauth);
          }
          linkGoogleToUser(row.link_user_id, {
            sub: claims.sub, email: claims.email, emailVerified: claims.email_verified === true,
            name: claims.name ?? null, picture: claims.picture ?? null,
            now: new Date().toISOString(),
          });
          return redirect(res, "/portal?linked=google", clearOauth);
        }
        const user = upsertGoogleUser({
          sub: claims.sub, email: claims.email, emailVerified: claims.email_verified === true,
          name: claims.name ?? null, picture: claims.picture ?? null,
          now: new Date().toISOString(),
        });
        const sess = createSession(user.id);
        const wantAdmin = auth.oauthNextFrom(req) === "/admin";
        const adminAllowed = user.is_admin === 1 && !ADMIN_DENIED_STATUS.has(user.status);
        const existingCustomer = customer(req);
        const cookies = [auth.clearOauthTxCookie(), ...auth.clearOauthNextCookies()];
        let dest = "/portal";
        if (wantAdmin) {
          if (adminAllowed) {
            cookies.unshift(auth.adminUserCookie(sess.token));
            if (!existingCustomer) cookies.unshift(auth.userCookie(sess.token));
            dest = "/admin";
          } else {
            if (!existingCustomer) cookies.unshift(auth.userCookie(sess.token));
            dest = "/portal?auth_error=admin_required";
          }
        } else if (adminAllowed) {
          cookies.unshift(auth.adminUserCookie(sess.token), auth.userCookie(sess.token));
          dest = "/admin";
        } else {
          cookies.unshift(auth.userCookie(sess.token));
        }
        return redirect(res, dest, cookies);
      } catch (err) {
        if (err?.code === "GOOGLE_LINK_CONFLICT") {
          return redirect(res, "/portal?auth_error=google_already_linked", [auth.clearOauthTxCookie(), ...auth.clearOauthNextCookies()]);
        }
        if (err?.code === "EMAIL_CONFLICT") {
          return redirect(res, "/portal?auth_error=email_conflict", [auth.clearOauthTxCookie(), ...auth.clearOauthNextCookies()]);
        }
        console.error("[oauth]", err.message);
        return redirect(res, "/portal?auth_error=signin_failed", [auth.clearOauthTxCookie(), ...auth.clearOauthNextCookies()]);
      }
    }

    if (p === "/admin" || p === "/admin/") return serveStatic(req, res, "index.html", "text/html; charset=utf-8");
    if (p === "/" || p === "/portal" || p === "/portal/") return serveStatic(req, res, "portal.html", "text/html; charset=utf-8");
    if (p === "/app.css") return serveStatic(req, res, "app.css", "text/css; charset=utf-8");
    if (p === "/prism.js") return serveStatic(req, res, "prism.js", "application/javascript; charset=utf-8");
    if (p === "/favicon.svg" || p === "/favicon.ico") return serveStatic(req, res, "favicon.svg", "image/svg+xml; charset=utf-8", "public, max-age=3600");

    if (p.startsWith("/admin/api/")) {
      const authority = adminAuthority(req);
      if (!authority) return json(res, 401, { error: "not signed in" });
      return await adminApi(req, res, url, authority);
    }

    if (p === "/status" || p === "/status/") return serveStatic(req, res, "status.html", "text/html; charset=utf-8");
    if (p === "/api/status" && (req.method === "GET" || req.method === "HEAD")) {
      const t0 = Date.now();
      const up = await fetchUpstreamModels({ force: false, staleOk: true });
      const upMs = Date.now() - t0;
      const upstreamOk = up.length > 0;
      return json(res, 200, {
        ok: upstreamOk,
        gateway: "up",
        upstream: upstreamOk ? "up" : "degraded",
        upstream_latency_ms: upMs,
        stats_24h: statusSummary24h(),
        checked_at: new Date().toISOString(),
      });
    }

    if (p.startsWith("/api/")) {
      const s = customer(req);
      if (!s) return json(res, 401, { error: "not signed in" });
      return await customerApi(req, res, url, s);
    }

    if (p === "/health") return json(res, 200, { ok: true });

    // ── proxy hot path ──
    if (p.startsWith("/v1/")) {
      if (/(?:%2e|\\|\.\.)/i.test(req.url || "")) {
        return oaiError(res, 400, "Invalid request path.", "invalid_request_error");
      }
      const authed = await authorize(req);
      if (authed.error) {
        const { status, message, headers } = authed.error;
        return oaiError(res, status, message, status === 429 ? "rate_limit_error" : "invalid_request_error", headers || {});
      }

      if (p === "/v1/models" && (req.method === "GET" || req.method === "HEAD")) {
        const gate = prepareGate(authed.key);
        if (gate.error) {
          const { status, message, headers } = gate.error;
          return oaiError(res, status, message, "invalid_request_error", headers || {});
        }
        const ids = await (MASTER_SET
          ? Promise.race([
              fetchUpstreamModels({ staleOk: true }),
              new Promise((r) => setTimeout(() => r(null), 2500)),
            ])
          : fetchUpstreamModels({ staleOk: true }));
        const hasUpstream = Array.isArray(ids) && ids.length > 0;
        let data;
        if (hasUpstream && Array.isArray(upstreamModelsCache.rawData) && upstreamModelsCache.rawData.length) {
          data = upstreamModelsCache.rawData.map((m) => ({ ...m }));
        } else if (hasUpstream) {
          data = ids.map((id) => ({ id, object: "model", owned_by: "9router" }));
        } else if (MASTER_SET) {
          data = [...MASTER_ALLOWED].map((id) => ({ id, object: "model", owned_by: "9router" }));
        } else {
          return oaiError(res, 502, "Could not reach the model catalogue.", "upstream_error");
        }
        if (gate.allow) data = data.filter((m) => gate.allow.has(m.id));
        const seen = new Set(data.map((m) => m.id));
        for (const a of visibleAliasesFor(gate.allow)) {
          if (!seen.has(a.alias)) {
            data.push({ id: a.alias, object: "model", owned_by: "9rkeys-alias", alias_for: a.target });
            seen.add(a.alias);
          }
        }
        data.sort((a, b) => String(a.id).localeCompare(String(b.id)));
        return json(res, 200, { object: "list", data });
      }

      let bodyBuf;
      try {
        bodyBuf = await readBody(req);
      } catch {
        return oaiError(res, 400, "Could not read the request body.", "invalid_request_error");
      }

      let parsed = {};
      try { parsed = JSON.parse(bodyBuf.toString("utf8") || "{}"); } catch {
        if (bodyBuf.length) return oaiError(res, 400, "Request body is not valid JSON.", "invalid_request_error");
      }
      const hasModel = parsed && Object.hasOwn(parsed, "model");
      const model = parsed?.model;

      // Fail closed: model-bearing requests may only use supported routes, and
      // supported routes may not omit the model.
      if (hasModel && !SUPPORTED_MODEL_ROUTES.has(p)) {
        return oaiError(res, 403, `Unsupported model-bearing route: ${p}`, "permission_error");
      }
      if (SUPPORTED_MODEL_ROUTES.has(p) && (typeof model !== "string" || !model.trim())) {
        return oaiError(res, 400, "Missing model.", "invalid_request_error");
      }

      const prepared = prepareGate(authed.key);
      if (prepared.error) {
        const { status, message, headers } = prepared.error;
        return oaiError(res, status, message, "invalid_request_error", headers || {});
      }
      const requestedModel = typeof model === "string" ? model.trim() : model;
      const resolved = typeof requestedModel === "string"
        ? resolveModelAlias(requestedModel)
        : { requested: requestedModel, target: requestedModel, aliased: false };
      if (typeof requestedModel === "string") {
        const allowedByGate = !prepared.allow || prepared.allow.has(resolved.target) || prepared.allow.has(requestedModel);
        const allowedByMaster = !MASTER_SET || MASTER_SET.has(resolved.target);
        if (!allowedByGate || !allowedByMaster) {
          return oaiError(res, 403, `This API key is not allowed to use model "${model}".`, "permission_error",
            prepared.allow ? { "x-allowed-models": [...prepared.allow].join(",") } : {});
        }
      }

      let bodyDirty = false;
      if (resolved.aliased && typeof resolved.target === "string") {
        parsed.model = resolved.target;
        bodyDirty = true;
      }

      let estimate;
      try {
        estimate = estimateRequest(parsed, p, {
          defaultOutputTokens: DEFAULT_OUTPUT_TOKEN_BOUND,
          maxOutputTokens: MAX_OUTPUT_TOKEN_BOUND,
        });
      } catch (err) {
        return oaiError(res, err.status || 400, err.message, "invalid_request_error");
      }
      if (estimate.outputInjected) {
        parsed[estimate.outputField] = estimate.outputValue;
        bodyDirty = true;
      }
      const sysInjected = injectSystemMessage(parsed);
      if (sysInjected.changed) {
        parsed = sysInjected.obj;
        bodyDirty = true;
      }
      if (bodyDirty) {
        bodyBuf = Buffer.from(JSON.stringify(parsed), "utf8");
      }

      const gate = admit(prepared, estimate);
      if (gate.error) {
        const { status, message, headers } = gate.error;
        return oaiError(res, status, message, status === 429 ? "rate_limit_error" : "invalid_request_error", headers || {});
      }
      const held = gate.reservedTokens || 0;
      gate.parsedBody = parsed;
      gate.upstreamPath = p + url.search;
      gate.requestedModel = typeof requestedModel === "string" ? requestedModel : null;
      gate.userEmail = prepared.user?.email ?? null;

      try {
        const out = await proxyRequest(req, res, gate, bodyBuf);
        const usedNow = out?.usage?.total_tokens || 0;
        learnCost(gate.owner, usedNow);
        if (alerts.configured()) {
          const freshCycle = gate.userId ? getLatestCycle(gate.userId) : null;
          alerts.check({
            userId: gate.userId ?? null,
            userEmail: gate.userEmail ?? null,
            cycle: freshCycle ?? gate.cycle ?? null,
            totalTokens: freshCycle ? freshCycle.total_tokens : null,
            status: out?.status ?? 200,
            model: gate.requestedModel || parsed?.model || null,
          });
        }
      } catch (err) {
        if (!res.headersSent) oaiError(res, 500, "gateway error", "server_error");
        else res.end();
      } finally {
        // the one and only reservation release for the proxy path
        if (held) release(gate.owner, held);
      }
      return;
    }

    if (p === "/dashboard") return redirect(res, "/admin");

    return json(res, 404, { error: "not found" });
  } catch (err) {
    if (err?.status === 413) return oaiError(res, 413, "request body too large");
    if (err?.status && err.status < 500) return json(res, err.status, { error: err.message });
    console.error("[gateway]", err);
    if (!res.headersSent) return oaiError(res, 500, "internal gateway error", "server_error");
    res.end();
  }
});

// retention: once at boot, then daily. No cron needed, no deps.
const RETENTION_DAYS = Number(process.env.LOG_RETENTION_DAYS || 90);
const runPrune = () => {
  try {
    const n = pruneLog(RETENTION_DAYS);
    const o = pruneOAuthTransactions();
    if (n || o) console.log(`[retention] pruned ${n} logs, ${o} oauth transactions`);
  } catch (e) { console.error("[retention]", e.message); }
};
runPrune();
setInterval(runPrune, 24 * 3600_000).unref?.();

server.listen(PORT, process.env.BIND || "0.0.0.0", () => {
  console.log(`9rkeys-gateway on http://${process.env.BIND || "0.0.0.0"}:${PORT}`);
  console.log(`  upstream: ${process.env.UPSTREAM_URL || "http://127.0.0.1:20128"}`);
  fetchUpstreamModels().catch(() => {});
});
