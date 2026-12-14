import test from "node:test";
import assert from "node:assert/strict";
import { clientIp, normalizeIp, parseTrustedProxies } from "../src/net.mjs";
import { WindowCounter } from "../src/ratelimit.mjs";

const req = (headers = {}, remote = "127.0.0.1") => ({ headers, socket: { remoteAddress: remote } });
const loopback = parseTrustedProxies("127.0.0.1/32,::1/128");

test("invalid trusted proxy CIDRs fail loudly", () => {
  assert.throws(() => parseTrustedProxies("10.0.0.0/33"), /invalid trusted proxy CIDR: 10\.0\.0\.0\/33/);
  assert.throws(() => parseTrustedProxies("not-an-ip"), /invalid trusted proxy CIDR/);
});

test("IP normalization handles uppercase mapped addresses and malformed brackets", () => {
  assert.equal(normalizeIp("::FFFF:203.0.113.9"), "203.0.113.9");
  assert.equal(normalizeIp("[::1]:443"), "::1");
  assert.equal(normalizeIp("[::1]junk"), "");
  assert.equal(normalizeIp("fe80::1%eth0"), "fe80::1");
});

test("forwarding headers are ignored without a trusted peer", () => {
  const spoof = {
    "x-9rkeys-client-ip": "203.0.113.9",
    "x-forwarded-for": "203.0.113.9",
    "cf-connecting-ip": "198.51.100.7",
  };
  assert.equal(clientIp(req(spoof, "192.0.2.10"), loopback), "192.0.2.10");
});

test("trusted peer accepts only the dedicated proxy header", () => {
  assert.equal(clientIp(req({ "x-9rkeys-client-ip": "203.0.113.9" }, "127.0.0.1"), loopback), "203.0.113.9");
  assert.equal(clientIp(req({ "x-9rkeys-client-ip": "::ffff:203.0.113.9" }, "127.0.0.1"), loopback), "203.0.113.9");
  // Client-supplied generic headers alone are never trusted.
  assert.equal(clientIp(req({ "x-forwarded-for": "203.0.113.9", "cf-connecting-ip": "198.51.100.7" }, "127.0.0.1"), loopback), "127.0.0.1");
  // Malformed dedicated header falls back to the peer.
  assert.equal(clientIp(req({ "x-9rkeys-client-ip": "not-an-ip" }, "127.0.0.1"), loopback), "127.0.0.1");
});

test("CIDR matching supports IPv4 ranges and IPv6 loopback", () => {
  const trusted = parseTrustedProxies("10.0.0.0/8,127.0.0.1/32,::1/128");
  assert.equal(clientIp(req({ "x-9rkeys-client-ip": "198.51.100.7" }, "10.2.3.4"), trusted), "198.51.100.7");
  assert.equal(clientIp(req({ "x-9rkeys-client-ip": "198.51.100.7" }, "11.2.3.4"), trusted), "11.2.3.4");
  assert.equal(clientIp(req({ "x-9rkeys-client-ip": "198.51.100.7" }, "::1"), trusted), "198.51.100.7");
});

test("fixed window counter enforces a limit and is bounded", () => {
  const w = new WindowCounter({ maxEntries: 3 });
  assert.equal(w.hit("a", 2, 1000).ok, true);
  assert.equal(w.hit("a", 2, 1001).ok, true);
  const third = w.hit("a", 2, 1002);
  assert.equal(third.ok, false);
  assert.ok(third.retryAfter > 0);
  for (let i = 0; i < 10; i++) w.hit(`extra-${i}`, 5, 2000 + i);
  assert.ok(w.wins.size <= 3, `bounded map grew to ${w.wins.size}`);
});
