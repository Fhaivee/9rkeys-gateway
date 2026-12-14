#!/usr/bin/env bash
# Isolated cold-start compose smoke. Builds a unique image tag, starts a unique
# compose project on a non-production subnet/ports, checks both pinned IPs,
# health through Caddy, and tears everything down. Never touches the production
# compose project, containers, network, or data directory.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v docker >/dev/null || { echo "docker required" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 required" >&2; exit 1; }

PROJECT="9rkeys-smoke-$(date +%s)-$$"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/9rkeys-compose.XXXXXX")"
MOCK_PID=""
cleanup() {
  docker compose -p "$PROJECT" down -v --remove-orphans >/dev/null 2>&1 || true
  [ -n "$MOCK_PID" ] && kill "$MOCK_PID" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

export NINEKEYS_SUBNET="${NINEKEYS_SUBNET:-10.250.250.0/24}"
export NINEKEYS_CADDY_IP="${NINEKEYS_CADDY_IP:-10.250.250.2}"
export NINEKEYS_GATEWAY_IP="${NINEKEYS_GATEWAY_IP:-10.250.250.3}"
export GATEWAY_IMAGE_TAG="smoke-$PROJECT"
export GATEWAY_CONTAINER_NAME="$PROJECT-gateway"
export CADDY_CONTAINER_NAME="$PROJECT-caddy"
export GATEWAY_BIND="127.0.0.1"
export GATEWAY_PORT="$(free_port)"
export CADDY_HTTPS_BIND="127.0.0.1"
export CADDY_HTTPS_PORT="$(free_port)"
export CADDY_TAILSCALE_BIND="127.0.0.1"
export CADDY_TAILSCALE_PORT="$(free_port)"
export CADDY_HTTP_BIND="127.0.0.1"
export CADDY_HTTP_PORT="$(free_port)"
export GATEWAY_DATA_DIR="$TMP/data"
export GATEWAY_ENV_FILE="$TMP/gateway.env"
mkdir -p "$GATEWAY_DATA_DIR"

cat > "$GATEWAY_ENV_FILE" <<EOF
ADMIN_USER=admin
ADMIN_PASS=smoke-test-pass
SESSION_SECRET=smoke-secret-0123456789abcdef
COOKIE_SECURE=0
PUBLIC_BASE_URL=https://127.0.0.1:${CADDY_HTTPS_PORT}
CYCLE_TIMEZONE=Asia/Jakarta
MASTER_ALLOWED_MODELS=model-a
NINE_ROUTER_KEY=master
EOF

node tests/mock-upstream-cli.mjs >"$TMP/mock.port" 2>"$TMP/mock.err" &
MOCK_PID=$!
for _ in $(seq 1 50); do [ -s "$TMP/mock.port" ] && break; sleep 0.1; done
[ -s "$TMP/mock.port" ] || { cat "$TMP/mock.err" >&2; exit 1; }
MOCK_PORT="$(cat "$TMP/mock.port")"
export UPSTREAM_URL="http://host.docker.internal:${MOCK_PORT}"

node tests/compose-config-check.mjs
docker compose -p "$PROJECT" up -d --build --wait --wait-timeout 120

direct_health="$(curl -fsS "http://127.0.0.1:${GATEWAY_PORT}/health")"
[ "$direct_health" = '{"ok":true}' ] || { echo "gateway health: $direct_health" >&2; exit 1; }
caddy_health="$(curl -kfsS "https://127.0.0.1:${CADDY_HTTPS_PORT}/health")"
[ "$caddy_health" = '{"ok":true}' ] || { echo "caddy health: $caddy_health" >&2; exit 1; }

login="$(curl -kfsS -c "$TMP/jar" -X POST "https://127.0.0.1:${CADDY_HTTPS_PORT}/admin/login" \
  -H 'content-type: application/json' -H 'x-9rkeys-client-ip: 203.0.113.42' \
  -d '{"user":"admin","pass":"smoke-test-pass"}')"
python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d.get("ok") is True and d.get("csrf")' "$login"

# The CF listener maps CF-Connecting-IP to the dedicated header. Ten failures
# exhaust that client's bucket; a different CF client is unaffected. A spoofed
# X-9Rkeys-Client-IP is overwritten and cannot create a third bucket.
cf_ip="203.0.113.50"
for _ in $(seq 1 10); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:${CADDY_HTTP_PORT}/admin/login" \
    -H 'content-type: application/json' -H "cf-connecting-ip: ${cf_ip}" \
    -H 'x-9rkeys-client-ip: 203.0.113.99' -d '{"user":"admin","pass":"wrong"}')"
  [ "$code" = "401" ] || { echo "cf login attempt: $code" >&2; exit 1; }
done
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:${CADDY_HTTP_PORT}/admin/login" \
  -H 'content-type: application/json' -H "cf-connecting-ip: ${cf_ip}" -d '{"user":"admin","pass":"wrong"}')"
[ "$code" = "429" ] || { echo "cf throttle: $code" >&2; exit 1; }
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:${CADDY_HTTP_PORT}/admin/login" \
  -H 'content-type: application/json' -H 'cf-connecting-ip: 203.0.113.51' -d '{"user":"admin","pass":"wrong"}')"
[ "$code" = "401" ] || { echo "cf separate bucket: $code" >&2; exit 1; }

caddy_ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$CADDY_CONTAINER_NAME")"
gateway_ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$GATEWAY_CONTAINER_NAME")"
[ "$caddy_ip" = "$NINEKEYS_CADDY_IP" ] || { echo "Caddy IP $caddy_ip != $NINEKEYS_CADDY_IP" >&2; exit 1; }
[ "$gateway_ip" = "$NINEKEYS_GATEWAY_IP" ] || { echo "gateway IP $gateway_ip != $NINEKEYS_GATEWAY_IP" >&2; exit 1; }

image="$(docker inspect -f '{{.Config.Image}}' "$GATEWAY_CONTAINER_NAME")"
[ "$image" = "local/9rkeys-gateway:${GATEWAY_IMAGE_TAG}" ] || { echo "image $image mismatch" >&2; exit 1; }

echo "compose smoke: PASS project=$PROJECT subnet=$NINEKEYS_SUBNET caddy=$caddy_ip gateway=$gateway_ip image=$image"
