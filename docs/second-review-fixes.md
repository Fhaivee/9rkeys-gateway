# Second security review — fixes and evidence

- Worktree: `/home/fhaive/.hermes/cache/scratch/9rkeys-multitenant`
- Branch: `feat/multitenant`
- Reviewed base: `6c570ca`
- Production DB/config: not touched.
- Deployment: not performed.

> Deployment note: the third review replaced this subnet/address with the
> parameterized `10.250.250.0/24` / `.2` / `.3` layout. See
> `docs/deployment-review-fixes.md`.

## 1. Proxy trust / admin login throttle

The gateway no longer reads `X-Forwarded-For` or `CF-Connecting-IP` from clients.

- `src/net.mjs` reads only `X-9Rkeys-Client-IP`.
- That header is honoured only when the immediate TCP peer matches
  `TRUST_PROXY_CIDRS` (IPv4/IPv6 CIDR matching). Empty value = trust nothing.
- Invalid CIDRs throw `invalid trusted proxy CIDR: …` at startup.
- Uppercase IPv4-mapped IPv6 is normalized; malformed bracket suffixes and zones
  are handled/rejected.
- CIDR/header parsing is unit-tested; integration sends actual dedicated headers
  and spoof attempts.
- `Caddyfile` overwrites `X-9Rkeys-Client-IP` on **every** route (LLM and general
  admin/API), using `{remote_host}` on direct HTTPS listeners.
- The Cloudflare listener (`http://:80`) uses `CF-Connecting-IP`; compose publishes
  that listener loopback-only. A tunnel must target `http://127.0.0.1:80` for
  per-client identity; pointing it at the HTTPS listener yields the tunnel peer
  identity, not the end client.
- `docker-compose.yml` pins Caddy and the gateway to distinct addresses and
  derives the gateway trust from the Caddy address. See
  `docs/deployment-review-fixes.md` for the current values.
- Admin login remains throttled per resolved client, bounded 5,000 windows.
- Generic spoof headers (`X-Forwarded-For`, `CF-Connecting-IP`) are ignored;
  unit tests cover trusted/untrusted peers, invalid CIDRs, IPv6 normalization and
  spoof attempts. Integration tests send the dedicated header through real HTTP
  and verify rotating generic headers cannot create a new bucket.

## 2. Output bounds actually forwarded

- `src/estimate.mjs` returns `outputField`, `outputValue`, `outputInjected`.
- Missing limit is injected before forwarding:
  - `/v1/chat/completions` → `max_tokens`
  - `/v1/completions` → `max_tokens`
  - `/v1/responses` → `max_output_tokens`
- Explicit endpoint-appropriate bounds are preserved; conflicting multiple fields,
  wrong-route fields, unsafe integers, invalid `n` and values over
  `MAX_OUTPUT_TOKEN_BOUND` fail 400 before upstream.
- Input reserve is UTF-8 byte based (`bytes/2 + framing`), not UTF-16 chars/3.
  CJK regression test proves the reservation grows. This is still a heuristic,
  not a tokenizer guarantee.
- Completion fallback includes nested choice content, Responses `output`,
  output_text, tool call arguments and function arguments; unrelated metadata is
  ignored, while unknown shapes fall back to serialized bytes rather than one
  token.
- JSON serialization failure fails closed; configured bounds and `n` require safe
  integers.

## Evidence

```text
node --test tests/*.test.mjs
# tests 68
# pass 68
# fail 0

GW=http://127.0.0.1:9557 ADMIN_USER=admin ADMIN_PASS=… DB=/tmp/uat-gw3.db ./tests/uat.sh
# TOTAL: PASS=10 | FAIL=0

docker run --rm -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine \
  caddy validate --config /etc/caddy/Caddyfile
# Valid configuration

cp .env.example .env && docker compose config
# valid; TRUST_PROXY_CIDRS=<NINEKEYS_CADDY_IP>/32,127.0.0.1/32,::1/128
# Caddy and gateway pinned to distinct addresses inside the subnet

docker build -t 9rkeys-gateway:second-review-final .
# success
# /health -> {"ok":true}
# POST /admin/login -> {"ok":true,"csrf":"…"}
```

`node --check src/*.mjs` and `bash -n tests/uat.sh` pass.

```text
DB_PATH=:memory: TRUST_PROXY_CIDRS=bad node src/server.mjs
# Error: invalid trusted proxy CIDR: bad
# exit 1
```

## Limitations

- `bytes/2` is a reservation heuristic; it cannot guarantee the upstream
  tokenizer's count. A dishonest or unusual upstream can still exceed the hold.
  Actual usage is recorded, remaining is clamped to zero, no debt rolls forward.
- The output bound is enforced by forwarding the request field; upstreams that
  ignore `max_tokens` / `max_output_tokens` can still generate more. No hard cap
  is promised.
- Caddy behavior was validated with `caddy validate` and compose config, plus
  header/spoof integration at the gateway. A live Cloudflare tunnel was not run.
- Login throttle remains single-process/in-memory; multi-replica needs shared
  state.
- Real Google sign-in and deployment were not run.
