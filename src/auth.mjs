// auth.mjs — admin authority, Google OIDC, opaque customer sessions, key minting.
// Node built-ins only: scrypt/HMAC/sha256/RSA verification/RSA JWK import.
import {
  randomBytes, scrypt, timingSafeEqual, createHmac, createHash,
  createPublicKey, verify as cryptoVerify,
} from "node:crypto";
import { promisify } from "node:util";
const scryptAsync = promisify(scrypt);

const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS || "";
const SECRET = process.env.SESSION_SECRET || randomBytes(32).toString("hex");
const ADMIN_COOKIE = "gw_admin";
const ADMIN_USER_COOKIE = "gw_admin_user";
const LEGACY_ADMIN_COOKIE = "gw_session";   // accepted so an upgrade does not log admins out
const USER_COOKIE = "gw_user";
const OAUTH_COOKIE = "gw_oauth_tx";
const OAUTH_NEXT_COOKIE = "gw_oauth_next";
const TTL_MS = 12 * 3600_000;

if (!ADMIN_PASS) {
  console.error("[auth] ADMIN_PASS is empty — the dashboard will refuse all logins. Set it in .env");
}
if (!process.env.SESSION_SECRET) {
  console.error("[auth] SESSION_SECRET is empty - using a random secret; legacy admin sessions will reset on restart. Set it in .env");
}

// constant-time string compare that also hides length
export function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? "")), bb = Buffer.from(String(b ?? ""));
  const len = Math.max(ab.length, bb.length, 1);
  const ap = Buffer.alloc(len), bp = Buffer.alloc(len);
  ab.copy(ap); bb.copy(bp);
  return timingSafeEqual(ap, bp) && ab.length === bb.length;
}

export async function hashPassword(pw) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(pw, salt, 32);
  return salt.toString("hex") + ":" + hash.toString("hex");
}
export async function verifyPassword(pw, stored) {
  const [saltHex, hashHex] = String(stored).split(":");
  if (!saltHex || !hashHex) return false;
  const calc = await scryptAsync(pw, Buffer.from(saltHex, "hex"), 32);
  return timingSafeEqual(calc, Buffer.from(hashHex, "hex"));
}

// Precompute once, asynchronously. Login only performs one async scrypt, so a
// flood cannot block the event loop with synchronous 34ms work per attempt.
const ADMIN_HASH_PROMISE = ADMIN_PASS ? hashPassword(ADMIN_PASS) : Promise.resolve("");

// ── admin session (separate authority from customers) ───────────────────────
const sign = (data) => createHmac("sha256", SECRET).update(data).digest("base64url");

export function issueSession() {
  const csrf = randomBytes(24).toString("base64url");
  const payload = JSON.stringify({ u: ADMIN_USER, kind: "admin", csrf, exp: Date.now() + TTL_MS });
  const b64 = Buffer.from(payload).toString("base64url");
  return { token: `${b64}.${sign(b64)}`, csrf };
}

export function readSession(cookieHeader) {
  const cookies = parseCookies(cookieHeader);
  const val = cookies[ADMIN_COOKIE] || cookies[LEGACY_ADMIN_COOKIE];
  if (!val) return null;
  const [b64, sig] = val.split(".");
  if (!b64 || !sig) return null;
  if (!safeEqual(sig, sign(b64))) return null;
  try {
    const j = JSON.parse(Buffer.from(b64, "base64url").toString());
    if (!j.exp || Date.now() > j.exp || j.kind !== "admin") return null;
    return j;
  } catch { return null; }
}

const secureSuffix = () =>
  (process.env.COOKIE_SECURE === "1" || String(process.env.PUBLIC_BASE_URL || "").startsWith("https://"))
    ? "; Secure" : "";

export const sessionCookie = (token) =>
  `${ADMIN_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(TTL_MS / 1000)}${secureSuffix()}`;
export const clearCookie = () => [
  `${ADMIN_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureSuffix()}`,
  `${LEGACY_ADMIN_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureSuffix()}`,
];

export async function checkAdminLogin(user, pass) {
  if (!ADMIN_PASS) return false;
  const expected = await ADMIN_HASH_PROMISE;
  const userOk = safeEqual(user, ADMIN_USER);
  const passOk = await verifyPassword(String(pass), expected);
  return userOk && passOk;
}

// ── cookies + CSRF ──────────────────────────────────────────────────────────
export function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    if (name) out[name] = part.slice(i + 1).trim();
  }
  return out;
}

export const userCookie = (token, maxAgeSeconds = 7 * 24 * 3600) =>
  `${USER_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secureSuffix()}`;
export const clearUserCookie = () =>
  `${USER_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureSuffix()}`;
export const adminUserCookie = (token, maxAgeSeconds = Math.floor(TTL_MS / 1000)) =>
  `${ADMIN_USER_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secureSuffix()}`;
export const clearAdminUserCookie = () =>
  `${ADMIN_USER_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureSuffix()}`;
export const oauthTxCookie = (token) =>
  `${OAUTH_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/auth/google; Max-Age=600${secureSuffix()}`;
export const clearOauthTxCookie = () =>
  `${OAUTH_COOKIE}=; HttpOnly; SameSite=Lax; Path=/auth/google; Max-Age=0${secureSuffix()}`;

export const userTokenFrom = (req) => parseCookies(req.headers.cookie)[USER_COOKIE] || null;
export const adminUserTokenFrom = (req) => parseCookies(req.headers.cookie)[ADMIN_USER_COOKIE] || null;
export const oauthTxFrom = (req) => parseCookies(req.headers.cookie)[OAUTH_COOKIE] || null;
export const oauthNextFrom = (req) => parseCookies(req.headers.cookie)[OAUTH_NEXT_COOKIE] || null;
export const clearOauthNextCookies = () => [
  `${OAUTH_NEXT_COOKIE}=; SameSite=Lax; Path=/; Max-Age=0`,
  `${OAUTH_NEXT_COOKIE}=; SameSite=Lax; Path=/auth/google; Max-Age=0`,
];

// Same-origin check plus a session-bound CSRF token. Both are required for
// cookie-authenticated mutations.
export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const o = new URL(origin);
    const host = String(req.headers.host || "");
    const base = process.env.PUBLIC_BASE_URL ? new URL(process.env.PUBLIC_BASE_URL) : null;
    return o.host === host || Boolean(base && o.host === base.host);
  } catch { return false; }
}

// GET compatibility for logout is read-only and safe only same-origin. Browsers
// send Sec-Fetch-Site; when present it must be same-origin or a direct navigation.
export function safeGetRequest(req) {
  const origin = req.headers.origin;
  const sfs = req.headers["sec-fetch-site"];
  if (!origin && !sfs) return false;
  if (typeof sfs === "string" && !["same-origin", "none"].includes(sfs)) return false;
  return sameOrigin(req);
}

export function mutationAllowed(req, expectedCsrf) {
  if (!sameOrigin(req)) return false;
  const got = req.headers["x-csrf-token"];
  return typeof got === "string" && safeEqual(got, expectedCsrf);
}

// ── PKCE / OAuth transaction material ───────────────────────────────────────
export const pkcePair = () => {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
};
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

export function googleConfig() {
  const baseUrl = String(process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  return {
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    issuer: process.env.GOOGLE_ISSUER || "https://accounts.google.com",
    authUrl: process.env.GOOGLE_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: process.env.GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token",
    jwksUrl: process.env.GOOGLE_JWKS_URL || "https://www.googleapis.com/oauth2/v3/certs",
    redirectUri: `${baseUrl}/auth/google/callback`,
    baseUrl,
  };
}

export const googleConfigured = () => {
  const c = googleConfig();
  return Boolean(c.clientId && c.clientSecret && c.baseUrl);
};

export function buildGoogleAuthUrl({ state, nonce, challenge }) {
  const c = googleConfig();
  const u = new URL(c.authUrl);
  u.searchParams.set("client_id", c.clientId);
  u.searchParams.set("redirect_uri", c.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", "openid email profile");
  u.searchParams.set("state", state);
  u.searchParams.set("nonce", nonce);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("prompt", "select_account");
  return u.toString();
}

export async function exchangeGoogleCode({ code, verifier }) {
  const c = googleConfig();
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: c.clientId,
    client_secret: c.clientSecret,
    redirect_uri: c.redirectUri,
    code_verifier: verifier,
  });
  let r;
  try {
    r = await fetch(c.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw Object.assign(new Error("token endpoint unreachable"), { code: "TOKEN_UNREACHABLE" });
  }
  if (!r.ok) throw Object.assign(new Error("token exchange rejected"), { code: "TOKEN_REJECTED" });
  let j;
  try { j = await r.json(); } catch { throw Object.assign(new Error("token endpoint returned invalid JSON"), { code: "TOKEN_BAD_JSON" }); }
  if (!j || typeof j.id_token !== "string") throw Object.assign(new Error("token response missing id_token"), { code: "TOKEN_NO_ID" });
  return j;
}

// ── ID token verification ───────────────────────────────────────────────────
const b64json = (s) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

const jwksCache = new Map(); // url -> {expires, keys}

export async function fetchJwks(url, { now = Date.now(), force = false } = {}) {
  const hit = jwksCache.get(url);
  if (!force && hit && hit.expires > now) return hit.keys;
  let r;
  try {
    r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw Object.assign(new Error("JWKS unreachable"), { code: "JWKS_UNREACHABLE" });
  }
  if (!r.ok) throw Object.assign(new Error("JWKS rejected"), { code: "JWKS_REJECTED" });
  const j = await r.json();
  if (!j || !Array.isArray(j.keys)) throw Object.assign(new Error("JWKS malformed"), { code: "JWKS_MALFORMED" });
  jwksCache.set(url, { expires: now + 5 * 60_000, keys: j.keys });
  return j.keys;
}

export function verifyIdToken(idToken, { issuer, clientId, nonce, keys, now = Date.now(), clockSkewSec = 60 }) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw new Error("ID token is not a compact JWT");
  const [headB64, payloadB64, sigB64] = parts;

  let header, claims;
  try { header = b64json(headB64); } catch { throw new Error("bad ID token header"); }
  try { claims = b64json(payloadB64); } catch { throw new Error("bad ID token payload"); }

  if (header.alg !== "RS256") throw new Error("unsupported ID token algorithm");
  if (!header.kid) throw new Error("ID token missing key id");
  if (!Array.isArray(keys)) throw new Error("JWKS keys unavailable");

  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("unknown ID token signing key");
  if (jwk.kty !== "RSA") throw new Error("signing key is not RSA");
  if (jwk.use && jwk.use !== "sig") throw new Error("signing key is not for signatures");

  let key;
  try { key = createPublicKey({ key: jwk, format: "jwk" }); }
  catch { throw new Error("could not import signing key"); }

  const signingInput = Buffer.from(`${headB64}.${payloadB64}`);
  const sig = Buffer.from(sigB64, "base64url");
  const ok = cryptoVerify("RSA-SHA256", signingInput, key, sig);
  if (!ok) throw new Error("bad ID token signature");

  const nowSec = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || nowSec >= claims.exp + clockSkewSec) throw new Error("ID token expired");
  if (typeof claims.iat !== "number" || claims.iat > nowSec + clockSkewSec) throw new Error("ID token issued in the future");
  if (claims.nbf != null && (typeof claims.nbf !== "number" || nowSec + clockSkewSec < claims.nbf)) throw new Error("ID token not active");

  const expectedIssuers = [issuer];
  if (issuer === "https://accounts.google.com") expectedIssuers.push("accounts.google.com");
  if (!expectedIssuers.includes(claims.iss)) throw new Error("wrong ID token issuer");

  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(clientId)) throw new Error("wrong ID token audience");
  if (Array.isArray(claims.aud) && claims.azp != null && claims.azp !== clientId) throw new Error("wrong authorized party");
  if (claims.azp != null && claims.azp !== clientId) throw new Error("wrong authorized party");

  if (typeof claims.nonce !== "string" || !safeEqual(claims.nonce, nonce)) throw new Error("wrong ID token nonce");
  if (typeof claims.sub !== "string" || claims.sub.length < 3) throw new Error("ID token missing subject");
  if (typeof claims.email !== "string" || !claims.email.includes("@")) throw new Error("ID token missing email");
  if (claims.email_verified !== true) throw new Error("Google account email is not verified");

  return claims;
}

// Verify with the cached JWKS; if the token names a key we do not know, force a
// refetch once to handle Google key rotation without waiting out the cache.
export async function verifyIdTokenWithJwks(idToken, {
  issuer, clientId, nonce, jwksUrl, now = Date.now(), clockSkewSec = 60,
}) {
  const keys = await fetchJwks(jwksUrl);
  try {
    return verifyIdToken(idToken, { issuer, clientId, nonce, keys, now, clockSkewSec });
  } catch (err) {
    if (!/unknown ID token signing key/.test(err?.message || "")) throw err;
    const fresh = await fetchJwks(jwksUrl, { force: true });
    return verifyIdToken(idToken, { issuer, clientId, nonce, keys: fresh, now, clockSkewSec });
  }
}

// ── gateway keys ────────────────────────────────────────────────────────────
export const hashKey = (k) => createHash("sha256").update(k).digest("hex");
export function mintKey() {
  const raw = "sk-gw-" + randomBytes(24).toString("base64url");
  return { raw, hash: hashKey(raw), prefix: raw.slice(0, 11) + "…" + raw.slice(-4) };
}
