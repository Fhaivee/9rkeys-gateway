// server.mjs — 9rkeys-gateway. OpenAI-compatible proxy in front of 9router,
// plus an admin dashboard with per-key quota and TPS enforcement.
//
//   node src/server.mjs
//
// Hot path: /v1/* → validate key → quota → rate limit → proxy → account.
// Admin:    /admin/*  (session cookie)

import { createServer } from "node:http";
import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { getKeyByHash, listKeys, getKeyById, insertKey, updateKey, deleteKey,
         usageFor, periodKey, recentLogs, dailySeries, allowedSet, pruneLog } from "./db.mjs";
import { buckets, windows } from "./ratelimit.mjs";
import { proxyRequest, reserved, reserve, release } from "./proxy.mjs";
import * as auth from "./auth.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 9100);
mkdirSync(join(HERE, "..", "data"), { recursive: true });

const MAX_BODY = Number(process.env.MAX_BODY_BYTES || 32 * 1024 * 1024);

// The master key's own whitelist, mirrored here so /v1/models can be filtered and
// so a key can never be granted something the master key cannot reach anyway.
// Empty/unset = no ceiling imposed by the gateway (9router still enforces its own).
// 9router/the commandcode upstream injects a ~7.4k-token coding-agent system
// prompt whenever the request has no system message of its own (measured:
// prompt_tokens 7596 with none, 32 with any). That bill lands on the customer's
// quota. Unless disabled, add a minimal system message so the injection is
// suppressed and the customer pays only for what they sent.
const INJECT_SYSTEM = (process.env.INJECT_SYSTEM_PROMPT || "on").toLowerCase() !== "off";
const MINIMAL_SYSTEM_PROMPT = process.env.MINIMAL_SYSTEM_PROMPT || "You are a helpful assistant.";

// returns a Buffer, rewritten only when a system message was actually added
function ensureSystemMessage(bodyBuf) {
  if (!INJECT_SYSTEM || !bodyBuf?.length) return bodyBuf;
  let j;
  try { j = JSON.parse(bodyBuf.toString("utf8")); } catch { return bodyBuf; }
  if (!j || typeof j !== "object") return bodyBuf;
  const msgs = Array.isArray(j.messages) ? j.messages : null;
  if (!msgs) return bodyBuf;                       // /v1/completions uses `prompt`
  if (msgs.some((m) => m && (m.role === "system" || m.role === "developer"))) return bodyBuf;
  j.messages = [{ role: "system", content: MINIMAL_SYSTEM_PROMPT }, ...msgs];
  return Buffer.from(JSON.stringify(j), "utf8");
}

const MASTER_ALLOWED = new Set(
  (process.env.MASTER_ALLOWED_MODELS || "").split(",").map((m) => m.trim()).filter(Boolean),
);

// Reserved tokens held while a request is in flight. Before the system-prompt
// fix this had to be 8000 because the upstream injected a ~7.4k agent prompt into
// every call; now a typical request is a few hundred tokens.
const QUOTA_RESERVE_FLOOR = Number(process.env.QUOTA_RESERVE_FLOOR || 500);
const avgCost = new Map(); // keyId -> observed tokens per request
const learnCost = (id, total) => {
  if (!total) return;
  const prev = avgCost.get(id) || 0;
  avgCost.set(id, prev ? Math.round(prev * 0.7 + total * 0.3) : total);
};

// effective allowed set for a key: its own list intersected with the master ceiling.
// null = unrestricted (subject only to the master ceiling).
function effectiveModels(key) {
  const own = allowedSet(key);
  if (!own) return MASTER_ALLOWED.size ? MASTER_ALLOWED : null;
  if (!MASTER_ALLOWED.size) return own;
  return new Set([...own].filter((m) => MASTER_ALLOWED.has(m)));
}

// ── helpers ─────────────────────────────────────────────────────────────────
const json = (res, status, obj, extra = {}) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), ...extra });
  res.end(body);
};

// OpenAI-shaped error, so any SDK surfaces it correctly
const oaiError = (res, status, message, type = "invalid_request_error", extra = {}) =>
  json(res, status, { error: { message, type, param: null, code: null } }, extra);

// accepts ["a","b"] or "a, b" or null/[] -> JSON string for the DB, or null
const normModels = (v) => {
  if (v == null) return null;
  const arr = Array.isArray(v) ? v : String(v).split(",");
  const clean = [...new Set(arr.map((x) => String(x).trim()).filter(Boolean))];
  return clean.length ? JSON.stringify(clean) : null;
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

// ── gateway auth + gates ────────────────────────────────────────────────────
async function authorize(req) {
  const h = req.headers.authorization || "";
  const raw = h.startsWith("Bearer ") ? h.slice(7).trim() : (req.headers["x-api-key"] || "").trim();
  if (!raw) return { error: { status: 401, message: "Missing API key. Pass it as 'Authorization: Bearer sk-gw-…'" } };

  const key = getKeyByHash(auth.hashKey(raw));
  if (!key) return { error: { status: 401, message: "Invalid API key." } };
  if (!key.active) return { error: { status: 403, message: "This API key is disabled." } };
  if (key.expires_at && Date.parse(key.expires_at) < Date.now())
    return { error: { status: 403, message: "This API key has expired." } };

  // RPM first: cheapest gate
  const rpm = windows.hit(key.id, key.rpm);
  if (!rpm.ok) return { error: { status: 429, message: `Rate limit reached: ${key.rpm} requests/minute.`,
    headers: { "retry-after": String(rpm.retryAfter), "x-ratelimit-limit": String(key.rpm), "x-ratelimit-remaining": "0" } } };

  // Hard quota, checked AND reserved in one synchronous step. The reservation is
  // what makes it correct: checking alone let N concurrent callers all read the same
  // stored total before any of them wrote (measured: 5 parallel on a 1,000-token key
  // burned 38,285 tokens, every one HTTP 200).
  //
  // The cost of a request cannot be known before the upstream answers — 9router
  // injects a system prompt, so a 2-token client message still bills ~7.6k prompt
  // tokens. We therefore reserve max(body estimate, per-key observed average,
  // QUOTA_RESERVE_FLOOR) and correct it on completion.
  if (key.quota_tokens) {
    const u = usageFor(key.id, periodKey(key.quota_period));
    const hold = Math.max(reserved(key.id), 0);
    if (u.total_tokens + hold >= key.quota_tokens) {
      return { error: { status: 429,
        message: `Token quota exhausted: ${u.total_tokens}/${key.quota_tokens} tokens used (${key.quota_period}).`,
        headers: { "x-quota-limit": String(key.quota_tokens), "x-quota-used": String(u.total_tokens) } } };
    }
    const est = Math.max(QUOTA_RESERVE_FLOOR, avgCost.get(key.id) || 0);
    if (u.total_tokens + hold + est > key.quota_tokens) {
      // this one request alone would blow the cap; refuse rather than overshoot
      return { error: { status: 429,
        message: `Token quota would be exceeded by this request (${u.total_tokens + hold + est}/${key.quota_tokens} projected).`,
        headers: { "x-quota-limit": String(key.quota_tokens), "x-quota-used": String(u.total_tokens) } } };
    }
    reserve(key.id, est);
    return { key, reservedTokens: est };
  }
  if (key.tps && !buckets.take(key.id, key.tps, 1).ok) {
    return { error: { status: 429, message: `Rate limit reached: ${key.tps} tokens/second.`,
      headers: { "retry-after": "1", "x-ratelimit-remaining": "0" } } };
  }
  return { key, rpmRemaining: rpm.remaining };
}

// ── admin API ───────────────────────────────────────────────────────────────
async function adminApi(req, res, url) {
  const p = url.pathname;
  const body = req.method === "POST" || req.method === "PATCH" ? await readBody(req) : null;
  const payload = body && body.length ? JSON.parse(body.toString("utf8") || "{}") : {};

  if (p === "/admin/api/keys" && req.method === "GET") {
    return json(res, 200, listKeys().map((k) => {
      const u = usageFor(k.id, periodKey(k.quota_period));
      return {
        id: k.id, name: k.name, prefix: k.key_prefix, active: !!k.active,
        created_at: k.created_at, expires_at: k.expires_at,
        quota_tokens: k.quota_tokens, quota_period: k.quota_period,
        tps: k.tps, rpm: k.rpm, note: k.note,
        allowed_models: k.allowed_models ? JSON.parse(k.allowed_models) : null,
        used_tokens: u.total_tokens, used_input: u.input_tokens, used_output: u.output_tokens,
        used_requests: u.requests,
        pct: k.quota_tokens ? Math.min(100, Math.round((u.total_tokens / k.quota_tokens) * 100)) : null,
      };
    }));
  }

  if (p === "/admin/api/keys" && req.method === "POST") {
    const { raw, hash, prefix } = auth.mintKey();
    const k = {
      id: randomUUID(), name: payload.name || "unnamed", key_hash: hash, key_prefix: prefix,
      active: true, created_at: new Date().toISOString(),
      expires_at: payload.expires_at || null,
      quota_tokens: payload.quota_tokens ?? null,
      quota_period: payload.quota_period || "lifetime",
      tps: payload.tps ?? null, rpm: payload.rpm ?? null, note: payload.note ?? null,
      allowed_models: normModels(payload.allowed_models),
    };
    insertKey(k);
    // the only time the plaintext key is ever returned
    return json(res, 201, { id: k.id, name: k.name, key: raw, prefix });
  }

  const m = p.match(/^\/admin\/api\/keys\/([\w-]+)$/);
  if (m) {
    const id = m[1];
    const existing = getKeyById(id);
    if (!existing) return json(res, 404, { error: "key not found" });
    if (req.method === "PATCH") {
      updateKey(id, {
        name: payload.name ?? existing.name,
        active: payload.active ?? !!existing.active,
        expires_at: payload.expires_at === undefined ? existing.expires_at : payload.expires_at,
        quota_tokens: payload.quota_tokens === undefined ? existing.quota_tokens : payload.quota_tokens,
        quota_period: payload.quota_period ?? existing.quota_period,
        tps: payload.tps === undefined ? existing.tps : payload.tps,
        rpm: payload.rpm === undefined ? existing.rpm : payload.rpm,
        allowed_models: payload.allowed_models === undefined
          ? existing.allowed_models : normModels(payload.allowed_models),
        note: payload.note === undefined ? existing.note : payload.note,
      });
      buckets.drop(id); windows.drop(id); // limits apply immediately, no restart
      return json(res, 200, { ok: true });
    }
    if (req.method === "DELETE") {
      deleteKey(id); buckets.drop(id); windows.drop(id);
      return json(res, 200, { ok: true });
    }
  }

  if (p === "/admin/api/meta") {
    return json(res, 200, { master_allowed: [...MASTER_ALLOWED] });
  }

  if (p === "/admin/api/overview") {
    const keys = listKeys();
    const rows = recentLogs(40);
    const series = dailySeries(14);
    return json(res, 200, {
      keys: keys.length,
      active: keys.filter((k) => k.active).length,
      tokens_today: series.find((s) => s.day === new Date().toISOString().slice(0, 10))?.tokens || 0,
      requests_today: series.find((s) => s.day === new Date().toISOString().slice(0, 10))?.requests || 0,
      errors_today: series.find((s) => s.day === new Date().toISOString().slice(0, 10))?.errors || 0,
      series, logs: rows,
    });
  }

  return json(res, 404, { error: "not found" });
}

// ── routing ─────────────────────────────────────────────────────────────────
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const p = url.pathname;

  try {
    // login / logout
    if (p === "/admin/login" && req.method === "POST") {
      const body = await readBody(req);
      let c = {};
      try { c = JSON.parse(body.toString() || "{}"); } catch { }
      if (!auth.checkAdminLogin(c.user || "", c.pass || "")) {
        return json(res, 401, { error: "wrong username or password" });
      }
      res.setHeader("set-cookie", auth.sessionCookie(auth.issueSession()));
      return json(res, 200, { ok: true });
    }
    if (p === "/admin/logout") {
      res.setHeader("set-cookie", auth.clearCookie());
      res.writeHead(302, { location: "/admin" }); return res.end();
    }

    // dashboard page (public shell; data behind the session)
    if (p === "/" || p === "/admin") {
      const page = readFileSync(join(HERE, "..", "public", "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": page.length });
      return res.end(page);
    }

    if (p.startsWith("/admin/api/")) {
      if (!auth.readSession(req.headers.cookie)) return json(res, 401, { error: "not signed in" });
      return await adminApi(req, res, url);
    }

    // deliberately no upstream details: this endpoint is unauthenticated
    if (p === "/health") return json(res, 200, { ok: true });

    // ── the proxy hot path ──
    if (p.startsWith("/v1/")) {
      const gate = await authorize(req);
      if (gate.error) {
        const { status, message, headers } = gate.error;
        return oaiError(res, status, message, status === 429 ? "rate_limit_error" : "invalid_request_error", headers || {});
      }
      const allow = effectiveModels(gate.key);

      // GET /v1/models: proxy upstream, then filter so a client only ever sees
      // what THIS key may actually call.
      if (p === "/v1/models" && (req.method === "GET" || req.method === "HEAD")) {
        release(gate.key.id, gate.reservedTokens || 0);   // catalogue call consumes nothing
        try {
          const up = await fetch((process.env.UPSTREAM_URL || "http://127.0.0.1:20128").replace(/\/$/, "") + "/v1/models", {
            headers: { authorization: `Bearer ${process.env.NINE_ROUTER_KEY || ""}` },
            signal: AbortSignal.timeout(30_000),
          });
          const j = await up.json();
          if (Array.isArray(j?.data)) {
            if (allow) j.data = j.data.filter((m) => allow.has(m.id));
            j.data.sort((a, b) => String(a.id).localeCompare(String(b.id)));
          }
          return json(res, up.status, j);
        } catch (err) {
          return oaiError(res, 502, "Could not reach the model catalogue.", "upstream_error");
        }
      }

      let bodyBuf;
      try {
        bodyBuf = await readBody(req);
      } catch (err) {
        release(gate.key.id, gate.reservedTokens || 0);
        return oaiError(res, 400, "Could not read the request body.", "invalid_request_error");
      }

      // suppress the upstream's injected agent prompt (see ensureSystemMessage)
      bodyBuf = ensureSystemMessage(bodyBuf);

      // Layer-2 model whitelist. Reject before touching 9router.
      if (allow && /^\/v1\/(chat\/completions|completions|responses|embeddings)$/.test(p)) {
        let m = null;
        try { m = JSON.parse(bodyBuf.toString("utf8") || "{}")?.model ?? null; } catch { /* */ }
        if (m && !allow.has(m)) {
          release(gate.key.id, gate.reservedTokens || 0);
          return oaiError(res, 403,
            `This API key is not allowed to use model "${m}".`, "permission_error",
            { "x-allowed-models": [...allow].join(",") });
        }
      }

      // the gate already reserved (see authorize); pass that through so the
      // completion path can settle it against real usage
      const est = gate.reservedTokens || 1;
      try {
        const out = await proxyRequest(req, res, gate.key, bodyBuf, est);
        learnCost(gate.key.id, out?.usage?.total_tokens || 0);
      } catch (err) {
        if (!res.headersSent) oaiError(res, 500, `gateway error: ${err.message}`, "server_error");
        else res.end();
      } finally {
        // the one and only place a quota reservation is returned for the proxy path
        release(gate.key.id, est);
      }
      return;
    }

    return json(res, 404, { error: "not found" });
  } catch (err) {
    if (err?.status === 413) return oaiError(res, 413, "request body too large");
    console.error("[gateway]", err);
    if (!res.headersSent) return oaiError(res, 500, "internal gateway error", "server_error");
    res.end();
  }
});

// request_log retention: once at boot, then daily. No cron needed, no deps.
const RETENTION_DAYS = Number(process.env.LOG_RETENTION_DAYS || 90);
const runPrune = () => {
  try {
    const n = pruneLog(RETENTION_DAYS);
    if (n) console.log(`[retention] pruned ${n} request_log rows older than ${RETENTION_DAYS}d`);
  } catch (e) { console.error("[retention]", e.message); }
};
runPrune();
setInterval(runPrune, 24 * 3600_000).unref?.();

server.listen(PORT, process.env.BIND || "0.0.0.0", () => {
  console.log(`9rkeys-gateway on http://${process.env.BIND || "0.0.0.0"}:${PORT}`);
  console.log(`  upstream: ${process.env.UPSTREAM_URL || "http://127.0.0.1:20128"}`);
});
