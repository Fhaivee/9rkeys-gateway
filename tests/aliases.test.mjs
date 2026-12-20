import test from "node:test";
import assert from "node:assert/strict";
import {
  startMockUpstream, startMockOidc, startGateway, adminLogin, admin, signIn, request,
} from "./helpers.mjs";

test("model aliases, live upstream meta options, and whitelist enforcement", async (t) => {
  const upstream = await startMockUpstream();
  const gw = await startGateway({
    upstreamUrl: upstream.url,
    oidcClientId: "test-client",
    oidcClientSecret: "test-secret",
    oidcIssuer: "http://127.0.0.1:1",
    extra: { MASTER_ALLOWED_MODELS: "model-a,model-b" },
  });
  t.after(async () => {
    await gw.close();
    await upstream.close();
  });

  const { base } = gw;
  const adminSess = await adminLogin(base);
  const a = admin(base, adminSess.jar, adminSess.csrf);

  // /admin/api/meta fetches upstream models and exposes selectable_models + aliases
  const meta = await a.get("/admin/api/meta");
  assert.equal(meta.status, 200, meta.text);
  assert.deepEqual(meta.json.upstream_models, [
    "model-a", "model-b", "model-c",
  ]);
  assert.deepEqual(meta.json.selectable_models, ["model-a", "model-b"]);

  // If a model is removed from 9router upstream, /admin/api/meta?refresh=1 drops it
  // from selectable_models even if it remains in MASTER_ALLOWED_MODELS.
  upstream.state.models = ["model-a", "model-c"];
  const refreshedMeta = await a.get("/admin/api/meta?refresh=1");
  assert.equal(refreshedMeta.status, 200);
  assert.deepEqual(refreshedMeta.json.selectable_models, ["model-a"]);
  upstream.state.models = null;
  assert.deepEqual(meta.json.aliases, []);

  // Reject target outside MASTER_ALLOWED_MODELS
  const outside = await a.post("/admin/api/aliases", {
    alias: "deepseek-4.1-flash",
    target: "model-c",
  });
  assert.equal(outside.status, 400);

  // Create valid alias
  const created = await a.post("/admin/api/aliases", {
    alias: "fast-a",
    target: "model-a",
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.alias, "fast-a");
  assert.equal(created.json.target, "model-a");

  // Reject chaining (target is an existing alias, or existing target used as alias)
  const chain1 = await a.post("/admin/api/aliases", { alias: "fast-2", target: "fast-a" });
  assert.equal(chain1.status, 400);
  const chain2 = await a.post("/admin/api/aliases", { alias: "model-a", target: "model-b" });
  assert.equal(chain2.status, 400);

  // Reject alias name colliding with an existing upstream model (even when not referenced by another alias)
  const upstreamConflict = await a.post("/admin/api/aliases", { alias: "model-c", target: "model-a" });
  assert.equal(upstreamConflict.status, 400);
  assert.match(upstreamConflict.json?.error || "", /conflicts with an existing upstream model/i);

  // /admin/api/meta includes saved aliases in selectable_models
  const metaWithAlias = await a.get("/admin/api/meta");
  assert.equal(metaWithAlias.status, 200);
  assert.ok(metaWithAlias.json.selectable_models.includes("fast-a"),
    `expected fast-a in selectable_models: ${metaWithAlias.json.selectable_models}`);

  // Plans & legacy keys may put custom aliases directly in allowed_models; omitting rpm applies default 60 RPM
  const aliasPlan = await a.post("/admin/api/plans", {
    name: "alias-only-plan", monthly_token_allowance: 50000, allowed_models: ["fast-a"],
  });
  assert.equal(aliasPlan.status, 201, aliasPlan.text);
  assert.deepEqual(aliasPlan.json.allowed_models, ["fast-a"]);
  assert.equal(aliasPlan.json.rpm, 60);

  const keyAliasOnly = await a.post("/admin/api/keys", {
    name: "alias-only-key", quota_tokens: 100000, quota_period: "lifetime", allowed_models: ["fast-a"],
  });
  assert.equal(keyAliasOnly.status, 201, keyAliasOnly.text);
  const keyListRows = await a.get("/admin/api/keys");
  assert.equal(keyListRows.json.find((k) => k.id === keyAliasOnly.json.id)?.rpm, 60);
  const aliasModels = await request(base, "/v1/models", {
    headers: { authorization: `Bearer ${keyAliasOnly.json.key}` },
  });
  assert.equal(aliasModels.status, 200);
  assert.deepEqual(aliasModels.json.data.map((m) => m.id), ["fast-a"]);
  const aliasCall = await request(base, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${keyAliasOnly.json.key}` },
    body: { model: "fast-a", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(aliasCall.status, 200, aliasCall.text);
  assert.equal(upstream.state.last_body.model, "model-a");
  assert.equal(aliasCall.json?.model, "fast-a");

  const aliasStream = await request(base, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${keyAliasOnly.json.key}` },
    body: { model: "fast-a", stream: true, max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(aliasStream.status, 200, aliasStream.text);
  const sseModels = aliasStream.text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("data:") && !l.endsWith("[DONE]"))
    .map((l) => JSON.parse(l.slice(5).trim()).model)
    .filter((m) => m !== undefined);
  assert.ok(sseModels.length > 0, "expected SSE data chunks with model");
  assert.ok(sseModels.every((m) => m === "fast-a"), `expected all SSE chunks to echo fast-a, got: ${sseModels}`);
  const rawBlocked = await request(base, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${keyAliasOnly.json.key}` },
    body: { model: "model-a", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(rawBlocked.status, 403);

  // Edit alias via PATCH: change target model and rename alias cleanly
  const patchedTarget = await a.patch("/admin/api/aliases/" + encodeURIComponent("fast-a"), {
    target: "model-b",
  });
  assert.equal(patchedTarget.status, 200, patchedTarget.text);
  assert.equal(patchedTarget.json.alias, "fast-a");
  assert.equal(patchedTarget.json.target, "model-b");
  const renamed = await a.patch("/admin/api/aliases/" + encodeURIComponent("fast-a"), {
    alias: "fast-b",
    target: "model-b",
  });
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(renamed.json.alias, "fast-b");
  assert.equal(renamed.json.target, "model-b");
  const renameBack = await a.patch("/admin/api/aliases/" + encodeURIComponent("fast-b"), {
    alias: "fast-a",
    target: "model-a",
  });
  assert.equal(renameBack.status, 200, renameBack.text);

  // Mint key allowed on model-a only and key allowed on model-b only
  const keyA = await a.post("/admin/api/keys", {
    name: "alias-a", quota_tokens: 100000, quota_period: "lifetime", allowed_models: ["model-a"],
  });
  const keyB = await a.post("/admin/api/keys", {
    name: "alias-b", quota_tokens: 100000, quota_period: "lifetime", allowed_models: ["model-b"],
  });
  assert.equal(keyA.status, 201);
  assert.equal(keyB.status, 201);

  // /v1/models lists fast-a for keyA, hides it for keyB
  const listA = await request(base, "/v1/models", { headers: { authorization: `Bearer ${keyA.json.key}` } });
  assert.equal(listA.status, 200);
  const idsA = listA.json.data.map((m) => m.id);
  assert.ok(idsA.includes("fast-a"), `expected fast-a in ${idsA}`);
  assert.ok(idsA.includes("model-a"));

  const listB = await request(base, "/v1/models", { headers: { authorization: `Bearer ${keyB.json.key}` } });
  assert.equal(listB.status, 200);
  const idsB = listB.json.data.map((m) => m.id);
  assert.ok(!idsB.includes("fast-a"), `did not expect fast-a in ${idsB}`);

  // Calling fast-a with keyA rewrites body.model to model-a upstream
  const beforeCalls = upstream.state.calls;
  const ok = await request(base, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${keyA.json.key}` },
    body: { model: "fast-a", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(upstream.state.calls, beforeCalls + 1);
  assert.equal(upstream.state.last_body.model, "model-a");

  // Calling fast-a with keyB is rejected 403 before upstream
  const prevCalls = upstream.state.calls;
  const denied = await request(base, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${keyB.json.key}` },
    body: { model: "fast-a", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(denied.status, 403);
  assert.equal(upstream.state.calls, prevCalls);

  // Delete alias + malformed percent-encoding returns 400 (never 500)
  const del = await a.del("/admin/api/aliases/" + encodeURIComponent("fast-a"));
  assert.equal(del.status, 200);
  assert.equal((await a.del("/admin/api/aliases/fast-a")).status, 404);
  assert.equal((await a.del("/admin/api/aliases/%E0%A4%A")).status, 400);

  // Key input validation: reject 0 / negative quota_tokens, invalid quota_period, and outside-ceiling models
  assert.equal((await a.post("/admin/api/keys", { name: "z", quota_tokens: 0 })).status, 400);
  assert.equal((await a.post("/admin/api/keys", { name: "neg", quota_tokens: -5 })).status, 400);
  assert.equal((await a.post("/admin/api/keys", { name: "badp", quota_period: "hourly" })).status, 400);
  assert.equal((await a.post("/admin/api/keys", { name: "badm", allowed_models: ["model-c"] })).status, 400);
  assert.equal((await a.patch(`/admin/api/keys/${keyA.json.id}`, { quota_tokens: 0 })).status, 400);

  // UI XSS check: public/index.html must never interpolate alias strings into onclick JS literals
  const { readFileSync } = await import("node:fs");
  const adminHtml = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.ok(!adminHtml.includes("delAlias('${esc("), "delAlias must use data-alias instead of JS string interpolation");
  assert.ok(adminHtml.includes("this.dataset.alias"));

  // TPS single-deduct: admit() takes 1 token and reports tpsPreTaken=1 so proxyRequest()
  // only takes the remaining (reservedInput - 1) instead of double-deducting 1 + reservedInput.
  const { estimateRequest } = await import("../src/estimate.mjs");
  const tpsBody = {
    model: "model-a", max_tokens: 16,
    messages: [{ role: "system", content: "ok" }, { role: "user", content: "a".repeat(77) }],
  };
  const expectedInputEst = estimateRequest(tpsBody, "/v1/chat/completions").inputTokens;
  const tpsLimit = expectedInputEst + 5;
  const tpsKey = await a.post("/admin/api/keys", {
    name: "tps-single-deduct", quota_tokens: 100000, quota_period: "lifetime",
    tps: tpsLimit, allowed_models: ["model-a"],
  });
  assert.equal(tpsKey.status, 201, tpsKey.text);
  const tpsRes = await request(base, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${tpsKey.json.key}` },
    body: tpsBody,
  });
  assert.equal(tpsRes.status, 200, tpsRes.text);
  const tpsRem = Number(tpsRes.headers.get("x-ratelimit-remaining"));
  assert.equal(tpsRem, 5, `expected exact remaining 5 (single deduct of ${expectedInputEst} from ${tpsLimit}), got ${tpsRem}`);

  // Security & static ETag caching checks:
  // 1. Raw encoded path traversal under /v1/* is rejected before upstream fetch (even when HTTP clients don't normalize)
  const http = await import("node:http");
  const baseUrl = new URL(base);
  const rawReq = (opts) => new Promise((resolve, reject) => {
    const rq = http.request({ host: baseUrl.hostname, port: baseUrl.port, ...opts }, (rs) => {
      rs.resume();
      rs.on("end", () => resolve(rs.statusCode));
    });
    rq.on("error", reject);
    rq.end();
  });
  const travStatus = await rawReq({
    path: "/v1/chat/%2e%2e/settings",
    headers: { authorization: `Bearer ${keyA.json.key}` },
  });
  assert.equal(travStatus, 400);

  // 2. Malformed Host header must not throw / crash the HTTP server
  const badHostStatus = await rawReq({ path: "/health", headers: { Host: "bad host:abc" } });
  assert.equal(badHostStatus, 200);

  // 3. Static asset ETag supports 304 Not Modified
  const css1 = await fetch(`${base}/app.css`);
  assert.equal(css1.status, 200);
  const etag = css1.headers.get("etag");
  assert.ok(etag, "app.css must return an ETag");
  const css2 = await fetch(`${base}/app.css`, { headers: { "if-none-match": etag } });
  assert.equal(css2.status, 304);
});

test("immediate plan change updates active cycle and preserves plan history", async (t) => {
  const upstream = await startMockUpstream();
  const oidc = await startMockOidc();
  const gw = await startGateway({
    upstreamUrl: upstream.url,
    oidcClientId: oidc.clientId,
    oidcClientSecret: "test-secret",
    oidcIssuer: oidc.url,
    extra: { MASTER_ALLOWED_MODELS: "model-a,model-b" },
  });
  t.after(async () => {
    await gw.close();
    await oidc.close();
    await upstream.close();
  });

  const { base } = gw;
  const aSess = await adminLogin(base);
  const a = admin(base, aSess.jar, aSess.csrf);

  const starter = (await a.post("/admin/api/plans", {
    name: "starter", monthly_token_allowance: 50000, rpm: 10, allowed_models: ["model-a"],
  })).json;
  const pro = (await a.post("/admin/api/plans", {
    name: "pro", monthly_token_allowance: 500000, rpm: 60, allowed_models: ["model-a", "model-b"],
  })).json;

  const cust = await signIn(base, oidc, { sub: "hist-sub-1", email: "hist@example.com", name: "Hist User" });
  const users = (await a.get("/admin/api/users")).json;
  const userId = users.find((u) => u.user.email === "hist@example.com").user.id;
  assert.equal((await a.post(`/admin/api/users/${userId}/approve`, { plan_id: starter.id })).status, 200);
  const custMe = (await request(base, "/api/me", { jar: cust.jar })).json;

  // Mint key & make one request on starter (model-b blocked initially)
  const keyRes = await request(base, "/api/keys", {
    method: "POST", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf }, body: { name: "k1" },
  });
  assert.equal(keyRes.status, 201);
  const blockedB = await request(base, "/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${keyRes.json.key}` },
    body: { model: "model-b", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(blockedB.status, 403);
  const okA = await request(base, "/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${keyRes.json.key}` },
    body: { model: "model-a", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(okA.status, 200);

  // Immediately switch to pro (keeping usage first, then again with reset_usage)
  const sw1 = await a.post(`/admin/api/users/${userId}/plan`, { plan_id: pro.id, immediate: true });
  assert.equal(sw1.status, 200);
  assert.equal(sw1.json.plan.name, "pro");
  assert.equal(sw1.json.cycle.monthly_token_allowance, 500000);
  assert.ok(sw1.json.cycle.total_tokens > 0);
  assert.equal(sw1.json.cycle.rpm, 60);

  // model-b is immediately unlocked on the existing key
  const okB = await request(base, "/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${keyRes.json.key}` },
    body: { model: "model-b", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(okB.status, 200);

  // Customer portal /api/usage exposes plan_history + cycle plan_name + 7-day daily breakdown,
  // and /api/me exposes per-key used_tokens + requests
  const usage = await request(base, "/api/usage", { jar: cust.jar });
  assert.equal(usage.status, 200);
  assert.equal(usage.json.cycles[0].plan_name, "pro");
  assert.equal(usage.json.plan_history.length, 2);
  assert.equal(usage.json.plan_history[0].plan_name, "pro");
  assert.equal(usage.json.plan_history[0].reason, "immediate");
  assert.equal(usage.json.plan_history[1].plan_name, "starter");
  assert.equal(usage.json.plan_history[1].reason, "approved");
  assert.equal(usage.json.daily.length, 7);
  assert.ok(usage.json.daily[6].tokens > 0, "expected today tokens in daily series");
  assert.ok(usage.json.daily[6].requests >= 1, "expected today requests in daily series");
  assert.ok(Array.isArray(usage.json.models) && usage.json.models.length >= 1, "expected model breakdown in /api/usage");
  assert.ok(usage.json.models[0].tokens > 0, "expected tokens in model breakdown");

  const meRes = await request(base, "/api/me", { jar: cust.jar });
  assert.equal(meRes.status, 200);
  assert.ok(meRes.json.keys[0].used_tokens > 0, "expected per-key used_tokens in /api/me");
  assert.ok(meRes.json.keys[0].requests >= 1, "expected per-key requests in /api/me");

  // Per-key cap & expiry validation + enforcement on customer keys
  const badCap = await request(base, "/api/keys", {
    method: "POST", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
    body: { name: "bad-cap", quota_tokens: 0 },
  });
  assert.equal(badCap.status, 400);
  const badExp = await request(base, "/api/keys", {
    method: "POST", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
    body: { name: "bad-exp", expires_at: "not-a-date" },
  });
  assert.equal(badExp.status, 400);

  const capped = await request(base, "/api/keys", {
    method: "POST", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
    body: { name: "capped", quota_tokens: 1 },
  });
  assert.equal(capped.status, 201);
  const cappedCall = await request(base, "/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${capped.json.key}` },
    body: { model: "model-b", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(cappedCall.status, 429);

  const expired = await request(base, "/api/keys", {
    method: "POST", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
    body: { name: "expired", expires_at: "2020-01-01" },
  });
  assert.equal(expired.status, 201);
  const expiredCall = await request(base, "/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${expired.json.key}` },
    body: { model: "model-b", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(expiredCall.status, 403);

  const byDays = await request(base, "/api/keys", {
    method: "POST", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
    body: { name: "seven-days", quota_tokens: 1_100_000, expires_in_days: 7 },
  });
  assert.equal(byDays.status, 201);
  assert.equal(byDays.json.quota_tokens, 1_100_000);
  assert.ok(Date.parse(byDays.json.expires_at) > Date.now() + 6 * 86400_000);
  const badDays = await request(base, "/api/keys", {
    method: "POST", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
    body: { name: "bad-days", expires_in_days: 0 },
  });
  assert.equal(badDays.status, 400);

  // Rotate API key preserves name & remaining quota_tokens and revokes old key immediately
  const usedBeforeRot = await request(base, "/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${byDays.json.key}` },
    body: { model: "model-b", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(usedBeforeRot.status, 200);
  const rotated = await request(base, `/api/keys/${byDays.json.id}/rotate`, {
    method: "POST", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
  });
  assert.equal(rotated.status, 201, rotated.text);
  assert.equal(rotated.json.name, "seven-days");
  assert.ok(rotated.json.quota_tokens < 1_100_000, "expected rotate to deduct already-used tokens from cap");
  assert.equal(rotated.json.rotated_from, byDays.json.id);
  const rotateAgain = await request(base, `/api/keys/${byDays.json.id}/rotate`, {
    method: "POST", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
  });
  assert.equal(rotateAgain.status, 404);
  const oldCheck = await request(base, "/v1/models", { headers: { authorization: `Bearer ${byDays.json.key}` } });
  assert.equal(oldCheck.status, 403);
  const newCheck = await request(base, "/v1/models", { headers: { authorization: `Bearer ${rotated.json.key}` } });
  assert.equal(newCheck.status, 200);

  // PATCH /api/keys/:id edits name, cap, and expiry in place (and clears when null)
  const patchedKey = await request(base, `/api/keys/${rotated.json.id}`, {
    method: "PATCH", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
    body: { name: "renamed-key", quota_tokens: 2_500_000, expires_in_days: 30 },
  });
  assert.equal(patchedKey.status, 200, patchedKey.text);
  assert.equal(patchedKey.json.name, "renamed-key");
  assert.equal(patchedKey.json.quota_tokens, 2_500_000);
  assert.ok(Date.parse(patchedKey.json.expires_at) > Date.now() + 29 * 86400_000);
  const clearedKey = await request(base, `/api/keys/${rotated.json.id}`, {
    method: "PATCH", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
    body: { quota_tokens: null, expires_in_days: null },
  });
  assert.equal(clearedKey.status, 200);
  assert.equal(clearedKey.json.quota_tokens, null);
  assert.equal(clearedKey.json.expires_at, null);
  const badPatch = await request(base, `/api/keys/${rotated.json.id}`, {
    method: "PATCH", jar: cust.jar, headers: { "x-csrf-token": custMe.csrf },
    body: { quota_tokens: -10 },
  });
  assert.equal(badPatch.status, 400);

  // Admin top-up adds bonus tokens to active cycle without resetting usage
  const beforeTopup = (await a.get(`/admin/api/users/${userId}`)).json.cycle.monthly_token_allowance;
  const topup = await a.post(`/admin/api/users/${userId}/topup`, { tokens: 250_000 });
  assert.equal(topup.status, 200, topup.text);
  assert.equal(topup.json.cycle.monthly_token_allowance, beforeTopup + 250_000);

  // Public status endpoint returns gateway + upstream health without auth
  const st = await request(base, "/api/status");
  assert.equal(st.status, 200, st.text);
  assert.equal(st.json.gateway, "up");
  assert.equal(st.json.upstream, "up");
  assert.ok(st.json.stats_24h.requests >= 1);

  // Immediate switch with reset_usage clears tokens used in current cycle and logs immediate_reset
  const sw2 = await a.post(`/admin/api/users/${userId}/plan`, { plan_id: starter.id, immediate: true, reset_usage: true });
  assert.equal(sw2.status, 200);
  assert.equal(sw2.json.cycle.total_tokens, 0);
  const adminDetail = (await a.get(`/admin/api/users/${userId}`)).json;
  assert.equal(adminDetail.plan_history[0].reason, "immediate_reset");
  assert.equal(adminDetail.plan_history.length, 3);
});
