// Google account administrator authority: role is pinned to the existing user
// row (immutable id/google_sub), re-read from the DB on every request. A normal
// pending sign-up never gains admin, a removed role/suspension loses it
// immediately, and the legacy password authority keeps working.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  startMockUpstream, startMockOidc, startGateway, adminLogin, signIn, request, Jar,
} from "./helpers.mjs";

const CLIENT_ID = "test-client";
const CLIENT_SECRET = "test-secret";

function dbGet(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  try { return db.prepare(sql).get(...params); } finally { db.close(); }
}
function dbRun(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  try { return db.prepare(sql).run(...params); } finally { db.close(); }
}

test("Google admin authority, pending sign-up and legacy admin coexist", async (t) => {
  const upstream = await startMockUpstream();
  const oidc = await startMockOidc({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const gw = await startGateway({
    oidcClientId: CLIENT_ID, oidcClientSecret: CLIENT_SECRET, oidcIssuer: oidc.url,
    upstreamUrl: upstream.url,
  });
  t.after(async () => {
    await gw.close();
    await oidc.close();
    await upstream.close();
  });
  const { base, dbPath } = gw;

  // ── sign-up UX: ordinary Google login creates a pending account ────────────
  const portal = await request(base, "/portal");
  assert.equal(portal.status, 200);
  const adminPage = await request(base, "/admin");
  assert.equal(adminPage.status, 200);
  for (const [label, html] of [["portal.html", portal.text], ["index.html", adminPage.text]]) {
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length > 0, `${label} should include inline script`);
    for (const m of scripts) {
      assert.doesNotThrow(() => new Function(m[1]), `${label} inline script must parse cleanly`);
    }
  }
  assert.match(adminPage.text, /href="\/auth\/google\/start"[^>]*>[^<]*Google/i,
    "admin login must offer direct Google reauthentication");
  for (const copy of [
    "Masuk atau bikin akun dulu",
    "Masuk / Daftar via Google",
    "pending",
  ]) assert.ok(portal.text.includes(copy), `portal should explain: ${copy}`);

  const adminSignIn = await signIn(base, oidc, {
    sub: "google-admin-sub", email: "owner@example.com", name: "Owner",
  });
  const adminRow = dbGet(dbPath, "SELECT * FROM users WHERE google_sub=?", "google-admin-sub");
  assert.equal(adminRow.status, "pending");
  assert.equal(adminRow.is_admin, 0, "OAuth sign-up must never self-elevate");
  const adminId = adminRow.id;

  let me = await request(base, "/api/me", { jar: adminSignIn.jar });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.status, "pending");
  assert.equal(me.json.user.is_admin, false);
  assert.equal(me.json.cycle, null);

  // Before promotion the ordinary account has no admin authority at all.
  assert.equal((await request(base, "/admin/api/session", { jar: adminSignIn.jar })).status, 401);
  assert.equal((await request(base, "/admin/api/users", { jar: adminSignIn.jar })).status, 401);

  // ── promotion is a DB role on the existing immutable row, no plan required ─
  dbRun(dbPath, "UPDATE users SET is_admin=1 WHERE id=?", adminId);

  const session = await request(base, "/admin/api/session", { jar: adminSignIn.jar });
  assert.equal(session.status, 200, session.text);
  const csrf = session.json.csrf;
  assert.ok(csrf);

  const users = await request(base, "/admin/api/users", { jar: adminSignIn.jar });
  assert.equal(users.status, 200);
  assert.ok(users.json.some((u) => u.user.id === adminId && u.user.is_admin === true));

  // Admin works without a customer plan: still pending, still no cycle.
  me = await request(base, "/api/me", { jar: adminSignIn.jar });
  assert.equal(me.json.user.status, "pending");
  assert.equal(me.json.user.is_admin, true);
  assert.equal(me.json.cycle, null);

  // Admin mutations require the Google session's own CSRF token.
  const noCsrf = await request(base, "/admin/api/plans", {
    method: "POST", jar: adminSignIn.jar, body: { name: "no-csrf", monthly_token_allowance: 10 },
  });
  assert.equal(noCsrf.status, 403);
  const badCsrf = await request(base, "/admin/api/plans", {
    method: "POST", jar: adminSignIn.jar, headers: { "x-csrf-token": "wrong" },
    body: { name: "bad-csrf", monthly_token_allowance: 10 },
  });
  assert.equal(badCsrf.status, 403);
  const plan = await request(base, "/admin/api/plans", {
    method: "POST", jar: adminSignIn.jar, headers: { "x-csrf-token": csrf },
    body: { name: "google-plan", monthly_token_allowance: 1000, allowed_models: ["model-a"], rpm: 60 },
  });
  assert.equal(plan.status, 201, plan.text);
  const planId = plan.json.id;

  // ── ordinary pending user cannot reach any admin API ───────────────────────
  const normalSignIn = await signIn(base, oidc, {
    sub: "google-normal-sub", email: "normal@example.com", name: "Normal",
  });
  const normalRow = dbGet(dbPath, "SELECT * FROM users WHERE google_sub=?", "google-normal-sub");
  const normalMe = await request(base, "/api/me", { jar: normalSignIn.jar });
  assert.equal(normalMe.status, 200);
  assert.equal(normalMe.json.user.status, "pending");
  assert.equal(normalMe.json.user.is_admin, false);
  const normalCsrf = normalMe.json.csrf;
  for (const r of [
    await request(base, "/admin/api/session", { jar: normalSignIn.jar }),
    await request(base, "/admin/api/users", { jar: normalSignIn.jar }),
    await request(base, "/admin/api/keys", { jar: normalSignIn.jar }),
    await request(base, "/admin/api/plans", {
      method: "POST", jar: normalSignIn.jar, headers: { "x-csrf-token": normalCsrf },
      body: { name: "escalate", monthly_token_allowance: 100000000 },
    }),
  ]) assert.equal(r.status, 401, `pending account must not use admin API: ${r.text}`);

  // ── no escalation through the users/keys APIs ──────────────────────────────
  // Approving a user with an extra is_admin field must not write that column.
  const approved = await request(base, `/admin/api/users/${normalRow.id}/approve`, {
    method: "POST", jar: adminSignIn.jar, headers: { "x-csrf-token": csrf },
    body: { plan_id: planId, is_admin: true },
  });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.json.user.status, "active");
  assert.equal(approved.json.user.is_admin, false);
  assert.equal(dbGet(dbPath, "SELECT is_admin FROM users WHERE id=?", normalRow.id).is_admin, 0);

  // A customer key minted with a forged user_id/is_admin stays owned by the
  // signed-in customer and never changes the customer's role.
  const mint = await request(base, "/api/keys", {
    method: "POST", jar: normalSignIn.jar, headers: { "x-csrf-token": normalCsrf },
    body: { name: "my-key", user_id: adminId, is_admin: true },
  });
  assert.equal(mint.status, 201, mint.text);
  const myKeys = await request(base, "/api/keys", { jar: normalSignIn.jar });
  assert.equal(myKeys.json.length, 1);
  assert.equal(myKeys.json[0].user_id, normalRow.id);
  const stillNormal = await request(base, "/api/me", { jar: normalSignIn.jar });
  assert.equal(stillNormal.json.user.is_admin, false);
  assert.equal((await request(base, "/admin/api/users", { jar: normalSignIn.jar })).status, 401);

  // ── role removal and suspension revoke access on the very next request ─────
  dbRun(dbPath, "UPDATE users SET is_admin=0 WHERE id=?", adminId);
  assert.equal((await request(base, "/admin/api/users", { jar: adminSignIn.jar })).status, 401);
  assert.equal((await request(base, "/admin/api/session", { jar: adminSignIn.jar })).status, 401);

  dbRun(dbPath, "UPDATE users SET is_admin=1, status='suspended' WHERE id=?", adminId);
  assert.equal((await request(base, "/admin/api/users", { jar: adminSignIn.jar })).status, 401);

  dbRun(dbPath, "UPDATE users SET status='pending' WHERE id=?", adminId);
  assert.equal((await request(base, "/admin/api/users", { jar: adminSignIn.jar })).status, 200);

  // The role is pinned by row/sub, not by email: a different Google subject
  // claiming the same email is refused and gains nothing.
  const conflict = await signIn(base, oidc, {
    sub: "google-imposter-sub", email: "owner@example.com", name: "Imposter",
  }, { expectOk: false });
  assert.match(conflict.callback.location, /auth_error=email_conflict/);
  assert.ok(!conflict.jar.cookies.has("gw_user"));

  // ── legacy password authority is retained ──────────────────────────────────
  const legacy = await adminLogin(base);
  const legacyUsers = await request(base, "/admin/api/users", { jar: legacy.jar });
  assert.equal(legacyUsers.status, 200);
  const legacyPlan = await request(base, "/admin/api/plans", {
    method: "POST", jar: legacy.jar, headers: { "x-csrf-token": legacy.csrf },
    body: { name: "legacy-plan", monthly_token_allowance: 100 },
  });
  assert.equal(legacyPlan.status, 201, legacyPlan.text);
  assert.equal((await request(base, "/admin/logout", { method: "POST", jar: legacy.jar })).status, 403);
  const legacyLogout = await request(base, "/admin/logout", {
    method: "POST", jar: legacy.jar, headers: { "x-csrf-token": legacy.csrf },
  });
  assert.equal(legacyLogout.status, 302);
  assert.equal((await request(base, "/admin/api/users", { jar: legacy.jar })).status, 401);

  // Endpoint method allowlist is explicit; no other verbs may clear/revoke state.
  for (const method of ["PUT", "DELETE", "OPTIONS", "HEAD"]) {
    const denied = await request(base, "/admin/logout", { method });
    assert.equal(denied.status, 405, `${method} must not be accepted`);
  }

  // Google admin sign-out revokes the customer session as well ─────────────
  const relogin = await signIn(base, oidc, {
    sub: "google-admin-sub", email: "owner@example.com", name: "Owner",
  });
  assert.equal(relogin.callback.location, "/admin", "admin Google login from portal must land directly on /admin");
  const googleCookie = relogin.jar.cookies.get("gw_user");
  const reloginSession = await request(base, "/admin/api/session", { jar: relogin.jar });
  assert.equal(reloginSession.status, 200);
  const out = await request(base, "/admin/logout", {
    method: "POST", jar: relogin.jar, headers: { "x-csrf-token": reloginSession.json.csrf },
  });
  assert.equal(out.status, 302);
  assert.equal((await request(base, "/admin/api/session", { jar: relogin.jar })).status, 401);
  assert.equal((await request(base, "/api/me", { jar: relogin.jar })).status, 401);

  const getLogout = await signIn(base, oidc, {
    sub: "google-admin-sub", email: "owner@example.com", name: "Owner",
  });
  const getToken = getLogout.jar.cookies.get("gw_user");
  const getOut = await request(base, "/admin/logout", {
    jar: getLogout.jar, headers: { origin: base, "sec-fetch-site": "same-origin" },
  });
  assert.equal(getOut.status, 302);
  assert.equal((await request(base, "/api/me", { headers: { cookie: `gw_user=${getToken}` } })).status, 401,
    "GET logout must revoke the presented Google session");

  // Legacy-cookie precedence must not leave a simultaneously presented valid
  // Google session alive after logout.
  const dual = await signIn(base, oidc, {
    sub: "google-admin-sub", email: "owner@example.com", name: "Owner",
  });
  const legacyDual = await adminLogin(base);
  const legacyAndGoogle = new (dual.jar.constructor)();
  legacyAndGoogle.cookies.set("gw_admin", legacyDual.jar.cookies.get("gw_admin"));
  legacyAndGoogle.cookies.set("gw_user", dual.jar.cookies.get("gw_user"));
  const dualOut = await request(base, "/admin/logout", {
    method: "POST", jar: legacyAndGoogle, headers: { "x-csrf-token": legacyDual.csrf },
  });
  assert.equal(dualOut.status, 302);
  const dualGet = await signIn(base, oidc, {
    sub: "google-admin-sub", email: "owner@example.com", name: "Owner",
  });
  const dualGetToken = dualGet.jar.cookies.get("gw_user");
  const dualGetLegacy = await adminLogin(base);
  const dualGetCookies = `gw_admin=${dualGetLegacy.jar.cookies.get("gw_admin")}; gw_user=${dualGetToken}`;
  const dualGetOut = await request(base, "/admin/logout", {
    headers: { cookie: dualGetCookies, origin: base, "sec-fetch-site": "same-origin" },
  });
  assert.equal(dualGetOut.status, 302);
  assert.equal((await request(base, "/api/me", { headers: { cookie: `gw_user=${dualGetToken}` } })).status, 401,
    "dual-cookie GET logout must revoke Google session despite legacy authority");
  assert.equal((await request(base, "/api/me", {
    headers: { cookie: `gw_user=${dualGet.jar.cookies.get("gw_user")}` },
  })).status, 401, "stolen Google cookie must be rejected after dual-cookie GET logout");
  assert.equal((await request(base, "/api/me", {
    headers: { cookie: `gw_user=${googleCookie}` },
  })).status, 401, "stolen Google cookie must be rejected after dual-cookie logout");
  assert.equal((await request(base, "/api/me", {
    headers: { cookie: `gw_user=${dual.jar.cookies.get("gw_user")}` },
  })).status, 401);

  // Google admin authority ends 12h after persisted creation, independently of
  // the ordinary seven-day customer session expiry.
  const fresh = await signIn(base, oidc, {
    sub: "google-admin-sub", email: "owner@example.com", name: "Owner",
  });
  const freshToken = fresh.jar.cookies.get("gw_user");
  assert.ok(freshToken);
  const crypto = await import("node:crypto");
  const tokenHash = crypto.createHash("sha256").update(freshToken).digest("hex");
  const persisted = dbGet(dbPath, "SELECT created_at, expires_at FROM sessions WHERE token_hash=?", tokenHash);
  assert.ok(persisted);
  assert.equal(Date.parse(persisted.expires_at) - Date.parse(persisted.created_at), 7 * 24 * 3600_000);
  assert.equal((await request(base, "/api/me", { jar: fresh.jar })).status, 200);
  dbRun(dbPath, "UPDATE sessions SET created_at=? WHERE token_hash=?",
    new Date(Date.now() + 60_000 - 12 * 3600_000).toISOString(), tokenHash);
  assert.equal((await request(base, "/admin/api/session", { jar: fresh.jar })).status, 200);
  dbRun(dbPath, "UPDATE sessions SET created_at=? WHERE token_hash=?",
    new Date(Date.now() - 12 * 3600_000).toISOString(), tokenHash);
  assert.equal((await request(base, "/admin/api/session", { jar: fresh.jar })).status, 401);
  const expiredWrite = await request(base, "/admin/api/plans", {
    method: "POST", jar: fresh.jar, headers: { "x-csrf-token": session.json.csrf },
    body: { name: "expired-admin-write", monthly_token_allowance: 100 },
  });
  assert.equal(expiredWrite.status, 401, "admin writes must be blocked after 12h");
  assert.equal((await request(base, "/api/me", { jar: fresh.jar })).status, 200);
  dbRun(dbPath, "UPDATE sessions SET created_at='' WHERE token_hash=?", tokenHash);
  assert.equal((await request(base, "/admin/api/session", { jar: fresh.jar })).status, 401);
  dbRun(dbPath, "UPDATE sessions SET created_at='not-a-date' WHERE token_hash=?", tokenHash);
  assert.equal((await request(base, "/admin/api/session", { jar: fresh.jar })).status, 401);

  // Google login started from /admin (gw_oauth_next=/admin) redirects admins to /admin
  // and non-admins to /portal?auth_error=admin_required.
  const adminJar = new Jar();
  adminJar.cookies.set("gw_oauth_next", "/admin");
  await request(oidc.url, "/control", { method: "POST", body: { profile: { sub: "google-admin-sub", email: "owner@example.com", name: "Owner" } } });
  const startAdmin = await request(base, "/auth/google/start", { jar: adminJar });
  assert.equal(startAdmin.status, 302);
  const authAdmin = await fetch(startAdmin.location, { redirect: "manual" });
  const cbUrlAdmin = authAdmin.headers.get("location");
  const cbAdmin = await request(base, new URL(cbUrlAdmin).pathname + new URL(cbUrlAdmin).search, { jar: adminJar });
  assert.equal(cbAdmin.status, 302);
  assert.equal(cbAdmin.location, "/admin", "Google admin login from /admin must land on /admin");

  const userJar = new Jar();
  userJar.cookies.set("gw_oauth_next", "/admin");
  await request(oidc.url, "/control", { method: "POST", body: { profile: { sub: "google-normal-sub", email: "normal@example.com", name: "Normal" } } });
  const startUser = await request(base, "/auth/google/start", { jar: userJar });
  assert.equal(startUser.status, 302);
  const authUser = await fetch(startUser.location, { redirect: "manual" });
  const cbUrlUser = authUser.headers.get("location");
  const cbUser = await request(base, new URL(cbUrlUser).pathname + new URL(cbUrlUser).search, { jar: userJar });
  assert.equal(cbUser.status, 302);
  assert.equal(cbUser.location, "/portal?auth_error=admin_required");

  // ── dual-account back-and-forth without re-login ──────────────────────────
  // 1) Normal customer signed into /portal logs into /admin as Google admin:
  //    /portal keeps the normal customer session and gains has_admin_session=true,
  //    while /admin stays authenticated as Google admin.
  const dualSwitch = await signIn(base, oidc, {
    sub: "google-normal-sub", email: "normal@example.com", name: "Normal",
  });
  dualSwitch.jar.cookies.set("gw_oauth_next", "/admin");
  await request(oidc.url, "/control", { method: "POST", body: { profile: { sub: "google-admin-sub", email: "owner@example.com", name: "Owner" } } });
  const startDualAdmin = await request(base, "/auth/google/start", { jar: dualSwitch.jar });
  const authDualAdmin = await fetch(startDualAdmin.location, { redirect: "manual" });
  const cbDualAdminUrl = new URL(authDualAdmin.headers.get("location"));
  const cbDualAdmin = await request(base, cbDualAdminUrl.pathname + cbDualAdminUrl.search, { jar: dualSwitch.jar });
  assert.equal(cbDualAdmin.status, 302);
  assert.equal(cbDualAdmin.location, "/admin");
  assert.ok(dualSwitch.jar.cookies.has("gw_admin_user"));

  const portalView = await request(base, "/api/me", { jar: dualSwitch.jar });
  assert.equal(portalView.status, 200);
  assert.equal(portalView.json.user.email, "normal@example.com");
  assert.equal(portalView.json.has_admin_session, true);

  const adminView = await request(base, "/admin/api/session", { jar: dualSwitch.jar });
  assert.equal(adminView.status, 200);
  assert.ok(adminView.json.csrf);

  // Signing out of /portal only clears gw_user, keeping /admin active.
  await request(base, "/api/logout", {
    method: "POST", jar: dualSwitch.jar, headers: { "x-csrf-token": portalView.json.csrf },
  });
  assert.equal((await request(base, "/api/me", { jar: dualSwitch.jar })).status, 401);
  assert.equal((await request(base, "/admin/api/session", { jar: dualSwitch.jar })).status, 200);

  // Signing out of /admin revokes gw_admin_user too.
  await request(base, "/admin/logout", {
    method: "POST", jar: dualSwitch.jar, headers: { "x-csrf-token": adminView.json.csrf },
  });
  assert.equal((await request(base, "/admin/api/session", { jar: dualSwitch.jar })).status, 401);

  // 2) Password admin login when a single Google admin user exists also opens /portal.
  const passAdmin = await adminLogin(base);
  const passMe = await request(base, "/api/me", { jar: passAdmin.jar });
  assert.equal(passMe.status, 200);
  assert.equal(passMe.json.user.email, "owner@example.com");
  assert.equal(passMe.json.has_admin_session, true);
  assert.equal((await request(base, "/admin/api/session", { jar: passAdmin.jar })).status, 200);

  // ── username/password registration & login (without Google) ───────────────
  assert.equal((await request(base, "/auth/register", {
    method: "POST", body: { username: "bad@user", password: "password123" },
  })).status, 400);
  assert.equal((await request(base, "/auth/register", {
    method: "POST", body: { username: "okuser", password: "short" },
  })).status, 400);

  const regJar = new Jar();
  const reg = await request(base, "/auth/register", {
    method: "POST", jar: regJar,
    body: { username: "fhai.local", name: "Fhai Local", password: "secret-password-99" },
  });
  assert.equal(reg.status, 201, reg.text);
  assert.equal(reg.json.user.username, "fhai.local");
  assert.equal(reg.json.user.status, "pending");
  assert.equal(reg.json.user.is_admin, false);
  assert.equal(reg.json.user.auth_type, "password");
  assert.ok(regJar.cookies.has("gw_user"));

  // Duplicate username (case-insensitive) is rejected.
  assert.equal((await request(base, "/auth/register", {
    method: "POST", body: { username: "FHAI.LOCAL", password: "secret-password-99" },
  })).status, 409);

  // Pending password account sees /api/me, cannot access admin or mint keys yet.
  const regMe = await request(base, "/api/me", { jar: regJar });
  assert.equal(regMe.status, 200);
  assert.equal(regMe.json.user.status, "pending");
  assert.equal((await request(base, "/admin/api/session", { jar: regJar })).status, 401);
  assert.equal((await request(base, "/api/keys", {
    method: "POST", jar: regJar, headers: { "x-csrf-token": regMe.json.csrf }, body: { name: "nope" },
  })).status, 403);

  // Wrong credentials fail cleanly; valid login works after logout.
  assert.equal((await request(base, "/auth/login", {
    method: "POST", body: { username: "fhai.local", password: "wrong-password" },
  })).status, 401);
  assert.equal((await request(base, "/auth/login", {
    method: "POST", body: { username: "unknown-user", password: "secret-password-99" },
  })).status, 401);

  const loginJar = new Jar();
  const pwLogin = await request(base, "/auth/login", {
    method: "POST", jar: loginJar,
    body: { username: "FHAI.LOCAL", password: "secret-password-99" },
  });
  assert.equal(pwLogin.status, 200, pwLogin.text);
  assert.ok(loginJar.cookies.has("gw_user"));

  // Admin approves the password user, then the user can mint API keys.
  const apLocal = await request(base, `/admin/api/users/${reg.json.user.id}/approve`, {
    method: "POST", jar: passAdmin.jar, headers: { "x-csrf-token": passAdmin.csrf },
    body: { plan_id: planId },
  });
  assert.equal(apLocal.status, 200, apLocal.text);
  const activeMe = await request(base, "/api/me", { jar: loginJar });
  assert.equal(activeMe.json.user.status, "active");
  const localKey = await request(base, "/api/keys", {
    method: "POST", jar: loginJar, headers: { "x-csrf-token": activeMe.json.csrf },
    body: { name: "local-key" },
  });
  assert.equal(localKey.status, 201, localKey.text);

  // ── bidirectional sync between local and Google accounts ──────────────────
  // A) Local user links a fresh Google account -> preserves user.id, keys, plan, cycle.
  const linkStart = await request(base, "/api/account/link-google", {
    method: "POST", jar: loginJar, headers: { "x-csrf-token": activeMe.json.csrf }, body: {},
  });
  assert.equal(linkStart.status, 200, linkStart.text);
  await request(oidc.url, "/control", {
    method: "POST",
    body: { profile: { sub: "fhai-google-sub", email: "fhai.linked@example.com", name: "Fhai Google" } },
  });
  const linkAuth = await fetch(linkStart.json.url, { redirect: "manual" });
  const linkCbUrl = new URL(linkAuth.headers.get("location"));
  const linkCb = await request(base, linkCbUrl.pathname + linkCbUrl.search, { jar: loginJar });
  assert.equal(linkCb.status, 302);
  assert.equal(linkCb.location, "/portal?linked=google");

  const syncedMe = await request(base, "/api/me", { jar: loginJar });
  assert.equal(syncedMe.json.user.id, reg.json.user.id);
  assert.equal(syncedMe.json.user.username, "fhai.local");
  assert.equal(syncedMe.json.user.email, "fhai.linked@example.com");
  assert.equal(syncedMe.json.user.auth_type, "synced");
  assert.equal(syncedMe.json.user.has_google, true);
  assert.equal(syncedMe.json.user.has_password, true);
  assert.equal(syncedMe.json.keys.length, 1);

  // Signing in via Google later hits the exact same account & keys.
  const viaGoogle = await signIn(base, oidc, {
    sub: "fhai-google-sub", email: "fhai.linked@example.com", name: "Fhai Google",
  });
  const viaGoogleMe = await request(base, "/api/me", { jar: viaGoogle.jar });
  assert.equal(viaGoogleMe.json.user.id, reg.json.user.id);
  assert.equal(viaGoogleMe.json.keys.length, 1);

  // Linking a Google account already owned by another user is blocked cleanly.
  const conflictUser = await request(base, "/auth/register", {
    method: "POST", jar: new Jar(),
    body: { username: "other.local", password: "other-password-99" },
  });
  assert.equal(conflictUser.status, 201);
  const conflictJar = new Jar();
  const cLogin = await request(base, "/auth/login", {
    method: "POST", jar: conflictJar, body: { username: "other.local", password: "other-password-99" },
  });
  const cLinkStart = await request(base, "/api/account/link-google", {
    method: "POST", jar: conflictJar, headers: { "x-csrf-token": cLogin.json.csrf }, body: {},
  });
  await request(oidc.url, "/control", {
    method: "POST",
    body: { profile: { sub: "google-admin-sub", email: "owner@example.com", name: "Owner" } },
  });
  const cAuth = await fetch(cLinkStart.json.url, { redirect: "manual" });
  const cCbUrl = new URL(cAuth.headers.get("location"));
  const cCb = await request(base, cCbUrl.pathname + cCbUrl.search, { jar: conflictJar });
  assert.equal(cCb.status, 302);
  assert.equal(cCb.location, "/portal?auth_error=google_already_linked");

  // B) Google admin adds local username + password -> can log in with either method.
  const gAdmin = await signIn(base, oidc, {
    sub: "google-admin-sub", email: "owner@example.com", name: "Owner",
  });
  const gAdminMe = await request(base, "/api/me", { jar: gAdmin.jar });
  const setCreds = await request(base, "/api/account/credentials", {
    method: "POST", jar: gAdmin.jar, headers: { "x-csrf-token": gAdminMe.json.csrf },
    body: { username: "owner.local", password: "owner-sync-pass-123" },
  });
  assert.equal(setCreds.status, 200, setCreds.text);
  assert.equal(setCreds.json.user.auth_type, "synced");

  // Wrong current_password is rejected when changing an existing password.
  assert.equal((await request(base, "/api/account/credentials", {
    method: "POST", jar: gAdmin.jar, headers: { "x-csrf-token": gAdminMe.json.csrf },
    body: { username: "owner.local", current_password: "wrong", password: "new-sync-pass-123" },
  })).status, 403);

  // Logging in with synced local credentials opens both /portal and /admin for the same user.
  const localAdminJar = new Jar();
  const localAdminLogin = await request(base, "/auth/login", {
    method: "POST", jar: localAdminJar,
    body: { username: "owner.local", password: "owner-sync-pass-123" },
  });
  assert.equal(localAdminLogin.status, 200, localAdminLogin.text);
  assert.equal(localAdminLogin.json.user.id, adminId);
  assert.equal((await request(base, "/admin/api/session", { jar: localAdminJar })).status, 200);

  // /admin/login form also accepts the synced admin's local username + password.
  const directAdminJar = new Jar();
  const directAdmin = await request(base, "/admin/login", {
    method: "POST", jar: directAdminJar,
    body: { user: "owner.local", pass: "owner-sync-pass-123" },
  });
  assert.equal(directAdmin.status, 200, directAdmin.text);
  assert.equal((await request(base, "/admin/api/session", { jar: directAdminJar })).status, 200);

  // ── live SSE telemetry (/api/events & /admin/api/events) ──────────────────
  assert.equal((await request(base, "/api/events")).status, 401);
  assert.equal((await request(base, "/admin/api/events")).status, 401);

  const ac = new AbortController();
  const custEvRes = await fetch(base + "/api/events", {
    headers: { cookie: loginJar.header() },
    signal: ac.signal,
  });
  assert.equal(custEvRes.status, 200);
  assert.match(custEvRes.headers.get("content-type") || "", /text\/event-stream/);
  const reader = custEvRes.body.getReader();
  const dec = new TextDecoder();
  let sseText = "";
  const readUntil = async (needle) => {
    const deadline = Date.now() + 5000;
    while (!sseText.includes(needle) && Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      sseText += dec.decode(value, { stream: true });
    }
  };
  await readUntil("event: init");
  assert.ok(sseText.includes("event: init"));

  // Trigger a live completion with localKey and verify start + done events arrive.
  const liveCall = await request(base, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${localKey.json.key}` },
    body: { model: "model-a", max_tokens: 64, messages: [{ role: "user", content: "ping live" }] },
  });
  assert.equal(liveCall.status, 200, liveCall.text);
  await readUntil("event: done");
  ac.abort();
  await reader.cancel().catch(() => {});
  assert.ok(sseText.includes("event: start"), "expected start event in SSE stream");
  assert.ok(sseText.includes("event: done"), "expected done event in SSE stream");
  assert.ok(sseText.includes('"model":"model-a"'));
  assert.ok(sseText.includes('"input_tokens":'));
  assert.ok(sseText.includes('"output_tokens":'));

  // ── admin account management (PATCH /admin/api/users/:id & force logout) ──
  const adminPatch = await request(base, `/admin/api/users/${reg.json.user.id}`, {
    method: "PATCH", jar: directAdminJar, headers: { "x-csrf-token": directAdmin.json.csrf },
    body: { name: "Fhai Renamed", username: "fhai.renamed", password: "admin-reset-pass-99" },
  });
  assert.equal(adminPatch.status, 200, adminPatch.text);
  assert.equal(adminPatch.json.user.name, "Fhai Renamed");
  assert.equal(adminPatch.json.user.username, "fhai.renamed");
  // Old session was revoked on password reset.
  assert.equal((await request(base, "/api/me", { jar: loginJar })).status, 401);

  const relogLocal = new Jar();
  const relogRes = await request(base, "/auth/login", {
    method: "POST", jar: relogLocal,
    body: { username: "fhai.renamed", password: "admin-reset-pass-99" },
  });
  assert.equal(relogRes.status, 200, relogRes.text);
  assert.equal((await request(base, "/api/me", { jar: relogLocal })).status, 200);

  const forceOut = await request(base, `/admin/api/users/${reg.json.user.id}/logout`, {
    method: "POST", jar: directAdminJar, headers: { "x-csrf-token": directAdmin.json.csrf },
  });
  assert.equal(forceOut.status, 200, forceOut.text);
  assert.ok(forceOut.json.revoked >= 1);
  assert.equal((await request(base, "/api/me", { jar: relogLocal })).status, 401);
});
