import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { verifyIdToken, pkcePair, safeEqual } from "../src/auth.mjs";
const hashToken = (t) => createHash("sha256").update(t).digest("hex");

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", use: "sig", alg: "RS256" };
const keys = [jwk];

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function jwt(claims, { kid = "test-key", alg = "RS256", tamper = false } = {}) {
  const head = b64({ alg, kid, typ: "JWT" });
  const body = b64(claims);
  const data = `${head}.${body}`;
  let sig = sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
  if (tamper) sig = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
  return `${data}.${sig}`;
}
const now = Math.floor(Date.now() / 1000);
const base = {
  iss: "https://accounts.google.com", aud: "client-123", azp: "client-123",
  sub: "google-sub-1", email: "user@example.com", email_verified: true,
  nonce: "nonce-abc", iat: now - 10, exp: now + 300,
};
const opts = { issuer: "https://accounts.google.com", clientId: "client-123", nonce: "nonce-abc", keys };

test("valid ID token is accepted", () => {
  const c = verifyIdToken(jwt(base), opts);
  assert.equal(c.sub, "google-sub-1");
  assert.equal(c.email, "user@example.com");
});

test("accepts Google's historical issuer form", () => {
  const c = verifyIdToken(jwt({ ...base, iss: "accounts.google.com" }), opts);
  assert.equal(c.sub, "google-sub-1");
});

test("bad signature is rejected", () => {
  assert.throws(() => verifyIdToken(jwt(base, { tamper: true }), opts), /bad ID token signature/);
});

test("unknown key id is rejected", () => {
  assert.throws(() => verifyIdToken(jwt(base, { kid: "other" }), opts), /unknown ID token signing key/);
});

test("non-RS256 algorithm is rejected", () => {
  assert.throws(() => verifyIdToken(jwt(base, { alg: "HS256" }), opts), /unsupported ID token algorithm/);
});

test("wrong issuer is rejected", () => {
  assert.throws(() => verifyIdToken(jwt({ ...base, iss: "https://evil.example" }), opts), /wrong ID token issuer/);
});

test("wrong audience is rejected", () => {
  assert.throws(() => verifyIdToken(jwt({ ...base, aud: "other-client" }), opts), /wrong ID token audience/);
});

test("wrong authorized party is rejected", () => {
  assert.throws(() => verifyIdToken(jwt({ ...base, azp: "other" }), opts), /wrong authorized party/);
});

test("expired token is rejected", () => {
  assert.throws(() => verifyIdToken(jwt({ ...base, exp: now - 120 }), opts), /expired/);
});

test("future issued-at is rejected", () => {
  assert.throws(() => verifyIdToken(jwt({ ...base, iat: now + 600 }), opts), /issued in the future/);
});

test("wrong nonce is rejected", () => {
  assert.throws(() => verifyIdToken(jwt({ ...base, nonce: "different" }), opts), /wrong ID token nonce/);
});

test("missing/empty nonce is rejected", () => {
  const { nonce, ...noNonce } = base;
  assert.throws(() => verifyIdToken(jwt(noNonce), opts), /wrong ID token nonce/);
});

test("unverified email is rejected", () => {
  assert.throws(() => verifyIdToken(jwt({ ...base, email_verified: false }), opts), /not verified/);
});

test("missing subject is rejected", () => {
  assert.throws(() => verifyIdToken(jwt({ ...base, sub: "" }), opts), /missing subject/);
});

test("audience array requires matching azp", () => {
  assert.throws(() => verifyIdToken(jwt({ ...base, aud: ["client-123", "other"], azp: "other" }), opts), /authorized party/);
  assert.equal(verifyIdToken(jwt({ ...base, aud: ["client-123", "other"] }), opts).sub, "google-sub-1");
});

test("malformed compact JWT is rejected", () => {
  assert.throws(() => verifyIdToken("not-a-jwt", opts), /not a compact JWT/);
  assert.throws(() => verifyIdToken("a.b", opts), /not a compact JWT/);
});

test("PKCE S256 challenge matches verifier and is unique per flow", () => {
  const a = pkcePair(), b = pkcePair();
  assert.notEqual(a.verifier, b.verifier);
  assert.equal(a.challenge, createHash("sha256").update(a.verifier).digest("base64url"));
  assert.notEqual(a.challenge, b.challenge);
});

test("constant-time compare and token hashing", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(hashToken("t").length, 64);
});
