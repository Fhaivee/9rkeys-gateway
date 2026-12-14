# Third review — deployment fixes and evidence

- Worktree: `/home/fhaive/.hermes/cache/scratch/9rkeys-multitenant`
- Branch: `feat/multitenant`
- Base: `af2c4b4`
- Production compose/DB/config: not touched.
- Deployment: not performed.

## 1. Non-overlapping, parameterized compose network

Live Docker networks were inspected read-only. Existing ranges include
`172.17.0.0/16` … `172.31.0.0/16`, `192.168.80.0/20`, and host/Tailscale
networks. `172.30.0.0/24` overlapped dockhand's `172.30.0.0/16`.

New default: `10.250.250.0/24`, checked against `ip -4 route` and existing
Docker networks.

Compose now parameters:

- `NINEKEYS_SUBNET` (default `10.250.250.0/24`)
- `NINEKEYS_CADDY_IP` (default `10.250.250.2`)
- `NINEKEYS_GATEWAY_IP` (default `10.250.250.3`)

Gateway trust is derived from the same `NINEKEYS_CADDY_IP`: trust string is
`${NINEKEYS_CADDY_IP}/32,127.0.0.1/32,::1/128`. Both services are pinned to
distinct addresses. `tests/compose-config-check.mjs` fails if either IP is
outside the subnet, the two IPs collide, trust does not match Caddy, the gateway
trusts itself, or the image tag is unexpected.

## 2. Cold-start compose smoke

`tests/compose-smoke.sh` runs an isolated real Compose project:

- Unique project, container names, image tag, host ports, data directory.
- Non-production subnet; no production containers/network/data touched.
- Starts a host mock upstream and builds the real image.
- Waits for both services healthy.
- Verifies direct gateway and Caddy HTTPS `/health`.
- Admin login through Caddy.
- CF listener (`:80`) maps `CF-Connecting-IP` to the dedicated header: 10 bad
  attempts from one CF client rate-limit, a second CF client does not; a spoofed
  `X-9Rkeys-Client-IP` is overwritten.
- Verifies actual container IPs `.2` / `.3` and image tag.
- Tears down project/network/volumes in `trap`.

The smoke found and fixed a real user-facing bug: Caddy returned `308` on the
loopback `:80` tunnel listener. Added `auto_https disable_redirects` to the
global Caddy options so the tunnel listener serves requests instead of
redirecting to an unreachable TLS port.

## 3. TLS / origin documentation

README no longer claims `auto_https off` or says to point the tunnel at
`https://127.0.0.1:9443`.

- HTTPS `:8443` sites use `tls internal` for local/Tailscale.
- `http://:80` is the loopback-only tunnel listener.
- `auto_https disable_redirects` keeps that listener serving HTTP.
- Per-client CF identity only works through `http://127.0.0.1:80`.
- The current production cloudflared origin is unknown to this repo. Verify it
  before replacing an existing `9443` origin; changing it blindly can break the
  live site.

## 4. Image version / deploy path

- Docker image default tag: `local/9rkeys-gateway:0.2.0`.
- Dockerfile label: `org.opencontainers.image.version=0.2.0`.
- README deploy commands use `docker compose build` + `up -d`, with `--build` on
  updates, and `docker compose images` verification.
- `GATEWAY_IMAGE_TAG` remains overridable; compose-config check verifies the
  configured image carries that tag.

## Evidence

```text
node --test tests/*.test.mjs
# tests 68
# pass 68
# fail 0

./tests/compose-smoke.sh
# compose config coherent: subnet=10.250.250.0/24 caddy=10.250.250.2 gateway=10.250.250.3
# compose smoke: PASS project=... image=local/9rkeys-gateway:smoke-...

NINEKEYS_SUBNET=10.250.251.0/24 NINEKEYS_CADDY_IP=10.250.251.2 \
NINEKEYS_GATEWAY_IP=10.250.251.3 ./tests/compose-smoke.sh
# compose smoke: PASS subnet=10.250.251.0/24 caddy=10.250.251.2 gateway=10.250.251.3

NINEKEYS_CADDY_IP=10.250.251.2 node tests/compose-config-check.mjs
# compose config invalid: Caddy 10.250.251.2 is outside 10.250.250.0/24
# exit 1

caddy validate -> Valid configuration

docker ps (after smoke cleanup)
# no 9rkeys-smoke containers/networks remain
# production still runs 9rkeys-gateway:0.1.0; not replaced
```

Production DB mtimes remain unchanged:
`gateway.db 2026-12-09 08:05:01`, `gateway.db-wal 2026-12-11 10:34:17`.

## Limitations / not done

- No deployment, no production migration, no image replacement.
- No live Cloudflare tunnel/origin change. The production origin must be checked
  before switching to `:80`.
- Compose smoke uses a host mock upstream; no real 9router/Google call.
- Admin throttle remains single-process/in-memory.
