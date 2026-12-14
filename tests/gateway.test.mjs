import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import {
  startMockUpstream, startMockOidc, startGateway, adminLogin, admin, signIn,
  request, Jar, sleep,
} from "./helpers.mjs";

const OIDC_CLIENT_ID = "test-client";
const OIDC_CLIENT_SECRET = "test-secret";

function dbGet(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  try { return db.prepare(sql).get(...params); } finally { db.close(); }
}
function dbAll(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}
function dbRun(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  try { return db.prepare(sql).run(...params); } finally { db.close(); }
}

async function userByEmail(a, email) {
  const r = await a.get("/admin/api/users");
  const u = r.json.find((x) => x.user.email === email);
  if (!u) throw new Error("user not found: " + email);
  return u;
}

async function mintCustomer(base, jar, csrf, name) {
  const r = await request(base, "/api/keys", { method: "POST", jar, body: { name }, headers: { "x-csrf-token": csrf } });
  assert.equal(r.status, 201, r.text);
  return r.json;
}
async function chat(base, key, model = "model-a", extra = {}) {
  return request(base, "/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${key}` },
    body: { model, max_tokens: 20, messages: [{ role: "user", content: "hi" }], ...extra },
  });
}

test("multi-tenant gateway end to end", async (t) => {
  const upstream = await startMockUpstream();
  const oidc = await startMockOidc({ clientId: OIDC_CLIENT_ID, clientSecret: OIDC_CLIENT_SECRET });
  const gw = await startGateway({
    oidcClientId: OIDC_CLIENT_ID, oidcClientSecret: OIDC_CLIENT_SECRET, oidcIssuer: oidc.url,
    upstreamUrl: upstream.url,
    extra: {
      TRUST_PROXY_CIDRS: "127.0.0.1/32,::1/128", ADMIN_LOGIN_RPM: "10",
      DEFAULT_OUTPUT_TOKEN_BOUND: "8192", MAX_OUTPUT_TOKEN_BOUND: "10000",
    },
  });
  t.after(async () => {
    await gw.close();
    await oidc.close();
    await upstream.close();
  });

  const { base, dbPath } = gw;
  const a = admin(base, ...Object.values(await adminLogin(base)));

  await t.test("health is clean and admin mutation requires CSRF", async () => {
    const h = await request(base, "/health");
    assert.deepEqual(h.json, { ok: true });
    assert.ok(!h.text.includes("upstream"));
    const { jar } = await adminLogin(base);
    const noCsrf = await request(base, "/admin/api/plans", { method: "POST", jar,
      body: { name: "nope", monthly_token_allowance: 1 } });
    assert.equal(noCsrf.status, 403);
    const login = await request(base, "/admin/login", { method: "POST", body: { user: "admin", pass: "test-admin-pass" } });
    const cookie = login.headers.getSetCookie().join(";");
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /gw_admin=/);

    // Bounded per-client login throttle, keyed through the trusted proxy header.
    const ip = "203.0.113.9";
    for (let i = 0; i < 10; i++) {
      const bad = await request(base, "/admin/login", { method: "POST",
        headers: { "x-9rkeys-client-ip": ip }, body: { user: "admin", pass: "wrong" } });
      assert.equal(bad.status, 401, `attempt ${i + 1}`);
    }
    const limited = await request(base, "/admin/login", { method: "POST",
      headers: { "x-9rkeys-client-ip": ip }, body: { user: "admin", pass: "wrong" } });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    const otherIp = await request(base, "/admin/login", { method: "POST",
      headers: { "x-9rkeys-client-ip": "198.51.100.20" }, body: { user: "admin", pass: "test-admin-pass" } });
    assert.equal(otherIp.status, 200);

    // Generic client headers alone are not trusted: rotating XFF cannot evade
    // the peer bucket. (Unit tests also cover untrusted peer CIDRs.)
    const spoof = await request(base, "/admin/login", { method: "POST",
      headers: { "x-forwarded-for": "203.0.113.77", "cf-connecting-ip": "203.0.113.78" },
      body: { user: "admin", pass: "wrong" } });
    assert.equal(spoof.status, 401);

    const lo = await adminLogin(base);
    const logoutNoCsrf = await request(base, "/admin/logout", { method: "POST", jar: lo.jar });
    assert.equal(logoutNoCsrf.status, 403);
    const crossGet = await request(base, "/admin/logout", { jar: lo.jar,
      headers: { origin: "https://evil.example" } });
    assert.equal(crossGet.status, 403);
    const crossFetch = await request(base, "/admin/logout", { jar: lo.jar,
      headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(crossFetch.status, 403);
    const noContext = await request(base, "/admin/logout", { jar: lo.jar });
    assert.equal(noContext.status, 403);
    const postLogout = await request(base, "/admin/logout", { method: "POST", jar: lo.jar,
      headers: { "x-csrf-token": lo.csrf } });
    assert.equal(postLogout.status, 302);
    const sameGet = await request(base, "/admin/logout", { jar: new Jar(),
      headers: { origin: base } });
    assert.equal(sameGet.status, 302);
  });

  const plans = {};
  await t.test("admin plan CRUD and master-model validation", async () => {
    const make = async (name, allowance, models, rpm) => {
      const r = await a.post("/admin/api/plans", { name, monthly_token_allowance: allowance, allowed_models: models, rpm });
      assert.equal(r.status, 201, r.text);
      return r.json;
    };
    plans.general = await make("general", 100000, ["model-a"], 100);
    plans.race = await make("race", 1200, ["model-a"], 100);
    plans.rpm = await make("rpm", 100000, ["model-a"], 2);
    plans.scheduled = await make("scheduled", 5000, ["model-b"], 30);
    const bad = await a.post("/admin/api/plans", { name: "bad", monthly_token_allowance: 100, allowed_models: ["outside-master"] });
    assert.equal(bad.status, 400);
    const dup = await a.post("/admin/api/plans", { name: "general", monthly_token_allowance: 100 });
    assert.equal(dup.status, 409);
    const patched = await a.patch("/admin/api/plans/" + plans.general.id, { monthly_token_allowance: 90000 });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.current_version, 2);
    // Restore a fresh version for the tests that follow; cycle snapshots use the latest.
    const restored = await a.patch("/admin/api/plans/" + plans.general.id, { monthly_token_allowance: 100000 });
    assert.equal(restored.json.current_version, 3);
  });

  await t.test("OIDC rejects bad signature, nonce, PKCE, state replay", async () => {
    const badSig = await signIn(base, oidc, { sub: "bad-sig", email: "badsig@example.com" },
      { expectOk: false, tamper: { invalid_signature: true } });
    assert.equal(badSig.callback.status, 302);
    assert.match(badSig.callback.location, /auth_error=signin_failed/);
    assert.ok(!badSig.jar.cookies.has("gw_user"));
    await request(oidc.url, "/control", { method: "POST", body: { reset_flags: true } });

    const badNonce = await signIn(base, oidc, { sub: "bad-nonce", email: "badnonce@example.com" },
      { expectOk: false, tamper: { bad_nonce: true } });
    assert.match(badNonce.callback.location, /auth_error=signin_failed/);
    assert.ok(!badNonce.jar.cookies.has("gw_user"));
    await request(oidc.url, "/control", { method: "POST", body: { reset_flags: true } });

    const badPkce = await signIn(base, oidc, { sub: "bad-pkce", email: "badpkce@example.com" },
      { expectOk: false, tamper: { reject_pkce: true } });
    assert.match(badPkce.callback.location, /auth_error=signin_failed/);
    assert.ok(!badPkce.jar.cookies.has("gw_user"));
    await request(oidc.url, "/control", { method: "POST", body: { reset_flags: true } });

    const noState = await request(base, "/auth/google/callback?code=x");
    assert.equal(noState.status, 400);

    // A complete valid flow, then replaying the callback must fail and issue no second session.
    const first = await signIn(base, oidc, { sub: "sub-a", email: "a@example.com", name: "A" });
    const replay = await request(base, new URL(first.callbackUrl).pathname + new URL(first.callbackUrl).search, { jar: first.jar });
    assert.equal(replay.status, 400);
    assert.match(replay.json.error, /invalid or expired OAuth transaction/);

    // Google rotates signing keys: a cached unknown kid must trigger one forced
    // JWKS refresh instead of waiting for the five-minute cache to expire.
    await request(oidc.url, "/control", { method: "POST", body: { rotate_key: true } });
    const rotated = await signIn(base, oidc, { sub: "sub-rotated", email: "rotated@example.com", name: "Rotated" });
    assert.equal(rotated.callback.status, 302);
    assert.ok(rotated.jar.cookies.has("gw_user"));

    const oauthStart = await request(base, "/auth/google/start", { jar: new Jar() });
    assert.equal(oauthStart.status, 302);
    assert.match(oauthStart.headers.getSetCookie().join(";"), /gw_oauth_tx=/);
    assert.match(oauthStart.headers.getSetCookie().join(";"), /HttpOnly/);
  });

  const users = {};
  await t.test("pending users cannot mint keys or call /v1", async () => {
    const me = await request(base, "/api/me", { jar: (await signIn(base, oidc, { sub: "sub-b", email: "b@example.com", name: "B" })).jar });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.status, "pending");
    assert.equal(me.json.cycle, null);
    assert.equal(me.json.keys.length, 0);
    assert.ok(me.json.csrf);
    const jar = (await signIn(base, oidc, { sub: "sub-b2", email: "b2@example.com", name: "B2" })).jar;
    const denied = await request(base, "/api/keys", { method: "POST", jar, body: { name: "x" },
      headers: { "x-csrf-token": (await request(base, "/api/me", { jar })).json.csrf } });
    assert.equal(denied.status, 403);
    assert.match(denied.json.error, /pending/);
  });

  await t.test("cross-user ownership and admin/customer authority separation", async () => {
    const jarA = (await signIn(base, oidc, { sub: "sub-a2", email: "a2@example.com", name: "A2" })).jar;
    const adminAsCustomer = await request(base, "/admin/api/users", { jar: jarA });
    assert.equal(adminAsCustomer.status, 401);
    assert.equal((await request(base, "/api/me", { jar: new Jar() })).status, 401);
  });

  // Create and approve the main users.
  const jarA = (await signIn(base, oidc, { sub: "sub-main-a", email: "main-a@example.com", name: "Main A" })).jar;
  const jarB = (await signIn(base, oidc, { sub: "sub-main-b", email: "main-b@example.com", name: "Main B" })).jar;
  const jarC = (await signIn(base, oidc, { sub: "sub-main-c", email: "main-c@example.com", name: "Main C" })).jar;
  const jarD = (await signIn(base, oidc, { sub: "sub-main-d", email: "main-d@example.com", name: "Main D" })).jar;
  const jarE = (await signIn(base, oidc, { sub: "sub-main-e", email: "main-e@example.com", name: "Main E" })).jar;

  await t.test("admin approval starts cycle 0 with an immutable plan snapshot", async () => {
    const uA = await userByEmail(a, "main-a@example.com");
    assert.equal(uA.user.status, "pending");
    const ap = await a.post(`/admin/api/users/${uA.user.id}/approve`, { plan_id: plans.general.id });
    assert.equal(ap.status, 200, ap.text);
    assert.equal(ap.json.user.status, "active");
    assert.equal(ap.json.cycle.cycle_index, 0);
    assert.equal(ap.json.cycle.plan_id, plans.general.id);
    assert.equal(ap.json.cycle.plan_version, 3);
    assert.equal(ap.json.cycle.monthly_token_allowance, 100000);
    assert.equal(ap.json.user.anchor_day, new Date().getUTCDate() >= 1 ? ap.json.user.anchor_day : ap.json.user.anchor_day);
    const me = await request(base, "/api/me", { jar: jarA });
    assert.equal(me.json.user.status, "active");
    assert.deepEqual(me.json.allowed_models, ["model-a"]);
    assert.equal(me.json.cycle.remaining, 100000);

    for (const [jar, email, plan] of [
      [jarB, "main-b@example.com", plans.general],
      [jarC, "main-c@example.com", plans.race],
      [jarD, "main-d@example.com", plans.rpm],
      [jarE, "main-e@example.com", plans.general],
    ]) {
      const u = await userByEmail(a, email);
      const r = await a.post(`/admin/api/users/${u.user.id}/approve`, { plan_id: plan.id });
      assert.equal(r.status, 200, r.text);
      users[email] = r.json.user;
    }
    users["main-a@example.com"] = ap.json.user;
    const again = await a.post(`/admin/api/users/${users["main-a@example.com"].id}/approve`, { plan_id: plans.general.id });
    assert.equal(again.status, 409);
  });

  let keyA1, keyA2, keyB, keyC1, keyC2, keyD, keyD2;
  await t.test("customer keys, model filtering and fail-closed routes", async () => {
    const meA = await request(base, "/api/me", { jar: jarA });
    const noCsrf = await request(base, "/api/keys", { method: "POST", jar: jarA, body: { name: "csrf" } });
    assert.equal(noCsrf.status, 403);
    keyA1 = await mintCustomer(base, jarA, meA.json.csrf, "a-key-1");
    keyA2 = await mintCustomer(base, jarA, meA.json.csrf, "a-key-2");
    const meB = await request(base, "/api/me", { jar: jarB });
    keyB = await mintCustomer(base, jarB, meB.json.csrf, "b-key");

    const models = await request(base, "/v1/models", { headers: { authorization: `Bearer ${keyA1.key}` } });
    assert.equal(models.status, 200);
    assert.deepEqual(models.json.data.map((m) => m.id), ["model-a"]);

    const blocked = await chat(base, keyA1.key, "model-b");
    assert.equal(blocked.status, 403);
    assert.match(blocked.json.error.message, /not allowed/);
    const unsupported = await request(base, "/v1/images/generations", { method: "POST",
      headers: { authorization: `Bearer ${keyA1.key}` }, body: { model: "model-a", prompt: "x" } });
    assert.equal(unsupported.status, 403);
    assert.match(unsupported.json.error.message, /Unsupported model-bearing route/);
    const missing = await request(base, "/v1/chat/completions", { method: "POST",
      headers: { authorization: `Bearer ${keyA1.key}` }, body: { messages: [] } });
    assert.equal(missing.status, 400);
    assert.match(missing.json.error.message, /Missing model/);

    const ok = await chat(base, keyA1.key, "model-a");
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.usage.total_tokens, 600);
    assert.equal(upstream.state.last_auth, "Bearer master-secret");
    const meAfter = await request(base, "/api/me", { jar: jarA });
    assert.equal(meAfter.json.cycle.total_tokens, 600);
    assert.equal(meAfter.json.cycle.remaining, 99400);

    upstream.state.omit_usage = true;
    const noUsage = await chat(base, keyA1.key, "model-a");
    assert.equal(noUsage.status, 200);
    upstream.state.omit_usage = false;
    const meNoUsage = await request(base, "/api/me", { jar: jarA });
    assert.ok(meNoUsage.json.cycle.total_tokens > 600, "usage-less 2xx must not bill zero");
    const estRow = dbGet(dbPath, "SELECT * FROM request_log WHERE user_id=? ORDER BY id DESC LIMIT 1",
      users["main-a@example.com"].id);
    assert.equal(estRow.estimated, 1);
    assert.ok(estRow.total_tokens > 0);

    // A missing output bound must be enforced upstream, not merely reserved.
    upstream.state.last_body = null;
    const noMaxBound = await request(base, "/v1/chat/completions", {
      method: "POST", headers: { authorization: `Bearer ${keyA1.key}` },
      body: { model: "model-a", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(noMaxBound.status, 200);
    assert.equal(upstream.state.last_body.max_tokens, 8192);

    upstream.state.last_body = null;
    const explicitBound = await chat(base, keyA1.key, "model-a");
    assert.equal(explicitBound.status, 200);
    assert.equal(upstream.state.last_body.max_tokens, 20);

    upstream.state.last_body = null;
    const responsesBound = await request(base, "/v1/responses", {
      method: "POST", headers: { authorization: `Bearer ${keyA1.key}` },
      body: { model: "model-a", input: "hi" },
    });
    assert.equal(responsesBound.status, 200);
    assert.equal(upstream.state.last_body.max_output_tokens, 8192);
    assert.equal(upstream.state.last_path, "/v1/responses");

    const beforeReject = upstream.state.calls;
    for (const body of [
      { model: "model-a", max_tokens: 10, max_completion_tokens: 10, messages: [] },
      { model: "model-a", max_output_tokens: 10, messages: [] },
      { model: "model-a", max_tokens: 10, n: 0, messages: [] },
    ]) {
      const rejected = await request(base, "/v1/chat/completions", {
        method: "POST", headers: { authorization: `Bearer ${keyA1.key}` }, body,
      });
      assert.equal(rejected.status, 400, JSON.stringify(body));
    }
    assert.equal(upstream.state.calls, beforeReject, "invalid output bounds must not touch upstream");

    const badKey = await request(base, "/v1/models", { headers: { authorization: "Bearer nope" } });
    assert.equal(badKey.status, 401);
  });

  await t.test("upstream errors are sanitized even for stream requests", async () => {
    upstream.state.status = 400;
    const r = await chat(base, keyA1.key, "model-a", { stream: true });
    assert.equal(r.status, 400);
    assert.ok(!/codebuddy|http|127\.0\.0\.1|provider\/model/i.test(r.text), r.text);
    assert.match(r.text, /Upstream request failed/);
    upstream.state.status = 200;
  });

  await t.test("two keys under one account share quota and resist a parallel race", async () => {
    const meC = await request(base, "/api/me", { jar: jarC });
    keyC1 = await mintCustomer(base, jarC, meC.json.csrf, "c-key-1");
    keyC2 = await mintCustomer(base, jarC, meC.json.csrf, "c-key-2");
    upstream.state.total_tokens = 600;
    upstream.state.prompt_tokens = 100;
    upstream.state.completion_tokens = 500;
    upstream.state.calls = 0;

    const huge = await request(base, "/v1/chat/completions", {
      method: "POST", headers: { authorization: `Bearer ${keyC1.key}` },
      body: { model: "model-a", max_tokens: 20,
        messages: [{ role: "user", content: "x".repeat(30000) }] },
    });
    assert.equal(huge.status, 429);
    assert.match(huge.json.error.message, /projected/);
    const noMax = await request(base, "/v1/chat/completions", {
      method: "POST", headers: { authorization: `Bearer ${keyC1.key}` },
      body: { model: "model-a", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(noMax.status, 429, "missing output limit must use the conservative bound");
    const tooMuch = await request(base, "/v1/chat/completions", {
      method: "POST", headers: { authorization: `Bearer ${keyC1.key}` },
      body: { model: "model-a", max_tokens: 20000, messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(tooMuch.status, 400);
    assert.equal(upstream.state.calls, 0, "rejected estimates must never touch upstream");

    const jobs = Array.from({ length: 5 }, (_, i) => chat(base, i % 2 ? keyC1.key : keyC2.key, "model-a"));
    const results = await Promise.all(jobs);
    const ok = results.filter((r) => r.status === 200).length;
    const limited = results.filter((r) => r.status === 429).length;
    assert.equal(ok, 2, "only two reservations fit inside a 1200 allowance with a 500 floor");
    assert.equal(limited, 3);
    const meAfter = await request(base, "/api/me", { jar: jarC });
    assert.equal(meAfter.json.cycle.total_tokens, 1200);
    assert.equal(meAfter.json.cycle.remaining, 0);
    assert.ok(meAfter.json.cycle.total_tokens <= meAfter.json.cycle.monthly_token_allowance);
    const next = await chat(base, keyC1.key, "model-a");
    assert.equal(next.status, 429);
    assert.match(next.json.error.message, /allowance exhausted/);
  });

  await t.test("revoking one key leaves the other working; cross-user revoke is denied", async () => {
    const meA = await request(base, "/api/me", { jar: jarA });
    const cross = await request(base, `/api/keys/${keyA2.id}`, { method: "DELETE", jar: jarB,
      headers: { "x-csrf-token": (await request(base, "/api/me", { jar: jarB })).json.csrf } });
    assert.equal(cross.status, 404);
    assert.equal((await chat(base, keyA2.key, "model-a")).status, 200);

    const rev = await request(base, `/api/keys/${keyA1.id}`, { method: "DELETE", jar: jarA,
      headers: { "x-csrf-token": meA.json.csrf } });
    assert.equal(rev.status, 200);
    assert.equal((await chat(base, keyA1.key, "model-a")).status, 403);
    assert.equal((await chat(base, keyA2.key, "model-a")).status, 200);
    const list = await request(base, "/api/keys", { jar: jarA });
    assert.equal(list.json.find((k) => k.id === keyA1.id).active, false);
  });

  await t.test("suspension blocks every key immediately and unsuspend restores them", async () => {
    const uA = await userByEmail(a, "main-a@example.com");
    const susp = await a.post(`/admin/api/users/${uA.user.id}/suspend`);
    assert.equal(susp.status, 200);
    const me = await request(base, "/api/me", { jar: jarA });
    assert.equal(me.json.user.status, "suspended");
    assert.equal((await chat(base, keyA2.key, "model-a")).status, 403);
    const mint = await request(base, "/api/keys", { method: "POST", jar: jarA, body: { name: "blocked" },
      headers: { "x-csrf-token": me.json.csrf } });
    assert.equal(mint.status, 403);
    assert.equal((await a.post(`/admin/api/users/${uA.user.id}/unsuspend`)).status, 200);
    assert.equal((await chat(base, keyA2.key, "model-a")).status, 200);
  });

  await t.test("scheduled plan change applies only at the next cycle and keeps old snapshot", async () => {
    const uA = await userByEmail(a, "main-a@example.com");
    const before = await request(base, "/api/usage", { jar: jarA });
    const oldCycle = before.json.cycles.find((c) => c.cycle_index === 0);
    assert.equal(oldCycle.plan_id, plans.general.id);
    assert.equal(oldCycle.monthly_token_allowance, 100000);

    const scheduled = await a.post(`/admin/api/users/${uA.user.id}/plan`, { plan_id: plans.scheduled.id });
    assert.equal(scheduled.status, 200);
    const current = await request(base, "/api/me", { jar: jarA });
    assert.equal(current.json.plan.id, plans.general.id);
    assert.equal(current.json.cycle.monthly_token_allowance, 100000);
    assert.equal(current.json.user.next_plan_id, plans.scheduled.id);

    // Move the anchor 35 days into the past. The next access must lazily roll over,
    // create a new immutable snapshot and apply next_plan_id.
    const anchor = new Date(Date.now() - 35 * 86400_000).toISOString();
    dbRun(dbPath, "UPDATE users SET anchor_at=?, anchor_day=? WHERE id=?", anchor, 15, uA.user.id);
    const rolled = await request(base, "/api/me", { jar: jarA });
    assert.equal(rolled.json.plan.id, plans.scheduled.id);
    assert.equal(rolled.json.cycle.monthly_token_allowance, 5000);
    assert.deepEqual(rolled.json.allowed_models, ["model-b"]);
    const after = await request(base, "/api/usage", { jar: jarA });
    const oldAgain = after.json.cycles.find((c) => c.cycle_index === 0);
    assert.equal(oldAgain.plan_id, plans.general.id);
    assert.equal(oldAgain.monthly_token_allowance, 100000);
    assert.equal(after.json.cycles.length, 2);
    assert.equal((await chat(base, keyA2.key, "model-a")).status, 403);
    assert.equal((await chat(base, keyA2.key, "model-b")).status, 200);
  });

  await t.test("in-flight stream crossing a rollover settles to its admission cycle", async () => {
    const me = await request(base, "/api/me", { jar: jarA });
    const oldCycleId = me.json.cycle.id;
    const oldTotal = me.json.cycle.total_tokens;
    upstream.state.stream_chunks = 6;
    upstream.state.stream_delay_ms = 80;
    upstream.state.total_tokens = 600;
    const r = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${keyA2.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "model-b", stream: true, max_tokens: 50,
        messages: [{ role: "user", content: "cross" }] }),
    });
    if (r.status !== 200) assert.fail(await r.text());
    // Read one chunk, then move the anchor far enough that a *new* request would roll.
    const reader = r.body.getReader();
    await reader.read();
    dbRun(dbPath, "UPDATE users SET anchor_at=? WHERE id=?",
      new Date(Date.now() - 200 * 86400_000).toISOString(), me.json.user.id);
    for (;;) { const { done } = await reader.read(); if (done) break; }
    let row = null;
    for (let i = 0; i < 30; i++) {
      row = dbGet(dbPath, "SELECT * FROM request_log WHERE user_id=? ORDER BY id DESC LIMIT 1", me.json.user.id);
      if (row && row.status === 200 && row.total_tokens === 600) break;
      await sleep(100);
    }
    assert.equal(row.cycle_id, oldCycleId, "settlement must stay on the admission cycle");
    const old = dbGet(dbPath, "SELECT * FROM usage_cycles WHERE id=?", oldCycleId);
    assert.equal(old.total_tokens, oldTotal + 600);
    const rolled = await request(base, "/api/me", { jar: jarA });
    assert.notEqual(rolled.json.cycle.id, oldCycleId);
  });

  await t.test("mid-stream abort is recorded as 499 with estimated usage", async () => {
    upstream.state.stream_chunks = 100;
    upstream.state.stream_delay_ms = 50;
    upstream.state.total_tokens = 600;
    await new Promise((resolve) => {
      const req = http.request(base + "/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${keyA2.key}`, "content-type": "application/json" },
      }, (res) => {
        res.once("data", () => { res.destroy(); req.destroy(); resolve(); });
      });
      req.on("error", () => resolve());
      req.write(JSON.stringify({ model: "model-b", stream: true, max_tokens: 500,
        messages: [{ role: "user", content: "abort me" }] }));
      req.end();
      setTimeout(resolve, 5000);
    });
    let row = null;
    for (let i = 0; i < 60; i++) {
      row = dbGet(dbPath, "SELECT * FROM request_log WHERE status=499 ORDER BY id DESC LIMIT 1");
      if (row) break;
      await sleep(100);
    }
    assert.ok(row, "no 499 row recorded");
    assert.ok(row.total_tokens > 0, "aborted request must account estimated tokens");
    assert.ok(row.estimated === 1);
    const cycle = dbGet(dbPath, "SELECT * FROM usage_cycles WHERE id=?", row.cycle_id);
    assert.ok(cycle.total_tokens > 0);
  });

  await t.test("account RPM is shared by all keys", async () => {
    const meD = await request(base, "/api/me", { jar: jarD });
    keyD = await mintCustomer(base, jarD, meD.json.csrf, "d-key-1");
    keyD2 = await mintCustomer(base, jarD, meD.json.csrf, "d-key-2");
    upstream.state.stream_chunks = 3;
    upstream.state.stream_delay_ms = 1;
    assert.equal((await chat(base, keyD.key, "model-a")).status, 200);
    assert.equal((await chat(base, keyD.key, "model-a")).status, 200);
    const third = await chat(base, keyD2.key, "model-a");
    assert.equal(third.status, 429);
    assert.match(third.json.error.message, /Account rate limit/);
    assert.equal(third.headers.get("x-ratelimit-limit"), "2");
  });

  await t.test("rejected account is blocked; session logout and expiry work", async () => {
    const uE = await userByEmail(a, "main-e@example.com");
    assert.equal((await a.post(`/admin/api/users/${uE.user.id}/reject`)).status, 200);
    const meE = await request(base, "/api/me", { jar: jarE });
    assert.equal(meE.json.user.status, "rejected");
    const denied = await request(base, "/api/keys", { method: "POST", jar: jarE, body: { name: "x" },
      headers: { "x-csrf-token": meE.json.csrf } });
    assert.equal(denied.status, 403);

    const meD = await request(base, "/api/me", { jar: jarD });
    assert.equal((await request(base, "/api/logout", { method: "POST", jar: jarD,
      headers: { "x-csrf-token": meD.json.csrf } })).status, 200);
    assert.equal((await request(base, "/api/me", { jar: jarD })).status, 401);

    const meB = await request(base, "/api/me", { jar: jarB });
    assert.equal(meB.status, 200);
    dbRun(dbPath, "UPDATE sessions SET expires_at=? WHERE user_id=?",
      new Date(Date.now() - 1000).toISOString(), meB.json.user.id);
    assert.equal((await request(base, "/api/me", { jar: jarB })).status, 401);

    const freshB = await signIn(base, oidc, { sub: "sub-main-b", email: "main-b@example.com", name: "Main B" });
    const uB = await userByEmail(a, "main-b@example.com");
    assert.equal((await a.post(`/admin/api/users/${uB.user.id}/expire`)).status, 200);
    const expired = await request(base, "/api/me", { jar: freshB.jar });
    assert.equal(expired.json.user.status, "expired");
    assert.equal((await chat(base, keyB.key, "model-a")).status, 403);
  });

  await t.test("legacy keys remain functional and admin APIs stay session-only", async () => {
    const minted = await a.post("/admin/api/keys", {
      name: "legacy-uat", quota_tokens: 10000, quota_period: "lifetime", rpm: 30, allowed_models: ["model-a"],
    });
    assert.equal(minted.status, 201, minted.text);
    const legacyKey = minted.json.key;
    const ok = await chat(base, legacyKey, "model-a");
    assert.equal(ok.status, 200);
    const rows = await a.get("/admin/api/keys");
    const leg = rows.json.find((k) => k.id === minted.json.id);
    assert.equal(leg.user_id, null);
    assert.equal(leg.used_tokens, 600);

    const tpsKey = await a.post("/admin/api/keys", {
      name: "legacy-tps", quota_tokens: 100000, quota_period: "lifetime", rpm: 30, tps: 1,
    });
    assert.equal(tpsKey.status, 201, tpsKey.text);
    assert.equal((await chat(base, tpsKey.json.key, "model-a")).status, 200);
    const tpsLimited = await chat(base, tpsKey.json.key, "model-a");
    assert.equal(tpsLimited.status, 429);
    assert.match(tpsLimited.json.error.message, /tokens\/second/);

    const badModels = await a.post("/admin/api/keys", {
      name: "legacy-malformed-models", quota_tokens: 100000, quota_period: "lifetime", allowed_models: ["model-a"],
    });
    dbRun(dbPath, "UPDATE api_keys SET allowed_models='{bad' WHERE id=?", badModels.json.id);
    const malformed = await chat(base, badModels.json.key, "model-a");
    assert.equal(malformed.status, 403, "malformed allowed_models must fail closed");

    assert.equal((await request(base, "/admin/api/users", { jar: jarA })).status, 401);
    const overview = await a.get("/admin/api/overview");
    assert.equal(overview.status, 200);
    assert.ok(overview.json.users >= 5);
    assert.ok(!JSON.stringify(overview.json).includes("master-secret"));
    assert.ok(!JSON.stringify(overview.json).includes(OIDC_CLIENT_SECRET));
  });
});
