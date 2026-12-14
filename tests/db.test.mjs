import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "9rkeys-db-"));
process.env.DB_PATH = join(dir, "gateway.db");
process.env.SKIP_DB_BACKUP = "1";
const m = await import("../src/db.mjs");
const { db } = m;

function insertUser(id, email) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO users(id,google_sub,email,email_verified,name,status,is_admin,created_at,updated_at,cycle_timezone)
    VALUES (?,?,?,?,?, 'pending',0,?,?, 'Asia/Jakarta')`)
    .run(id, "sub-" + id, email, 1, email, now, now);
}

test("malformed allowed_models fails closed, absent means unrestricted", () => {
  assert.equal(m.allowedSet({ allowed_models: null }), null);
  assert.equal(m.allowedSet({ allowed_models: "" }), null);
  assert.equal(m.allowedSet({ allowed_models: '{bad' }).size, 0);
  assert.equal(m.allowedSet({ allowed_models: '"not-an-array"' }).size, 0);
  assert.equal(m.allowedSet({ allowed_models: "[]" }).size, 0);
  assert.deepEqual([...m.allowedSet({ allowed_models: '["model-a"]' })], ["model-a"]);
});

test("request_log retention compares ISO timestamps correctly at the boundary", () => {
  const old = new Date(Date.now() - 90 * 86400_000 - 60_000).toISOString();
  db.prepare(`INSERT INTO request_log(key_id,ts,model,stream,status,input_tokens,output_tokens,total_tokens)
              VALUES (NULL, ?, 'm', 0, 200, 1, 1, 2)`).run(old);
  const fresh = new Date().toISOString();
  db.prepare(`INSERT INTO request_log(key_id,ts,model,stream,status,input_tokens,output_tokens,total_tokens)
              VALUES (NULL, ?, 'm', 0, 200, 1, 1, 2)`).run(fresh);
  assert.equal(m.pruneLog(90), 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM request_log").get().n, 1);
});

test("session last_seen is not rewritten on every request", async () => {
  insertUser("u-session", "session@example.com");
  const sess = m.createSession("u-session");
  const first = m.getSession(sess.token);
  const before = first.session.last_seen_at;
  await new Promise((r) => setTimeout(r, 30));
  const second = m.getSession(sess.token);
  assert.equal(second.session.last_seen_at, before);

  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  db.prepare("UPDATE sessions SET last_seen_at=? WHERE token_hash=?").run(old, m.hashToken(sess.token));
  const third = m.getSession(sess.token);
  assert.ok(Date.parse(third.session.last_seen_at) > Date.parse(old));
});
