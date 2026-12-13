// auth.mjs — admin session (HMAC-signed cookie) + gateway key minting/validation.
// No bcrypt/npm: scrypt + timingSafeEqual are in node:crypto.
import { randomBytes, scryptSync, timingSafeEqual, createHmac, createHash } from "node:crypto";

const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS || "";
const SECRET = process.env.SESSION_SECRET || randomBytes(32).toString("hex");
const COOKIE = "gw_session";
const TTL_MS = 12 * 3600_000;

if (!ADMIN_PASS) {
  console.error("[auth] ADMIN_PASS is empty — the dashboard will refuse all logins. Set it in .env");
}

// constant-time string compare that also hides length
export function safeEqual(a, b) {
  const ab = Buffer.from(String(a)), bb = Buffer.from(String(b));
  const len = Math.max(ab.length, bb.length, 1);
  const ap = Buffer.alloc(len), bp = Buffer.alloc(len);
  ab.copy(ap); bb.copy(bp);
  return timingSafeEqual(ap, bp) && ab.length === bb.length;
}

// scrypt hash so a leaked .env variable list still costs an attacker real work
export function hashPassword(pw) {
  const salt = randomBytes(16);
  return salt.toString("hex") + ":" + scryptSync(pw, salt, 32).toString("hex");
}
export function verifyPassword(pw, stored) {
  const [saltHex, hashHex] = String(stored).split(":");
  if (!saltHex || !hashHex) return false;
  const calc = scryptSync(pw, Buffer.from(saltHex, "hex"), 32);
  return timingSafeEqual(calc, Buffer.from(hashHex, "hex"));
}

const sign = (data) => createHmac("sha256", SECRET).update(data).digest("base64url");

export function issueSession() {
  const payload = JSON.stringify({ u: ADMIN_USER, exp: Date.now() + TTL_MS });
  const b64 = Buffer.from(payload).toString("base64url");
  return `${b64}.${sign(b64)}`;
}

export function readSession(cookieHeader) {
  const raw = (cookieHeader || "").split(";").map(s => s.trim()).find(s => s.startsWith(COOKIE + "="));
  if (!raw) return null;
  const val = raw.slice(COOKIE.length + 1);
  const [b64, sig] = val.split(".");
  if (!b64 || !sig) return null;
  if (!safeEqual(sig, sign(b64))) return null;
  try {
    const j = JSON.parse(Buffer.from(b64, "base64url").toString());
    if (!j.exp || Date.now() > j.exp) return null;
    return j;
  } catch { return null; }
}

export const sessionCookie = (token) =>
  `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(TTL_MS / 1000)}${process.env.COOKIE_SECURE === "1" ? "; Secure" : ""}`;
export const clearCookie = () => `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;

export function checkAdminLogin(user, pass) {
  if (!ADMIN_PASS) return false;
  // hash both sides so the comparison is constant-time regardless of input
  const expected = hashPassword(ADMIN_PASS);
  const userOk = safeEqual(user, ADMIN_USER);
  const passOk = verifyPassword(String(pass), expected);
  return userOk && passOk;
}

// ── gateway keys ────────────────────────────────────────────────────────────
export const hashKey = (k) => createHash("sha256").update(k).digest("hex");
export function mintKey() {
  const raw = "sk-gw-" + randomBytes(24).toString("base64url");
  return { raw, hash: hashKey(raw), prefix: raw.slice(0, 11) + "…" + raw.slice(-4) };
}
