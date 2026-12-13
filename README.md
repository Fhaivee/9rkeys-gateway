# 9rkeys-gateway

An OpenAI-compatible **API gateway in front of 9router**: it issues its own keys,
enforces a hard token quota and token-per-second rate limit per key, and shows you
who is spending what.

9router itself has no per-key quota, TPS or expiry — its `apiKeys` table is only
`id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow`.
This gateway is the layer that adds them.

```
client ──sk-gw-…──▶ Caddy ──▶ gateway ──master key──▶ 9router :20128 ──▶ providers
                                  │
                        SQLite (keys, usage, log)
```

## Why no dependencies

Node 22 ships `node:sqlite` and `node:crypto`, and native `fetch` streams SSE, so
the whole gateway is **zero npm packages**. No `node_modules`, no build step, no
lockfile to audit. The dashboard is one server-rendered HTML file.

Rate limiting is in-memory, which is correct for a single process and avoids a
network hop on the hot path. **It is single-replica only** — see Limits.

## Layout

```
src/db.mjs          schema + queries (node:sqlite)
src/auth.mjs        admin session (HMAC cookie), scrypt password check, key minting
src/ratelimit.mjs   token bucket (TPS) + fixed window (RPM)
src/proxy.mjs       the proxy: SSE tee, usage capture, token accounting
src/server.mjs      routing, gates, admin API
public/index.html   dashboard
schema.sql          tables
Caddyfile           SSE-safe reverse proxy
docker-compose.yml  gateway + caddy
```

## Endpoints

| route | who | what |
|---|---|---|
| `POST /v1/chat/completions` (and any `/v1/*`) | key holder | proxied to 9router |
| `GET /health` | anyone | liveness + configured upstream |
| `GET /admin` | browser | dashboard (login form) |
| `POST /admin/login` | — | sets an HMAC-signed session cookie |
| `GET/POST /admin/api/keys` | session | list / mint |
| `PATCH/DELETE /admin/api/keys/:id` | session | update limits / revoke |

Gateway keys look like `sk-gw-…`. Only the **SHA-256 hash** is stored — the
plaintext appears once, at creation. Pass it as `Authorization: Bearer sk-gw-…`.

## Enforcement

- **Hard quota** — `quota_tokens` + `quota_period` (`lifetime` / `daily` /
  `monthly`). Checked before every request; over the cap returns **429** in OpenAI
  error shape with `x-quota-limit` / `x-quota-used`.
- **TPS** — token bucket, refilled continuously, capacity = one second's worth.
  The prompt cost is reserved up front from a ~4 chars/token estimate, then
  corrected to the real total once usage arrives.
- **RPM** — fixed one-minute window, returns `Retry-After`.
- **Expiry / disable** — `expires_at` in the past → 403; `active=0` → 403.
- Changing any limit in the dashboard applies on the **next request** — the
  buckets are keyed per key and reset when you PATCH.

Token accounting reads the `usage` object from the response. For streaming it
injects `stream_options:{include_usage:true}` upstream so 9router emits a final
usage chunk even when the client didn't ask, then parses the tail of the stream.
Verified live: 7,601 in / 22 out recorded for a streamed completion.

## Deploy

### 1. Configure

```bash
cd 9rkeys-gateway
cp .env.example .env
```

Fill in `.env`:

| var | meaning |
|---|---|
| `NINE_ROUTER_KEY` | a working 9router key (it becomes the master key) |
| `ADMIN_PASS` | dashboard password — **required**, logins are refused when empty |
| `SESSION_SECRET` | signs the cookie; blank = random per boot (sessions die on restart) |
| `UPSTREAM_URL` | 9router address: `http://host.docker.internal:20128` in Docker, `http://127.0.0.1:20128` bare-metal |
| `COOKIE_SECURE` | `1` once you're behind HTTPS |

```bash
chmod 600 .env
NINE_ROUTER_KEY=$(sqlite3 ~/.9router/db/data.sqlite "select key from apiKeys where isActive=1 limit 1")
```

### 2. Run

```bash
docker compose up -d
docker compose ps
curl -s localhost:9100/health
```

### 3. Serve it on your domain

**On a VPS with open 80/443** — edit `Caddyfile`, replace `:8443` with your
hostname and drop `auto_https off`; Caddy gets the certificate itself:

```
gateway.example.com {
    @llm path /v1/*
    handle @llm { reverse_proxy gateway:9100 { flush_interval -1 } }
    handle     { encode zstd gzip
                 reverse_proxy gateway:9100 { flush_interval -1 } }
}
```

**Behind Cloudflare** (what this host needs — campus inbound is dead): keep
`auto_https off`, point a Cloudflare Tunnel at `http://127.0.0.1:9443`, and set
`COOKIE_SECURE=1`.

> **SSE gotcha, learned the hard way:** never put `encode` on the `/v1/*` route.
> Compression buffers the stream and the client receives the whole answer in one
> lump at the end. Measured on this box: direct upstream spread 1.96 s over 81
> chunks; the same request with `encode` enabled arrived with first-chunk 7.5 s
> and 0.0 s spread. The split `handle` blocks in the Caddyfile exist for this.

### 4. Point clients at it

```bash
curl https://gateway.example.com/v1/chat/completions \
  -H "Authorization: Bearer sk-gw-…" \
  -H 'Content-Type: application/json' \
  -d '{"model":"commandcode","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

Any OpenAI SDK works — set `base_url` to `https://gateway.example.com/v1`.

## Verified behaviour

| case | result |
|---|---|
| request without a key | 401 OpenAI-shaped error |
| unknown key | 401 |
| disabled key | 403 |
| expired key | 403 |
| quota exhausted | 429 + `x-quota-limit` / `x-quota-used` |
| over RPM | 429 + `Retry-After` |
| over TPS | 429 |
| streaming | 87 chunks over 2.55 s through Caddy |
| usage recorded | `request_log` + `usage_daily` per period |
| limit change | applies next request, same PID |

## Limits (deliberate)

- **Single replica.** Rate-limit state is a local `Map`. Running two gateways
  behind a load balancer would let a client get `N ×` the configured TPS. Swap
  `ratelimit.mjs` for a Redis client before scaling out.
- **TPS is enforced per server, per second.** A single streaming response can
  overshoot its reservation before the real token count lands; the bucket
  settles afterwards, so sustained rate is correct but a burst can spike.
- **No output throttling.** The spec mentioned optional SSE throttling; not
  implemented. TPS gates admission, it does not slow the stream.
- **`request_log` grows forever.** Add a retention job (or a monthly
  `DELETE FROM request_log WHERE ts < date('now','-90 days')`) on a big install.
- **Quota counts output tokens as they complete.** A single huge response can
  finish slightly over the cap; the next request is then refused.
