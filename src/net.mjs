// net.mjs — client address resolution with an explicit trusted proxy chain.
//
// The gateway never trusts generic client-supplied forwarding headers. Only the
// dedicated header below is read, and only when the TCP peer is in
// TRUST_PROXY_CIDRS. The bundled Caddyfile overwrites that header on every route
// (using CF-Connecting-IP on the Cloudflare tunnel listener and remote_host
// elsewhere). With no trusted CIDRs the immediate peer is always used.

import { isIP } from "node:net";

export const CLIENT_IP_HEADER = "x-9rkeys-client-ip";

export function normalizeIp(value) {
  let ip = String(value || "").trim();
  if (!ip) return "";
  if (ip.startsWith("[")) {
    const end = ip.indexOf("]");
    if (end < 0) return "";
    const suffix = ip.slice(end + 1);
    if (suffix && !/^:\d+$/.test(suffix)) return "";
    ip = ip.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
    ip = ip.slice(0, ip.lastIndexOf(":"));
  }
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  if (/^::ffff:/i.test(ip)) ip = ip.slice(7);
  return ip;
}

function ipv4ToInt(ip) {
  return ip.split(".").reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
}

function ipv6ToBigInt(ip) {
  let text = ip.toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  const [head, tail] = text.split("::");
  const left = head ? head.split(":").filter(Boolean) : [];
  const right = tail ? tail.split(":").filter(Boolean) : [];
  const fill = text.includes("::") ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array(Math.max(0, fill)).fill("0"), ...right];
  if (groups.length !== 8) return null;
  let out = 0n;
  for (const group of groups) {
    const v = parseInt(group, 16);
    if (!Number.isInteger(v) || v < 0 || v > 0xffff) return null;
    out = (out << 16n) + BigInt(v);
  }
  return out;
}

function parseCidr(text) {
  const clean = String(text || "").trim();
  if (!clean) return null;
  const [addrRaw, bitsRaw] = clean.split("/");
  const addr = normalizeIp(addrRaw);
  const version = isIP(addr);
  if (!version) return null;
  const maxBits = version === 4 ? 32 : 128;
  const bits = bitsRaw == null ? maxBits : Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > maxBits) return null;
  if (version === 4) {
    const value = ipv4ToInt(addr);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return { version, bits, mask: BigInt(mask), network: BigInt(value & mask) };
  }
  const value = ipv6ToBigInt(addr);
  if (value == null) return null;
  const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits);
  return { version, bits, mask, network: value & mask };
}

export function parseTrustedProxies(value = process.env.TRUST_PROXY_CIDRS || "") {
  return String(value).split(",").map((part) => {
    const clean = part.trim();
    if (!clean) return null;
    const parsed = parseCidr(clean);
    if (!parsed) throw new Error(`invalid trusted proxy CIDR: ${clean}`);
    return parsed;
  }).filter(Boolean);
}

function ipBigInt(ip, version) {
  if (version === 4) return BigInt(ipv4ToInt(ip));
  return ipv6ToBigInt(ip);
}

export function isTrustedPeer(peer, trustedProxies) {
  const ip = normalizeIp(peer);
  const version = isIP(ip);
  if (!version) return false;
  const value = ipBigInt(ip, version);
  if (value == null) return false;
  return trustedProxies.some((entry) =>
    entry.version === version && (value & entry.mask) === entry.network);
}

export function clientIp(req, trustedProxies = parseTrustedProxies()) {
  const peer = normalizeIp(req?.socket?.remoteAddress) || "unknown";
  if (!isTrustedPeer(peer, trustedProxies)) return peer;
  const dedicated = req.headers?.[CLIENT_IP_HEADER];
  if (typeof dedicated !== "string" || !dedicated.trim()) return peer;
  const candidate = normalizeIp(dedicated.split(",")[0]);
  return isIP(candidate) ? candidate : peer;
}
