// Test helpers: isolated mock upstream, local mock OIDC issuer, gateway process,
// cookie jars and a tiny request client. No real Google account or network.
import { createServer } from "node:http";
import { generateKeyPairSync, sign, createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return {}; }
}

export async function startMockUpstream({ host = "127.0.0.1" } = {}) {
  const state = {
    prompt_tokens: 100, completion_tokens: 500, total_tokens: 600,
    status: 200, delay_ms: 0, stream_chunks: 4, stream_delay_ms: 10,
    omit_usage: false, calls: 0, last_auth: null, last_body: null, last_path: null,
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/control") {
      Object.assign(state, await readJsonBody(req));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (url.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      const list = (state.models || ["model-a", "model-b", "model-c"]).map((id) => ({ id }));
      return res.end(JSON.stringify({ object: "list", data: list }));
    }
    if (!["/v1/chat/completions", "/v1/completions", "/v1/responses"].includes(url.pathname)) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "not found" } }));
    }
    const body = await readJsonBody(req);
    state.last_auth = req.headers.authorization || null;
    state.last_body = body;
    state.last_path = url.pathname;
    state.calls++;
    if (state.status >= 400) {
      res.writeHead(state.status, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "boom [provider/model] http://secret.example/usage" } }));
    }
    if (body.stream === true) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (let i = 0; i < state.stream_chunks; i++) {
        if (res.destroyed) return;
        res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: "word " } }] })}\n\n`);
        await sleep(state.stream_delay_ms);
      }
      if (state.delay_ms) await sleep(state.delay_ms);
      if (res.destroyed) return;
      if (!state.omit_usage) {
        res.write(`data: ${JSON.stringify({ choices: [], usage: {
          prompt_tokens: state.prompt_tokens, completion_tokens: state.completion_tokens,
          total_tokens: state.total_tokens } })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    if (state.delay_ms) await sleep(state.delay_ms);
    res.writeHead(200, { "content-type": "application/json" });
    const payload = {
      id: "chatcmpl-test", object: "chat.completion", model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
    };
    if (!state.omit_usage) {
      payload.usage = { prompt_tokens: state.prompt_tokens, completion_tokens: state.completion_tokens,
        total_tokens: state.total_tokens };
    }
    res.end(JSON.stringify(payload));
  });
  await new Promise((r) => server.listen(0, host, r));
  const port = server.address().port;
  return {
    url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
    port,
    state, close: () => new Promise((r) => server.close(r)),
  };
}

export async function startMockOidc({ clientId = "test-client", clientSecret = "test-secret" } = {}) {
  let { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let keySeq = 1;
  let jwk = { ...publicKey.export({ format: "jwk" }), kid: `mock-key-${keySeq}`, use: "sig", alg: "RS256" };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const send = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === "/control") {
      const p = await readJsonBody(req);
      if (p.rotate_key) {
        const next = generateKeyPairSync("rsa", { modulusLength: 2048 });
        privateKey = next.privateKey;
        publicKey = next.publicKey;
        jwk = { ...publicKey.export({ format: "jwk" }), kid: `mock-key-${++keySeq}`, use: "sig", alg: "RS256" };
      }
      if (p.profile) state.queue.push(p.profile);
      for (const k of ["invalid_signature", "bad_nonce", "bad_issuer", "bad_audience", "reject_pkce", "expired"]) {
        if (k in p) state[k] = p[k];
      }
      if (p.reset_flags) {
        for (const k of ["invalid_signature", "bad_nonce", "bad_issuer", "bad_audience", "reject_pkce", "expired"]) state[k] = false;
      }
      return send(200, { ok: true, queue: state.queue.length });
    }
    if (url.pathname === "/jwks") return send(200, { keys: [jwk] });
    if (url.pathname === "/auth") {
      const q = url.searchParams;
      const code = "code-" + randomBytes(8).toString("hex");
      const profile = state.queue.shift() || { sub: "sub-default", email: "default@example.com", name: "Default" };
      state.codes.set(code, {
        challenge: q.get("code_challenge"), nonce: q.get("nonce"),
        redirect_uri: q.get("redirect_uri"), profile,
      });
      const to = new URL(q.get("redirect_uri"));
      to.searchParams.set("code", code);
      to.searchParams.set("state", q.get("state"));
      res.writeHead(302, { location: to.toString() });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const code = form.get("code");
      const verifier = form.get("code_verifier") || "";
      const session = state.codes.get(code);
      if (!session) return send(400, { error: "invalid_grant" });
      if (state.reject_pkce) return send(400, { error: "invalid_grant", error_description: "PKCE failed" });
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (challenge !== session.challenge) return send(400, { error: "invalid_grant", error_description: "PKCE mismatch" });
      if (form.get("client_id") !== clientId || form.get("client_secret") !== clientSecret) {
        return send(401, { error: "invalid_client" });
      }
      const now = Math.floor(Date.now() / 1000);
      const p = session.profile;
      const claims = {
        iss: state.bad_issuer ? "https://evil.example" : state.baseUrl,
        aud: state.bad_audience ? "wrong-client" : clientId,
        azp: clientId,
        sub: p.sub, email: p.email, email_verified: true,
        name: p.name || "Test User", picture: p.picture || null,
        nonce: state.bad_nonce ? "wrong-nonce" : session.nonce,
        iat: now - 10, exp: state.expired ? now - 120 : now + 300,
      };
      if (state.invalid_signature) claims.exp = now + 301; // still valid claims, bad signature below
      const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: jwk.kid, typ: "JWT" })).toString("base64url");
      const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
      let sig = sign("RSA-SHA256", Buffer.from(`${head}.${payload}`), privateKey).toString("base64url");
      if (state.invalid_signature) sig = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
      return send(200, { id_token: `${head}.${payload}.${sig}`, access_token: "mock-access", token_type: "Bearer" });
    }

    return send(404, { error: "not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const state = {
    queue: [], codes: new Map(), baseUrl,
    invalid_signature: false, bad_nonce: false, bad_issuer: false, bad_audience: false,
    reject_pkce: false, expired: false,
  };
  return { url: baseUrl, state, clientId, close: () => new Promise((r) => server.close(r)) };
}

export async function startGateway(env) {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "9rkeys-gw-"));
  const dbPath = join(dir, "gateway.db");
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      PORT: String(port), BIND: "127.0.0.1", DB_PATH: dbPath,
      UPSTREAM_URL: env.upstreamUrl,
      ADMIN_USER: "admin", ADMIN_PASS: "test-admin-pass",
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      COOKIE_SECURE: "0", CYCLE_TIMEZONE: "Asia/Jakarta",
      MASTER_ALLOWED_MODELS: "model-a,model-b,model-c",
      QUOTA_RESERVE_FLOOR: "500", NINE_ROUTER_KEY: "master-secret",
      PUBLIC_BASE_URL: base,
      GOOGLE_CLIENT_ID: env.oidcClientId, GOOGLE_CLIENT_SECRET: env.oidcClientSecret,
      GOOGLE_ISSUER: env.oidcIssuer,
      GOOGLE_AUTH_URL: env.oidcIssuer + "/auth",
      GOOGLE_TOKEN_URL: env.oidcIssuer + "/token",
      GOOGLE_JWKS_URL: env.oidcIssuer + "/jwks",
      ...env.extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(base + "/health");
      if (r.ok) break;
    } catch { /* starting */ }
    if (i === 99) throw new Error("gateway did not start:\n" + logs.join(""));
    await sleep(100);
  }
  return { base, port, dbPath, dir, child, logs, close: async () => {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
  } };
}

export class Jar {
  constructor() { this.cookies = new Map(); }
  absorb(res) {
    const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const raw of list) {
      const [pair, ...attrs] = raw.split(";");
      const i = pair.indexOf("=");
      if (i < 0) continue;
      const name = pair.slice(0, i).trim(), value = pair.slice(i + 1).trim();
      const maxAge = attrs.map((a) => a.trim()).find((a) => /^max-age=/i.test(a));
      if (maxAge && Number(maxAge.split("=")[1]) <= 0) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "); }
}

export async function request(base, path, { method = "GET", body, jar, headers = {}, redirect = "manual" } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  if (jar) h.cookie = jar.header();
  const r = await fetch(base + path, {
    method, redirect,
    headers: h,
    body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
  });
  if (jar) jar.absorb(r);
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* text */ }
  return { status: r.status, headers: r.headers, text, json, location: r.headers.get("location") };
}

export async function adminLogin(base) {
  const jar = new Jar();
  const r = await request(base, "/admin/login", { method: "POST", jar,
    body: { user: "admin", pass: "test-admin-pass" } });
  if (r.status !== 200) throw new Error("admin login failed " + r.text);
  return { jar, csrf: r.json.csrf };
}

export function admin(base, jar, csrf) {
  return {
    get: (p) => request(base, p, { jar }),
    post: (p, body = {}) => request(base, p, { method: "POST", jar, body, headers: { "x-csrf-token": csrf } }),
    patch: (p, body = {}) => request(base, p, { method: "PATCH", jar, body, headers: { "x-csrf-token": csrf } }),
    del: (p) => request(base, p, { method: "DELETE", jar, headers: { "x-csrf-token": csrf } }),
  };
}

export async function signIn(base, oidc, profile, { expectOk = true, tamper = {} } = {}) {
  await request(oidc.url, "/control", { method: "POST", body: { profile, ...tamper } });
  const jar = new Jar();
  const start = await request(base, "/auth/google/start", { jar });
  if (start.status !== 302) throw new Error("oauth start failed " + start.text);
  const authUrl = start.location;
  const authRes = await fetch(authUrl, { redirect: "manual" });
  const cbUrl = authRes.headers.get("location");
  if (!cbUrl) throw new Error("mock issuer did not redirect");
  const cb = await request(base, new URL(cbUrl).pathname + new URL(cbUrl).search, { jar });
  if (expectOk) {
    if (cb.status !== 302 || !["/portal", "/admin"].some((p) => cb.location.startsWith(p))) {
      throw new Error(`oauth sign-in failed: ${cb.status} ${cb.text} ${cb.location || ""}`);
    }
  }
  return { jar, callback: cb, callbackUrl: cbUrl, start };
}
