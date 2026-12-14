#!/usr/bin/env node
// Validate that compose subnet, pinned service IPs and gateway trust agree.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTrustedProxies, isTrustedPeer } from "../src/net.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = {
  ...process.env,
  GATEWAY_ENV_FILE: process.env.GATEWAY_ENV_FILE || ".env.example",
};
const raw = execFileSync("docker", ["compose", "config", "--format", "json"], {
  cwd: ROOT, env, encoding: "utf8",
});
const cfg = JSON.parse(raw);
const subnet = cfg.networks?.default?.ipam?.config?.[0]?.subnet;
const caddyIp = cfg.services?.caddy?.networks?.default?.ipv4_address;
const gatewayIp = cfg.services?.gateway?.networks?.default?.ipv4_address;
const trust = cfg.services?.gateway?.environment?.TRUST_PROXY_CIDRS;
const image = cfg.services?.gateway?.image;

const fail = (msg) => { console.error(`compose config invalid: ${msg}`); process.exit(1); };
if (!subnet) fail("missing default network subnet");
if (!caddyIp || !gatewayIp) fail("both services must have pinned ipv4_address");
if (caddyIp === gatewayIp) fail(`Caddy and gateway share ${caddyIp}`);
if (!image) fail("missing gateway image tag");

const ranges = parseTrustedProxies(subnet);
if (!isTrustedPeer(caddyIp, ranges)) fail(`Caddy ${caddyIp} is outside ${subnet}`);
if (!isTrustedPeer(gatewayIp, ranges)) fail(`gateway ${gatewayIp} is outside ${subnet}`);
if (!trust) fail("gateway TRUST_PROXY_CIDRS is empty");
const first = String(trust).split(",")[0].trim();
if (first !== `${caddyIp}/32`) fail(`trust ${first} does not match Caddy ${caddyIp}/32`);
if (isTrustedPeer(gatewayIp, parseTrustedProxies(trust))) fail("gateway trusts itself");

const expectedTag = process.env.GATEWAY_IMAGE_TAG || "0.2.0";
if (!String(image).endsWith(`:${expectedTag}`)) fail(`image ${image} does not carry tag ${expectedTag}`);

console.log(`compose config coherent: subnet=${subnet} caddy=${caddyIp} gateway=${gatewayIp} image=${image}`);
